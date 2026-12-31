import { randomUUID } from 'node:crypto';
import { manualNationWeatherSchema } from '../../shared/nation-weather.ts';
import type { createNationEntryProvider } from '../entry-ledger/nation-entries.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import {
  type createNationWeatherWriter,
  NationWeatherWriteNotAttempted,
  type WeatherAddition,
} from '../workspace-foundation/f3-nation/weather-write.ts';
import type { NationInput } from './nation-capture.ts';
import type { createNationEditRepository, NationEditRequest } from './nation-edit-repository.ts';
import {
  canFillMissingNationTemperature,
  nationEditFailureCode,
  nationFactFingerprint,
} from './nation-edit-rules.ts';
import type { NationTarget, NationWorkout, NationWorkouts } from './nation-target.ts';

function requireDirectEntryAttendance(target: NationTarget, workout: NationWorkout) {
  if (
    target.kind === 'direct' &&
    !target.backfill &&
    !workout.read.version &&
    !workout.base.identities.length
  )
    throw new Error('NO_LOCAL_ATTENDEES');
}

function acceptedInput(workout: NationWorkout): NationInput {
  if (workout.weather.status !== 'available') throw new Error('NATION_WEATHER_REQUIRED');
  const weather = workout.weather;
  return {
    ...workout.base,
    temperatureF: weather.temperatureF,
    weatherSource: weather.source,
    ...(weather.observedAt ? { observedAt: weather.observedAt } : {}),
    ...(weather.manualWeather ? { manualWeather: weather.manualWeather } : {}),
  };
}
export function createNationEdits(options: {
  repository: ReturnType<typeof createNationEditRepository>;
  workouts: NationWorkouts;
  ledger: Pick<ReturnType<typeof createNationEntryProvider>, 'preflight' | 'accept'>;
  writer: Pick<ReturnType<typeof createNationWeatherWriter>, 'add' | 'recover'>;
  resolve(teamId: string, userId: string): Promise<WorkspaceContext>;
  authorizeLocal(context: WorkspaceContext): Promise<void>;
  assertActive(context: WorkspaceContext): Promise<unknown>;
  resolveNationActor(context: WorkspaceContext): Promise<number>;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());
  async function addition(
    context: WorkspaceContext,
    workout: NationWorkout,
    temperatureF: number,
    operationId: string,
  ): Promise<WeatherAddition> {
    const nationUserId = await options.resolveNationActor(context);
    return {
      eventInstanceId: workout.base.eventInstanceId,
      regionId: workout.base.regionId,
      aoId: workout.base.aoId,
      localDate: workout.base.localDate,
      temperatureF,
      operationId,
      replace: workout.weather.status === 'available' || workout.weather.reason !== 'MISSING',
      expectedWeatherFingerprint: workout.weatherFingerprint,
      actor: { nationUserId, teamId: context.teamId, userId: context.actorUserId },
    };
  }
  function proposedInput(workout: NationWorkout, input: WeatherAddition): NationInput {
    return {
      ...workout.base,
      temperatureF: input.temperatureF,
      weatherSource: 'manual',
      manualWeather: manualNationWeatherSchema.parse({
        status: 'captured',
        source: 'manual',
        temperature_f: input.temperatureF,
        entered_at: now().toISOString(),
        entered_by: input.actor,
        operation_id: input.operationId,
      }),
    };
  }
  async function plan(
    context: WorkspaceContext,
    workout: NationWorkout,
    operationId: string,
    temperatureF?: number,
    backfill = false,
  ) {
    if (
      workout.weather.status === 'available' &&
      (backfill || temperatureF === undefined || temperatureF === workout.weather.temperatureF)
    )
      return { input: acceptedInput(workout), writeInput: undefined };
    if (temperatureF === undefined) throw new Error('NATION_WEATHER_REQUIRED');
    if (backfill && !canFillMissingNationTemperature(workout.weather))
      throw Error('BACKFILL_WEATHER_UNUSABLE');
    const writeInput = await addition(context, workout, temperatureF, operationId);
    return { input: proposedInput(workout, writeInput), writeInput };
  }
  return {
    async refreshTarget(context: WorkspaceContext, target: NationTarget) {
      await options.authorizeLocal(context);
      return options.workouts.refreshTarget(context, target);
    },
    async entryTarget(context: WorkspaceContext, entryId: string) {
      await options.authorizeLocal(context);
      return options.workouts.entryTarget(context, entryId);
    },
    async inspect(context: WorkspaceContext, target: NationTarget) {
      await options.authorizeLocal(context);
      const workout = await options.workouts.load(context, target);
      requireDirectEntryAttendance(target, workout);
      return workout;
    },
    async preview(context: WorkspaceContext, target: NationTarget, temperatureF?: number) {
      await options.authorizeLocal(context);
      const workout = await options.workouts.load(context, target),
        operationId = randomUUID();
      requireDirectEntryAttendance(target, workout);
      const backfill = target.kind === 'direct' ? target.backfill : undefined;
      const { input } = await plan(context, workout, operationId, temperatureF, !!backfill);
      const impact = await options.ledger.preflight(
        context,
        input,
        workout.read,
        workout.config.revision,
        workout.fence,
        backfill,
      );
      const request: NationEditRequest = {
        operationId,
        target,
        configurationRevision: workout.config.revision,
        eventInstanceId: workout.base.eventInstanceId,
        entryVersion: workout.read.version,
        factFingerprint: nationFactFingerprint(workout.base),
        weatherFingerprint: workout.weatherFingerprint,
        ...(temperatureF === undefined ? {} : { temperatureF }),
      };
      return { request, impact, workout };
    },
    async submit(context: WorkspaceContext, request: NationEditRequest) {
      await options.assertActive(context);
      return options.repository.submit(context, request);
    },
    async observeResult(context: WorkspaceContext, id: string) {
      await options.assertActive(context);
      return options.repository.get(context, id);
    },
    async latestResult(context: WorkspaceContext) {
      await options.authorizeLocal(context);
      return options.repository.latest(context);
    },
    async result(context: WorkspaceContext, id: string, recover = false) {
      await options.authorizeLocal(context);
      return recover
        ? options.repository.recover(context, id)
        : options.repository.get(context, id);
    },
    async runOnce() {
      const row = await options.repository.claim();
      if (!row) return;
      const heartbeat = setInterval(() => {
        void options.repository.renew(row).catch(() => {});
      }, 30000);
      heartbeat.unref();
      try {
        const context = await options.resolve(row.teamId, row.actorUserId);
        if (context.regionId !== row.regionId) throw new Error('SOURCE_TENANT_MAPPING_CHANGED');
        await options.authorizeLocal(context);
        const backfill = row.target.kind === 'direct' ? row.target.backfill : undefined;
        if (backfill && row.remoteStarted) await options.workouts.load(context, row.target, true);
        if (!row.remoteComplete && row.remoteStarted) {
          if (!row.writeInput) throw new Error('NATION_WRITE_UNCERTAIN');
          await options.writer.recover(row.writeInput);
          await options.repository.confirmed(row);
        }
        if (!row.remoteComplete) {
          const workout = await options.workouts.load(context, row.target);
          requireDirectEntryAttendance(row.target, workout);
          if (
            workout.config.revision !== row.configurationRevision ||
            workout.base.eventInstanceId !== row.eventInstanceId ||
            workout.read.version !== row.entryVersion ||
            nationFactFingerprint(workout.base) !== row.factFingerprint ||
            workout.weatherFingerprint !== row.weatherFingerprint
          )
            throw new Error('REVIEW_CURRENT_NATION_FACTS');
          const planned = await plan(
            context,
            workout,
            row.operationId,
            row.temperatureF,
            !!backfill,
          );
          await options.ledger.preflight(
            context,
            planned.input,
            workout.read,
            row.configurationRevision,
            workout.fence,
            backfill,
          );
          if (planned.writeInput) {
            await options.repository.writing(row, planned.writeInput);
            const written = await options.writer
              .add(planned.writeInput)
              .catch(async (error: unknown) => {
                if (
                  error instanceof NationWeatherWriteNotAttempted ||
                  [
                    'NATION_WRITE_REJECTED',
                    'NATION_WRITE_AUTHORIZATION_DENIED',
                    'F3_API_WRITE_UNAUTHORIZED',
                  ].includes(nationEditFailureCode(error))
                )
                  await options.repository.noWrite(row);
                throw error;
              });
            if (written.status !== 'confirmed') {
              await options.repository.noWrite(row);
              throw new Error('NATION_WEATHER_ALREADY_PRESENT');
            }
          }
          await options.repository.confirmed(row);
        }
        const current = await options.workouts.load(context, row.target, true);
        if (
          current.config.revision !== row.configurationRevision ||
          current.base.eventInstanceId !== row.eventInstanceId ||
          nationFactFingerprint(current.base) !== row.factFingerprint
        )
          throw new Error('REVIEW_CURRENT_NATION_FACTS');
        const input = acceptedInput(current);
        if (row.remoteStarted) {
          if (
            input.manualWeather?.operation_id !== row.operationId ||
            input.temperatureF !== row.temperatureF
          )
            throw new Error('REVIEW_CURRENT_NATION_FACTS');
        } else if (current.weatherFingerprint !== row.weatherFingerprint)
          throw new Error('REVIEW_CURRENT_NATION_FACTS');
        const result = await options.ledger.accept(
          context,
          input,
          current.read,
          row.configurationRevision,
          current.fence,
          async (entryId, session) => {
            await current.accepted?.(entryId, session);
            await options.repository.accepted(row, entryId, session);
          },
          backfill,
        );
        await options.repository.finish(
          row,
          ['saved', 'unchanged'].includes(result.status) ? 'succeeded' : 'review',
          result.status,
          result.entryId,
        );
      } catch (error) {
        const code = nationEditFailureCode(error);
        await options.repository.finish(
          row,
          code === 'NATION_WRITE_UNCERTAIN' ? 'uncertain' : 'review',
          row.remoteStarted && row.remoteComplete ? `NATION_SAVED_LOCAL_PENDING:${code}` : code,
        );
      } finally {
        clearInterval(heartbeat);
      }
    },
  };
}
