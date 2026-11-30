import type { ClientSession } from 'mongodb';
import { z } from 'zod';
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
});
export type WizardSeason = z.infer<typeof wizardSeasonSchema>;
export type AdminProposal = {
  configuration: SetupInput;
  seasons: WizardSeason[];
  expectedRevision: number;
  expectedSeasons: { id: string; version: number }[];
};
export type AdminBackend = {
  load(context: WorkspaceContext): Promise<{
    configuration: ReadyConfiguration | undefined;
    seasons: WizardSeason[];
    scoringReadOnly: boolean;
  }>;
  prepare(context: WorkspaceContext, input: unknown, client: ChannelClient): Promise<SetupInput>;
  save(context: WorkspaceContext, proposal: AdminProposal, session: ClientSession): Promise<void>;
};
