import { randomUUID } from 'node:crypto';
import type { F3Catalog } from '../f3-nation/directory.ts';
import type { Wizard } from './model.ts';

/** Directory facts are draft/display snapshots; only the confirmed links are canonical locally. */
export function linkWizardRegion(before: Wizard, catalog: F3Catalog): Wizard {
  if (
    before.content.f3NationRegionId &&
    before.expectedRevision &&
    before.content.f3NationRegionId !== catalog.id
  )
    throw new Error('F3_REGION_HISTORY_READ_ONLY');
  const prior = before.content.aos;
  const aos = catalog.aos.map((a) => {
    const old = prior.find((m) => m.f3NationAoId === a.id);
    return {
      id: old?.id ?? randomUUID(),
      f3NationAoId: a.id,
      name: a.name,
      channelId: old?.channelId ?? a.suggestedChannelId ?? '',
      active: true,
      persisted: old?.persisted ?? false,
      workouts: Object.entries(a.schedule).flatMap(([day, times]) =>
        (times ?? []).map((time) => ({ id: randomUUID(), day, time })),
      ),
    };
  });
  // Unlinked legacy AOs keep their identities. The admin must explicitly map them when migrating.
  const retained = prior
    .filter((a) => a.persisted && !aos.some((n) => n.id === a.id))
    .map((a) => ({ ...a, active: false }));
  if (aos.length + retained.length > 100) throw new Error('F3_AO_MIGRATION_REQUIRED');
  return {
    ...before,
    content: {
      ...before.content,
      regionName: catalog.name,
      f3NationRegionId: catalog.id,
      aos: [...aos, ...retained],
    },
  };
}
