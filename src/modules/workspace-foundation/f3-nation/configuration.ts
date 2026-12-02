import type { ReadyConfiguration, SetupInput } from '../configuration.ts';
import type { F3Catalog } from './directory.ts';

export function validateLinkedSetup(value: SetupInput, catalog: F3Catalog): SetupInput {
  if (catalog.id !== value.f3NationRegionId) throw new Error('F3_REGION_MISMATCH');
  if (catalog.aos.some((a) => !value.aos.some((m) => m.f3NationAoId === a.id && m.active)))
    throw new Error('F3_AO_MAPPING_REQUIRED');
  const ids = value.aos.flatMap((a) => (a.f3NationAoId === undefined ? [] : [a.f3NationAoId]));
  if (new Set(ids).size !== ids.length) throw new Error('F3_AO_MAPPING_REQUIRED');
  for (const a of value.aos.filter((a) => a.active)) {
    const official = catalog.aos.find((o) => o.id === a.f3NationAoId);
    if (!official) throw new Error('F3_AO_MAPPING_REQUIRED');
    if (
      a.name !== official.name ||
      JSON.stringify(
        Object.entries(a.schedule)
          .sort()
          .map(([d, t]) => [d, [...(t ?? [])].sort()]),
      ) !==
        JSON.stringify(
          Object.entries(official.schedule)
            .sort()
            .map(([d, t]) => [d, [...(t ?? [])].sort()]),
        )
    )
      throw new Error('F3_CATALOG_CHANGED');
  }
  if (value.regionName !== catalog.name) throw new Error('F3_CATALOG_CHANGED');
  return value;
}
/** Current configuration stores links; audit snapshots retain the facts actually reviewed. */
export function configurationStorage(value: ReadyConfiguration) {
  if (!value.f3NationRegionId) return value;
  const { regionName: _name, ...rest } = value;
  return {
    ...rest,
    aos: value.aos.map((a) => {
      if (!a.f3NationAoId) return a;
      const { name: _aoName, schedule: _schedule, ...mapping } = a;
      return mapping;
    }),
  };
}
