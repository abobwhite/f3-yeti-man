import { z } from 'zod';
import { type ChannelClient, requirePublicLocalDestination } from './channels.ts';
import { assertWorkspaceContext, type WorkspaceContext } from './context.ts';

const pageSchema = z.object({
  ok: z.literal(true),
  channels: z
    .array(z.object({ id: z.string().regex(/^[A-Z][A-Z0-9]+$/), name: z.string().max(300) }))
    .max(200),
  response_metadata: z.object({ next_cursor: z.string().max(2000).optional() }).optional(),
});

/** A draft suggestion only. Missing or unverifiable defaults never block optional setup. */
export async function defaultDownrangeChannel(
  context: WorkspaceContext,
  client: ChannelClient,
  assertActive: (context: WorkspaceContext) => Promise<unknown>,
  aoChannelIds: readonly string[] = [],
): Promise<string | null> {
  assertWorkspaceContext(context);
  await assertActive(context);
  if (!client.conversations.list) return null;
  try {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let index = 0; index < 10; index++) {
      const page = pageSchema.parse(
        await client.conversations.list({
          types: 'public_channel',
          exclude_archived: true,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        }),
      );
      const matches = page.channels.filter((channel) => channel.name === 'downrange');
      if (matches.length > 1) return null;
      if (matches.length === 1) {
        if (aoChannelIds.includes(matches[0].id)) return null;
        let memberPages = 0;
        const memberCursors = new Set<string>();
        const boundedClient: ChannelClient = {
          ...client,
          conversations: {
            ...client.conversations,
            members: async (args) => {
              if (++memberPages > 10 || (args.cursor && memberCursors.has(args.cursor)))
                throw new Error('DOWNRANGE_DISCOVERY_LIMIT');
              if (args.cursor) memberCursors.add(args.cursor);
              return client.conversations.members(args);
            },
          },
        };
        const verified = await requirePublicLocalDestination(
          context,
          matches[0].id,
          context.actorUserId,
          boundedClient,
          assertActive,
        );
        return verified.name === 'downrange' ? verified.channelId : null;
      }
      cursor = page.response_metadata?.next_cursor || undefined;
      if (!cursor || seen.has(cursor)) return null;
      seen.add(cursor);
    }
  } catch {
    // Keep optional setup available without echoing raw channel/transport details.
  }
  return null;
}
