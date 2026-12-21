import { ConfigurationChannelIssues } from '../configuration-channel-errors.ts';

export function wizardError(error: unknown): string | undefined {
  if (error instanceof ConfigurationChannelIssues) {
    const notices: string[] = [];
    if (error.invitations.length)
      notices.push(
        `Invite Yeti Man to these selected public channels before confirming setup:\n${error.invitations.map((c) => (c.name === c.channelId ? c.channelId : `#${c.name} (${c.channelId})`)).join('\n')}`,
      );
    if (error.unavailableChannelIds.length)
      notices.push(
        `Check these selected channels: ${error.unavailableChannelIds.join(', ')}. Choose writable public workspace channels, verify app access and ensure you are a channel member.`,
      );
    return [
      ...notices,
      'Your draft was kept. After fixing channel access, Continue draft and confirm again.',
    ].join('\n');
  }
  const code = error instanceof Error ? error.message : '';
  if (error instanceof Error && error.name === 'ZodError')
    return 'Check all required fields, whole-number scoring ranges and season dates.';
  const messages: Record<string, string> = {
    BACKFILL_INVALID_SEASON:
      'Select an unlocked season that has started, or leave Import past workouts blank.',

    REGIONAL_CONNECTION_REQUIRED:
      'Enter a regional API key with edit access to the selected F3 Nation App region.',
    REGIONAL_KEY_EDITOR_REQUIRED:
      'This API key needs edit access to the selected F3 Nation App region.',
    REGIONAL_KEY_UNAVAILABLE:
      'The F3 Nation App could not validate this key. Check the key and environment, then retry.',
    REGIONAL_KEY_INVALID_RESPONSE:
      'The F3 Nation App returned unsupported permission data. Retry later or contact the operator.',
    REGIONAL_CONNECTION_CHANGED:
      'The regional API key changed while this form was open. Reopen Region settings before trying again.',
    REGION_ALREADY_CLAIMED:
      'This region is already linked to another workspace. Ask the operator to review ownership.',
    SETUP_REQUIRED: 'Complete initial configuration before managing these settings.',
    REGION_RELINK_FORBIDDEN:
      'This workspace is already connected to a different region. Region changes require a reviewed migration.',
    F3_REGION_REQUIRED: 'Search for and select your region from F3 Nation App.',
    F3_API_UNAVAILABLE:
      'F3 Nation App is unavailable or access was denied. Your draft was kept; retry later or ask the operator to check API access.',
    F3_API_RATE_LIMITED:
      'F3 Nation App is rate limited. Your draft was kept; wait at least a minute before retrying.',
    F3_API_INVALID_RESPONSE:
      'F3 Nation App returned unsupported data. Your draft was kept; ask the operator to check the integration.',
    F3_API_INCOMPLETE:
      'The complete F3 Nation App directory could not be loaded. Your draft was kept; retry later.',
    F3_AO_MAPPING_REQUIRED:
      'Map every active F3 Nation App AO to its own verified public Slack channel.',
    F3_CATALOG_CHANGED:
      'The F3 Nation App catalog changed. Go back to Region and continue to refresh AOs and schedules, then review again.',
    F3_REGION_HISTORY_READ_ONLY:
      'This installation is already linked to a region. Relinking requires a separately reviewed migration.',
    F3_AO_IDENTITY_CONFLICT: 'Keep the saved F3 Nation App AO identity and channel.',
    F3_CATALOG_LIMIT: 'The upstream AO catalog exceeds the supported setup size.',
    F3_DIRECTORY_READ_ONLY: 'Manage AO names and workout schedules in F3 Nation App.',
    SCORING_UPDATE_IN_PROGRESS:
      'A scoring update is in progress. Configuration changes must wait until publication. Your draft was kept.',
    DRAFT_EXPIRED:
      'This draft expired after an hour without changes. Reopen configuration to start a fresh draft.',
    DRAFT_VIEW_CONFLICT:
      'This wizard is open in a newer window. Continue there or reopen configuration.',
    DRAFT_VERSION_CONFLICT:
      'This form is outdated. Continue from the current wizard window or reopen configuration.',
    WIZARD_METADATA_INVALID: 'This form is stale or unavailable. Reopen configuration to continue.',
    CONFIGURATION_HISTORY_UNAVAILABLE:
      'Configuration history needs operator repair before settings can be changed.',
    CONFIGURATION_REVISION_CONFLICT:
      'Configuration changed while this wizard was open. Your draft was kept; reopen configuration to review the current settings.',
    SEASON_CATALOG_CONFLICT:
      'Seasons changed while this wizard was open. Your draft was kept; reopen configuration before trying again.',
    SCORING_HISTORY_READ_ONLY:
      'Entries now exist. Scoring is read-only until reviewed recalculation is available. Reopen configuration to continue.',
    AO_CHANNEL_HISTORY_READ_ONLY:
      'An AO channel with competition history cannot be remapped here. Keep its saved channel; names and schedules can still be edited.',
    TIMEZONE_HISTORY_READ_ONLY:
      'The timezone cannot change after entries exist. Keep the recorded timezone.',
    SEASON_LOCKED: 'A locked season cannot be changed or removed. Keep its saved values.',
    SEASON_HAS_HISTORY:
      'A season with recorded entries cannot be removed. Its history must be retained.',
    SEASON_RETAINED_ENTRIES:
      'These dates would exclude recorded entries. Keep a date range containing all retained entries.',
    SEASON_OVERLAP:
      'Season dates overlap. Adjust the start and end dates so seasons do not overlap.',
    SEASON_REQUIRED: 'Add at least one season.',
    DUPLICATE_SEASON: 'Each season must have its own identity.',
    TRUSTED_F3_BOT_REQUIRED: 'Choose the F3 Nation App user or turn automatic replies Off.',
    TRUSTED_F3_BOT_INVALID:
      'Choose an active F3 Nation App/bot user from this workspace, not a human account.',
    ACTIVE_AO_REQUIRED: 'Configure at least one active workout AO in F3 Nation App.',
    F3_NO_WORKOUT_AOS: 'This region has no active public first-F workout AOs in F3 Nation App.',
    DOWNRANGE_CHANNEL_IS_AO:
      'Choose a separate channel for downrange; it cannot also be an AO channel.',
    DUPLICATE_AO_OR_CHANNEL:
      'Each AO must use a different channel. Restore an existing inactive AO to reuse its channel.',
    DUPLICATE_AO_SCHEDULE_SLOT: 'Remove duplicate workout days and start times.',
    NOT_FOUND_OR_FORBIDDEN:
      'This configuration is unavailable. Check your current Yeti Man admin access.',
  };
  const platform =
    typeof error === 'object' &&
    error !== null &&
    'data' in error &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'error' in error.data
      ? String(error.data.error)
      : undefined;
  if (
    [
      'channel_not_found',
      'not_in_channel',
      'user_not_found',
      'invalid_user',
      'is_archived',
      'restricted_action',
      'missing_scope',
      'not_authed',
      'invalid_auth',
      'token_revoked',
      'account_inactive',
    ].includes(platform ?? '')
  )
    return 'Check the selected workspace channel/user, app access and installation permissions before trying again.';
  if (
    [
      'Destination is not a writable local public channel.',
      'Actor is not a channel member.',
      'User is not an eligible local workspace member.',
      'Unable to verify channel membership.',
    ].includes(code)
  )
    return 'Choose a writable local public channel, invite the app and ensure you are a member, then try again.';
  if (code.startsWith('SEASON_RETAINED_ENTRIES:')) {
    const ids = code.slice('SEASON_RETAINED_ENTRIES:'.length).split(',');
    return `These dates would exclude retained entries. Impacted entry IDs: ${ids.slice(0, 20).join(', ')}${ids.length > 20 ? ` (and ${ids.length - 20} more)` : ''}. Keep a date range containing all retained entries.`;
  }
  if (messages[code]) return messages[code];
  if (/^(CHANNEL_|AO_|MEMBER_|USER_|REGION_)/.test(code))
    return 'Check the AO channel, bot membership and selected workspace users, then try again.';
  return undefined;
}

export function wizardNotice(error: unknown): string {
  const mapped = wizardError(error);
  if (mapped) return mapped;
  if (
    error instanceof Error &&
    /^(Enter |Add at least|Duplicate workout|Choose |Quarter-hour|Check this|A scoring band|Scoring bands|Region name|Season dates)/.test(
      error.message,
    )
  )
    return error.message;
  return 'This form is stale, expired or unavailable. Reopen configuration to continue.';
}
