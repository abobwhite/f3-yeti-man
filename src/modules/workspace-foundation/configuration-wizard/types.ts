import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { challengeThresholdSchema } from '../../../shared/challenge-threshold.ts';
import { scoringBandSchema } from '../../../shared/scoring-bands.ts';
import type { ChannelClient } from '../channels.ts';
import type { ReadyConfiguration, SetupInput } from '../configuration.ts';
import type { WorkspaceContext } from '../context.ts';

export const wizardSeasonSchema = z.object({
  id: z.uuid(),
  selector: z.string().max(3000),
  label: z.string().max(3000),
  startDate: z.string().max(3000),
  endDate: z.string().max(3000),
  version: z.number().int().nonnegative(),
  locked: z.boolean(),
  completionThreshold: challengeThresholdSchema.optional(),
  scoringBands: z.array(scoringBandSchema).optional(),
});
export type WizardSeason = z.infer<typeof wizardSeasonSchema>;
export type AdminProposal = {
  group?: SettingsGroup;
  selectedSeasonId?: string;
  admins?: { adminUserIds: string[]; expectedRevision: number };
  configuration: SetupInput;
  seasons: WizardSeason[];
  expectedRevision: number;
  expectedSeasons: { id: string; version: number }[];
};
export type AdminBackend = {
  isReady?(context: WorkspaceContext): Promise<boolean>;
  load(
    context: WorkspaceContext,
    regionEditor?: boolean,
  ): Promise<{
    configuration: ReadyConfiguration | undefined;
    seasons: WizardSeason[];
    scoringReadOnly: boolean;
    admins?: { adminUserIds: string[]; adminRevision: number };
  }>;
  prepareAdmins?(
    context: WorkspaceContext,
    input: unknown,
    client: ChannelClient,
  ): Promise<string[]>;
  prepare(context: WorkspaceContext, input: unknown, client: ChannelClient): Promise<SetupInput>;
  save(context: WorkspaceContext, proposal: AdminProposal, session: ClientSession): Promise<void>;
};

export type SettingsGroup = 'region' | 'aos' | 'seasons' | 'scoring' | 'integrations';
