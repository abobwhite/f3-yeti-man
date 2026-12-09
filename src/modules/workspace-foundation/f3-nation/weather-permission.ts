import { z } from 'zod';
import type { F3NationClient } from './client.ts';
import { f3Id } from './directory.ts';

/** A local Yeti role never grants upstream editor rights; the API key still enforces its own scope. */
export async function requireNationWeatherEditor(
  api: F3NationClient,
  actor: { teamId: string; userId: string },
  event: { orgId: number; regionId: number },
): Promise<number> {
  const link = z
    .object({ userId: f3Id })
    .parse(
      await api.get(
        `/v1/slack/user/${encodeURIComponent(actor.teamId)}/${encodeURIComponent(actor.userId)}`,
        {},
        true,
      ),
    );
  const result = z
    .object({
      user: z.object({
        id: f3Id,
        roles: z.array(z.object({ orgId: f3Id, roleName: z.string().nullable() })).max(1000),
      }),
    })
    .parse(await api.get(`/v1/user/id/${link.userId}`, { includePii: 'false' }, true));
  if (result.user.id !== link.userId) throw new Error('NATION_PERMISSION_DENIED');
  const roleOrgs = new Set(
    result.user.roles
      .filter((r) => r.roleName === 'editor' || r.roleName === 'admin')
      .map((r) => r.orgId),
  );
  if (roleOrgs.has(event.orgId) || roleOrgs.has(event.regionId)) return link.userId;
  const seen = new Set<number>([event.orgId]);
  let orgId: number | null = event.regionId;
  for (let depth = 0; orgId !== null && depth < 32; depth++) {
    if (seen.has(orgId)) throw new Error('NATION_PERMISSION_DENIED');
    seen.add(orgId);
    const { org } = z
      .object({ org: z.object({ id: f3Id, parentId: f3Id.nullable() }) })
      .parse(await api.get(`/v1/org/id/${orgId}`, {}, true));
    if (org.id !== orgId) throw new Error('NATION_PERMISSION_DENIED');
    if (org.parentId !== null && roleOrgs.has(org.parentId)) return link.userId;
    orgId = org.parentId;
  }
  throw new Error('NATION_PERMISSION_DENIED');
}
