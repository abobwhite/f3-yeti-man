import { z } from 'zod';
import type { WorkspaceContext } from '../context.ts';
import type { F3NationClient } from './client.ts';

export const f3Id = z.number().int().positive().safe();
const orgSchema = z.object({
  id: f3Id,
  parentId: f3Id.nullable(),
  name: z.string().trim().min(1).max(300),
  orgType: z.enum(['region', 'ao', 'area', 'territory', 'sector', 'nation']),
  isActive: z.boolean(),
  meta: z.object({ slack_channel_id: z.string().nullish() }).nullish(),
});
const eventSchema = z.object({
  id: f3Id,
  isActive: z.boolean(),
  isPrivate: z.boolean(),
  dayOfWeek: z
    .enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'])
    .nullable(),
  startTime: z.string().nullable(),
  parents: z.array(z.object({ parentId: f3Id })),
  regions: z.array(z.object({ regionId: f3Id })),
  eventTypes: z.array(z.object({ eventCategory: z.string() })),
});
export type F3Region = { id: number; name: string };
export type F3Ao = F3Region & {
  suggestedChannelId?: string;
  schedule: Partial<Record<'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun', string[]>>;
};
export type F3Catalog = F3Region & { aos: F3Ao[] };
export type F3Directory = {
  searchRegions(term: string): Promise<F3Region[]>;
  region(id: number, context?: WorkspaceContext): Promise<F3Catalog>;
};

export function f3Time(value: string): string {
  const match = /^([01]\d|2[0-3]):?([0-5]\d)$/.exec(value);
  if (!match) throw new Error('F3_API_INVALID_RESPONSE');
  return `${match[1]}:${match[2]}`;
}
export function parseF3<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('F3_API_INVALID_RESPONSE');
  return parsed.data;
}
export async function readF3Region(api: F3NationClient, id: number): Promise<F3Region> {
  f3Id.parse(id);
  const { org } = parseF3(z.object({ org: orgSchema }), await api.get(`/v1/org/id/${id}`));
  if (org.id !== id || org.orgType !== 'region' || !org.isActive)
    throw new Error('F3_API_INVALID_RESPONSE');
  return { id: org.id, name: org.name };
}

/** Complete bounded lists; never present a truncated catalog as a configured region. */
export async function f3Pages<T>(
  load: (page: number) => Promise<unknown>,
  schema: z.ZodType<T>,
  items: string,
  count: string,
): Promise<T[]> {
  const result: T[] = [];
  let total: number | undefined;
  for (let page = 0; page < 20; page++) {
    const raw = parseF3(z.record(z.string(), z.unknown()), await load(page));
    const size = parseF3(z.number().int().nonnegative().max(2000), raw[count]);
    const rows = parseF3(z.array(schema).max(100), raw[items]);
    if (total !== undefined && total !== size) throw new Error('F3_API_INCOMPLETE');
    total = size;
    result.push(...rows);
    if (result.length === total) return result;
    if (!rows.length || result.length > total) throw new Error('F3_API_INCOMPLETE');
  }
  throw new Error('F3_API_INCOMPLETE');
}
export function createF3Directory(api: F3NationClient, now = () => Date.now()): F3Directory {
  const cache = new Map<number, { expires: number; value: F3Catalog }>();
  return {
    async searchRegions(term) {
      const raw = await api.get('/v1/org', {
        'orgTypes[0]': 'region',
        'statuses[0]': 'active',
        activeAncestorsOnly: 'true',
        searchTerm: term.trim().slice(0, 100),
        pageIndex: '0',
        pageSize: '100',
      });
      const value = parseF3(
        z.object({ orgs: z.array(orgSchema).max(100), total: z.number().int().nonnegative() }),
        raw,
      );
      return value.orgs
        .filter((o) => o.orgType === 'region' && o.isActive)
        .map(({ id, name }) => ({ id, name }));
    },
    async region(id) {
      f3Id.parse(id);
      const cached = cache.get(id);
      if (cached && cached.expires > now()) return structuredClone(cached.value);
      const region = await readF3Region(api, id);
      // Authenticated AO reads can supply metadata omitted by public reads.
      const orgs = await f3Pages(
        (p) =>
          api.get(
            '/v1/org',
            {
              'orgTypes[0]': 'ao',
              'parentOrgIds[0]': String(id),
              'statuses[0]': 'active',
              activeAncestorsOnly: 'true',
              pageIndex: String(p),
              pageSize: '100',
            },
            true,
          ),
        orgSchema,
        'orgs',
        'total',
      );
      if (
        orgs.some((o) => o.orgType !== 'ao' || o.parentId !== id) ||
        new Set(orgs.map((o) => o.id)).size !== orgs.length
      )
        throw new Error('F3_API_INVALID_RESPONSE');
      const aos: F3Ao[] = orgs
        .filter((o) => o.isActive)
        .map((o) => ({
          id: o.id,
          name: o.name,
          ...(/^[CG][A-Z0-9]+$/.test(o.meta?.slack_channel_id ?? '')
            ? { suggestedChannelId: o.meta?.slack_channel_id ?? undefined }
            : {}),
          schedule: {},
        }));
      const events = await f3Pages(
        (p) =>
          api.get('/v1/event', {
            'regionIds[0]': String(id),
            'statuses[0]': 'active',
            'eventCategories[0]': 'first_f',
            pageIndex: String(p),
            pageSize: '100',
          }),
        eventSchema,
        'events',
        'totalCount',
      );
      if (new Set(events.map((e) => e.id)).size !== events.length)
        throw new Error('F3_API_INVALID_RESPONSE');
      const workoutAoIds = new Set<number>();
      for (const e of events) {
        if (!e.regions.some((r) => r.regionId === id)) throw new Error('F3_API_INVALID_RESPONSE');
        if (!e.isActive || e.isPrivate || !e.eventTypes.some((t) => t.eventCategory === 'first_f'))
          continue;
        for (const parent of e.parents) workoutAoIds.add(parent.parentId);
        if (!e.dayOfWeek || !e.startTime) continue;
        const day = e.dayOfWeek.slice(0, 3) as keyof F3Ao['schedule'];
        const time = f3Time(e.startTime);
        for (const ao of aos.filter((a) => e.parents.some((p) => p.parentId === a.id)))
          ao.schedule[day] = [...new Set([...(ao.schedule[day] ?? []), time])].sort();
      }
      const workoutAos = aos.filter((a) => workoutAoIds.has(a.id));
      if (workoutAos.length > 100) throw new Error('F3_API_INCOMPLETE');
      const value = { ...region, aos: workoutAos };
      if (cache.size >= 100) cache.delete(cache.keys().next().value as number);
      cache.set(id, { expires: now() + 60_000, value });
      return structuredClone(value);
    },
  };
}
