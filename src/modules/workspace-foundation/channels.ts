import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from './context.ts';
import { type MemberClient, requireMember } from './members.ts';

const slackId = z.string().regex(/^[A-Z][A-Z0-9]+$/);

export interface ChannelClient extends MemberClient {
  conversations: {
    list?(args: {
      types: 'public_channel';
      exclude_archived: true;
      limit: number;
      cursor?: string;
    }): Promise<unknown>;
    info(args: { channel: string }): Promise<{
      ok?: boolean;
      channel?: {
        id?: string;
        name?: string;
        context_team_id?: string;
        is_channel?: boolean;
        is_private?: boolean;
        is_ext_shared?: boolean;
        is_pending_ext_shared?: boolean;
        is_shared?: boolean;
        is_org_shared?: boolean;
        is_member?: boolean;
        is_archived?: boolean;
        is_frozen?: boolean;
        is_read_only?: boolean;
      };
    }>;
    members(args: { channel: string; cursor?: string; limit?: number }): Promise<{
      ok?: boolean;
      members?: string[];
      response_metadata?: { next_cursor?: string };
    }>;
  };
}

export interface LocalChannel {
  readonly channelId: string;
  readonly name: string;
}

/** Selected public channels that need the app invited before they can be used. */
export class ChannelInvitationRequired extends Error {
  readonly channels: readonly LocalChannel[];
  constructor(channels: readonly LocalChannel[]) {
    super('Destination is not a writable local public channel.');
    this.channels = channels;
  }
}

export async function requirePublicLocalDestination(
  context: WorkspaceContext,
  channelId: string,
  actorUserId: string,
  client: ChannelClient,
  assertActive: (context: WorkspaceContext) => Promise<unknown>,
): Promise<LocalChannel> {
  assertWorkspaceContext(context);
  slackId.parse(channelId);
  if (actorUserId !== context.actorUserId)
    throw new Error('Actor does not match verified context.');
  await requireMember(context, actorUserId, client, assertActive);
  const destination = await requirePublicLocalChannel(context, channelId, client, assertActive);
  let cursor: string | undefined;
  let actorIsMember = false;
  do {
    const page = await client.conversations.members({
      channel: channelId,
      ...(cursor ? { cursor } : {}),
      limit: 200,
    });
    if (!page.ok || !page.members) throw new Error('Unable to verify channel membership.');
    actorIsMember ||= page.members.includes(actorUserId);
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor && !actorIsMember);
  if (!actorIsMember) throw new Error('Actor is not a channel member.');
  return destination;
}

/** App access for a trusted stored message reference; does not grant an actor permission to create entries. */
export async function requirePublicLocalChannel(
  context: WorkspaceContext,
  channelId: string,
  client: ChannelClient,
  assertActive: (context: WorkspaceContext) => Promise<unknown>,
): Promise<LocalChannel> {
  assertWorkspaceContext(context);
  slackId.parse(channelId);
  await assertActive(context);
  const response = await client.conversations.info({ channel: channelId });
  const channel = response.channel;
  if (
    !response.ok ||
    !channel ||
    channel.id !== channelId ||
    channel.context_team_id !== context.teamId ||
    channel.is_channel !== true ||
    channel.is_private !== false ||
    channel.is_ext_shared !== false ||
    channel.is_pending_ext_shared !== false ||
    channel.is_shared !== false ||
    channel.is_org_shared === true ||
    channel.is_archived === true ||
    channel.is_frozen === true ||
    channel.is_read_only === true
  ) {
    throw new Error('Destination is not a writable local public channel.');
  }
  const destination = { channelId, name: channel.name ?? channelId };
  if (channel.is_member === false) throw new ChannelInvitationRequired([destination]);
  if (channel.is_member !== true)
    throw new Error('Destination is not a writable local public channel.');
  return destination;
}
