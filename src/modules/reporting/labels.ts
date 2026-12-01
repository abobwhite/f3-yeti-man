import type { Db } from 'mongodb';
import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';

const labelSchema = z.object({
  teamId: z.string(),
  userId: z.string().regex(/^[A-Z][A-Z0-9]+$/),
  label: z.string().trim().min(1).max(80),
  inactive: z.boolean().default(false),
});
const storedSchema = labelSchema.extend({ _id: z.string(), regionId: z.uuid() });
export type ReportLabel = z.infer<typeof labelSchema>;
export type LabelLookup = (c: WorkspaceContext, userIds: readonly string[]) => Promise<unknown>;
const slackUserSchema = z.object({
  ok: z.literal(true),
  user: z.object({
    id: z.string(),
    team_id: z.string(),
    deleted: z.boolean(),
    name: z.string().optional(),
    real_name: z.string().optional(),
    profile: z
      .object({ display_name: z.string().optional(), real_name: z.string().optional() })
      .optional(),
  }),
});

/** Look up credited identities only, with at most five concurrent Slack calls. */
export function createSlackReportLabelLookup(
  clientFor: (c: WorkspaceContext) => Promise<{
    users: { info(input: { user: string }): Promise<unknown> };
  }>,
): LabelLookup {
  return async (c, userIds) => {
    assertWorkspaceContext(c);
    z.array(z.string().regex(/^[A-Z][A-Z0-9]+$/))
      .max(100)
      .parse(userIds);
    const client = await clientFor(c);
    const result: ReportLabel[] = [];
    let index = 0;
    await Promise.all(
      Array.from({ length: Math.min(5, userIds.length) }, async () => {
        while (index < userIds.length) {
          const userId = userIds[index++];
          try {
            const response = slackUserSchema.safeParse(await client.users.info({ user: userId }));
            if (!response.success) continue;
            const user = response.data.user;
            if (user.id !== userId || user.team_id !== c.teamId) continue;
            const label =
              [user.profile?.display_name, user.profile?.real_name, user.real_name, user.name].find(
                (value) => value?.trim(),
              ) ?? userId;
            result.push({
              teamId: c.teamId,
              userId,
              label: safeReportLabel(label),
              inactive: user.deleted,
            });
          } catch {
            /* A failed user lookup retains cached identity or stable-ID fallback. */
          }
        }
      }),
    );
    return result;
  };
}

export function safeReportLabel(label: string): string {
  return [...label]
    .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
    .join('')
    .replace(/[<>@&]/g, '')
    .trim()
    .slice(0, 80);
}

export function createReportLabels(db: Db, lookup?: LabelLookup) {
  const cache = db.collection<z.infer<typeof storedSchema>>('reportLabels');
  return async (c: WorkspaceContext, userIds: readonly string[]) => {
    assertWorkspaceContext(c);
    const result = new Map<string, ReportLabel>();
    for (let start = 0; start < userIds.length; start += 100) {
      const ids = userIds.slice(start, start + 100);
      const saved = await cache
        .find({ teamId: c.teamId, regionId: c.regionId, userId: { $in: ids } })
        .limit(100)
        .toArray();
      for (const raw of saved) {
        const item = storedSchema.parse(raw);
        result.set(item.userId, item);
      }
      if (!lookup) continue;
      let values: ReportLabel[];
      try {
        values = z
          .array(labelSchema)
          .max(100)
          .parse(await lookup(c, ids));
      } catch {
        continue;
      }
      for (const item of values) {
        if (item.teamId !== c.teamId || !ids.includes(item.userId)) continue;
        const label = safeReportLabel(item.label);
        if (!label) continue;
        const safe = { ...item, label };
        result.set(item.userId, safe);
        const record = storedSchema.parse({
          ...safe,
          regionId: c.regionId,
          _id: `${c.teamId}:${c.regionId}:${item.userId}`,
        });
        await cache.replaceOne(
          { _id: record._id, teamId: c.teamId, regionId: c.regionId },
          record,
          { upsert: true },
        );
      }
    }
    return userIds.map(
      (userId) =>
        result.get(userId) ?? { teamId: c.teamId, userId, label: userId, inactive: false },
    );
  };
}
