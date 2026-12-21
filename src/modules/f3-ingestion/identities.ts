import { z } from 'zod';
import type { NationReference } from '../entry-capture/nation-capture.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { F3NationClient } from '../workspace-foundation/f3-nation/client.ts';
import { workspaceNationClient } from '../workspace-foundation/f3-nation/client.ts';
import type { ExternalAttendee } from './f3-backblast.ts';

const memberSchema = z.object({
  id: z.string().regex(/^U[A-Z0-9]+$/),
  team_id: z.string(),
  deleted: z.boolean(),
  is_bot: z.boolean().optional(),
  is_app_user: z.boolean().optional(),
});
export type IdentitySlack = {
  users: {
    list(args: { cursor?: string; limit: number }): Promise<unknown>;
    info(args: { user: string }): Promise<unknown>;
  };
};
export function createNationIdentities(api: F3NationClient, now = () => Date.now()) {
  const cache = new Map<string, { expires: number; links: Map<number, string> }>();
  const inflight = new Map<string, Promise<Map<number, string>>>();
  async function roster(teamId: string, slack: IdentitySlack, client: F3NationClient) {
    const cacheKey = `${teamId}:${client.connectionVersion ?? 0}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.expires > now()) return cached.links;
    const pending = inflight.get(cacheKey);
    if (pending) return pending;
    const work = (async () => {
      const members: z.infer<typeof memberSchema>[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < 20; page++) {
        const result = z
          .object({
            ok: z.literal(true),
            members: z.array(z.unknown()).max(200),
            response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
          })
          .safeParse(await slack.users.list({ limit: 200, ...(cursor ? { cursor } : {}) }));
        if (!result.success) throw new Error('LOCAL_ROSTER_UNAVAILABLE');
        for (const raw of result.data.members) {
          const m = memberSchema.safeParse(raw);
          if (
            m.success &&
            m.data.team_id === teamId &&
            !m.data.deleted &&
            !m.data.is_bot &&
            !m.data.is_app_user
          )
            members.push(m.data);
        }
        cursor = result.data.response_metadata?.next_cursor || undefined;
        if (!cursor) break;
        if (seen.has(cursor) || page === 19) throw new Error('LOCAL_ROSTER_INCOMPLETE');
        seen.add(cursor);
      }
      if (new Set(members.map((m) => m.id)).size !== members.length)
        throw new Error('LOCAL_ROSTER_INCOMPLETE');
      const links = new Map<number, string>();
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, members.length) }, async () => {
          for (;;) {
            const index = next++;
            if (index >= members.length) return;
            const member = members[index];
            let raw: unknown;
            try {
              raw = await client.get(`/v1/slack/user/${teamId}/${member.id}`, {}, true);
            } catch (error) {
              if (
                typeof error === 'object' &&
                error !== null &&
                'status' in error &&
                error.status === 404
              )
                continue;
              throw error;
            }
            const link = z
              .object({ userId: z.number().int().positive().safe().nullable() })
              .parse(raw);
            if (link.userId === null) continue;
            if (links.has(link.userId)) throw new Error('AMBIGUOUS_LOCAL_IDENTITIES');
            links.set(link.userId, member.id);
          }
        }),
      );
      if (cache.size >= 100) cache.delete(cache.keys().next().value as string);
      cache.set(cacheKey, { expires: now() + 600000, links });
      return links;
    })();
    inflight.set(cacheKey, work);
    try {
      return await work;
    } finally {
      inflight.delete(cacheKey);
    }
  }
  return {
    async resolve(
      teamId: string,
      attendees: ExternalAttendee[],
      historical: NationReference['identities'],
      slack: IdentitySlack,
      context?: WorkspaceContext,
    ) {
      if (context && context.teamId !== teamId) throw Error('LOCAL_MEMBER_CHANGED');
      const client = context ? await workspaceNationClient(api, context) : api;
      const links = await roster(teamId, slack, client),
        old = new Map(historical.map((h) => [h.f3UserId, h.userId]));
      const result: NationReference['identities'] = [];
      for (const attendee of attendees) {
        const userId = links.get(attendee.f3UserId) ?? old.get(attendee.f3UserId);
        if (!userId) continue;
        if (!old.has(attendee.f3UserId)) {
          const current = z
            .object({ ok: z.literal(true), user: memberSchema })
            .safeParse(await slack.users.info({ user: userId }));
          if (
            !current.success ||
            current.data.user.id !== userId ||
            current.data.user.team_id !== teamId ||
            current.data.user.deleted ||
            current.data.user.is_bot ||
            current.data.user.is_app_user
          )
            throw new Error('LOCAL_MEMBER_CHANGED');
        }
        result.push({ f3UserId: attendee.f3UserId, userId, isQ: attendee.isQ });
      }
      if (new Set(result.map((r) => r.userId)).size !== result.length)
        throw new Error('AMBIGUOUS_LOCAL_IDENTITIES');
      return result.sort((a, b) => a.userId.localeCompare(b.userId));
    },
  };
}
