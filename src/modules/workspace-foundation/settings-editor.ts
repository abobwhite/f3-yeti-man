import { displayPoints, displayWorkoutDate } from '../../shared/date-format.ts';
import type { SetupInput } from './configuration.ts';
import type { SettingsGroup } from './configuration-wizard/types.ts';
/** Merge only fields owned by the invoked editor, against current committed configuration. */
export function scopedConfiguration(
  group: SettingsGroup,
  current: SetupInput,
  proposed: SetupInput,
): SetupInput {
  switch (group) {
    case 'region':
      return {
        ...current,
        regionName: proposed.regionName,
        f3NationRegionId: proposed.f3NationRegionId,
        timezone: proposed.timezone,
      };
    case 'aos':
      return { ...current, aos: proposed.aos };
    case 'integrations':
      return {
        ...current,
        automaticBackblastRepliesEnabled: proposed.automaticBackblastRepliesEnabled,
        trustedF3BotUserId: proposed.trustedF3BotUserId,
        ...(proposed.downrangeChannelId !== undefined
          ? { downrangeChannelId: proposed.downrangeChannelId }
          : {}),
      };
    case 'seasons':
    case 'scoring':
      return current;
  }
}

import type { Wizard } from './configuration-wizard/model.ts';
/** An explicit refresh adopts current versions and retains only this editor's proposed fields. */
export function refreshSettingsEditor(current: Wizard, retained: Wizard): Wizard {
  const next = structuredClone(current);
  next.mode = retained.mode;
  next.group = retained.group;
  next.selectedSeasonId = retained.selectedSeasonId;
  next.route = retained.route;
  switch (retained.group) {
    case 'region':
      next.content.regionName = retained.content.regionName;
      next.content.f3NationRegionId = retained.content.f3NationRegionId;
      next.content.timezone = retained.content.timezone;
      break;
    case 'aos':
      next.content.aos = retained.content.aos;
      break;
    case 'integrations':
      next.content.replies = retained.content.replies;
      next.content.sourceUserId = retained.content.sourceUserId;
      if (retained.content.downrangeChannelId !== undefined)
        next.content.downrangeChannelId = retained.content.downrangeChannelId;
      break;
    case 'seasons': {
      const selected = retained.content.seasons.find((s) => s.id === retained.selectedSeasonId);
      next.content.seasons = [
        ...current.content.seasons.filter((s) => s.id !== retained.selectedSeasonId),
        ...(selected ? [selected] : []),
      ];
      next.content.bands = retained.content.bands;
      break;
    }
    case 'scoring':
      next.content.bands = retained.content.bands;
      break;
  }
  return next;
}
export function currentSettingsSummary(current: Wizard, retained: Wizard): string {
  switch (retained.group) {
    case 'region':
      return `${current.content.regionName} · ${current.content.timezone}`;
    case 'aos':
      return current.content.aos
        .filter((a) => a.active)
        .map((a) => a.name)
        .join(', ');
    case 'integrations':
      return `Automatic Backblast replies ${current.content.replies ? 'On' : 'Off'} · Downrange ${current.content.downrangeChannelId ? `<#${current.content.downrangeChannelId}>` : 'Disabled'}`;
    case 'scoring':
    case 'seasons': {
      const selected = current.content.seasons.find((s) => s.id === retained.selectedSeasonId);
      return selected
        ? `${selected.label} · ${displayWorkoutDate(selected.startDate)} → ${displayWorkoutDate(selected.endDate)}\n${(selected.scoringBands ?? []).map((b) => `${b.minF} to ${b.maxF}°F: ${displayPoints(b.points)}`).join('; ')}`
        : 'This season is no longer configured.';
    }
    default:
      return 'Review current settings before saving.';
  }
}
