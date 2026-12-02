import type { ReadyConfiguration, SetupInput } from './configuration.ts';
/** Mapping identity outlives channel names; naming rules apply when establishing a mapping. */
export function establishesMapping(
  before: SetupInput['aos'][number] | undefined,
  after: SetupInput['aos'][number],
): boolean {
  return !before || before.channelId !== after.channelId || (!before.active && after.active);
}
export function configurationChange(
  prior: ReadyConfiguration | undefined,
  value: SetupInput,
  hasHistory: boolean,
) {
  if (!prior && hasHistory) throw new Error('CONFIGURATION_HISTORY_UNAVAILABLE');
  const policyChanged =
    !prior || JSON.stringify(prior.scoringBands) !== JSON.stringify(value.scoringBands);
  if (prior?.f3NationRegionId && prior.f3NationRegionId !== value.f3NationRegionId)
    throw new Error('F3_REGION_HISTORY_READ_ONLY');
  if (prior && hasHistory) {
    if (policyChanged) throw new Error('SCORING_HISTORY_READ_ONLY');
    if (prior.timezone !== value.timezone) throw new Error('TIMEZONE_HISTORY_READ_ONLY');
    for (const ao of value.aos) {
      const old = prior.aos.find((a) => a.aoId === ao.aoId);
      if (old && old.channelId !== ao.channelId) throw new Error('AO_CHANNEL_HISTORY_READ_ONLY');
    }
  }
  for (const ao of value.aos) {
    const old = prior?.aos.find((a) => a.aoId === ao.aoId);
    if (old?.f3NationAoId && old.f3NationAoId !== ao.f3NationAoId)
      throw new Error('F3_AO_IDENTITY_CONFLICT');
  }
  const retained =
    prior?.aos
      .filter((ao) => !value.aos.some((next) => next.aoId === ao.aoId))
      .map((ao) => ({ ...ao, active: false })) ?? [];
  return { policyChanged, configuration: { ...value, aos: [...value.aos, ...retained] } };
}
