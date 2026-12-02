import type { Db } from 'mongodb';
import type { SetupInput } from '../../src/modules/workspace-foundation/configuration.ts';
import type {
  F3Catalog,
  F3Directory,
} from '../../src/modules/workspace-foundation/f3-nation/directory.ts';

/** Synthetic upstream state for domain tests; production never synthesizes directory identities. */
export function fixtureSetup(input: SetupInput): SetupInput {
  return {
    ...input,
    f3NationRegionId: input.f3NationRegionId ?? 10,
    aos: input.aos.map((a, i) => ({ ...a, f3NationAoId: a.f3NationAoId ?? 20 + i })),
  };
}

/** Child crash-recovery tests recreate their synthetic upstream from the fixture's audit snapshot. */
export function fixtureDirectoryFromAudit(db: Db): F3Directory {
  return {
    searchRegions: async () => [],
    region: async (id) => {
      const audit = await db
        .collection('configurationRevisions')
        .findOne({ 'after.f3NationRegionId': id }, { sort: { committedAt: -1 } });
      if (!audit) throw new Error('Missing synthetic upstream snapshot');
      return fixtureDirectory(audit.after as SetupInput).region(id);
    },
  };
}
export function fixtureDirectory(
  ...inputs: SetupInput[]
): F3Directory & { set(input: SetupInput): void } {
  const catalogs = new Map<number, F3Catalog>();
  const set = (input: SetupInput) => {
    const c = fixtureSetup(input);
    catalogs.set(c.f3NationRegionId as number, {
      id: c.f3NationRegionId as number,
      name: c.regionName,
      aos: c.aos
        .filter((a) => a.active)
        .map((a) => ({
          id: a.f3NationAoId as number,
          name: a.name,
          schedule: a.schedule,
          suggestedChannelId: a.channelId,
        })),
    });
  };
  inputs.forEach(set);
  return {
    set,
    searchRegions: async () => [...catalogs.values()].map(({ id, name }) => ({ id, name })),
    region: async (id) => {
      const value = catalogs.get(id);
      if (!value) throw new Error('F3_API_UNAVAILABLE');
      return structuredClone(value);
    },
  };
}
