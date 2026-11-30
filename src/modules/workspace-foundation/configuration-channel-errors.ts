import type { LocalChannel } from './channels.ts';

export class ConfigurationChannelIssues extends Error {
  readonly invitations: readonly LocalChannel[];
  readonly unavailableChannelIds: readonly string[];
  constructor(invitations: readonly LocalChannel[], unavailableChannelIds: readonly string[]) {
    super('CONFIGURATION_CHANNEL_ISSUES');
    this.invitations = invitations;
    this.unavailableChannelIds = unavailableChannelIds;
  }
}

/** Access failures can identify a selected ID without claiming it is a public invite target. */
export function isChannelAccessFailure(error: unknown): boolean {
  if (
    error instanceof Error &&
    [
      'Destination is not a writable local public channel.',
      'Actor is not a channel member.',
      'Unable to verify channel membership.',
    ].includes(error.message)
  )
    return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'data' in error &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'error' in error.data &&
    ['channel_not_found', 'not_in_channel', 'is_archived', 'restricted_action'].includes(
      String(error.data.error),
    )
  );
}
