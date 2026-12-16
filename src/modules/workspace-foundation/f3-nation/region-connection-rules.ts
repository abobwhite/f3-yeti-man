import { z } from 'zod';
import type { F3NationClient } from './client.ts';
import { f3Id } from './directory.ts';

/** /org/mine uses the key's own grants, never the human owner's unrelated roles. */
export async function verifyRegionEditor(api: F3NationClient, regionId: number): Promise<void> {
  f3Id.parse(regionId);
  async function read(path: string) {
    try {
      return await api.get(path, {}, true);
    } catch {
      throw new Error('REGIONAL_KEY_UNAVAILABLE');
    }
  }
  const grants = z
    .object({ orgs: z.array(z.object({ id: f3Id, roles: z.array(z.string()) })).max(2000) })
    .safeParse(await read('/v1/org/mine'));
  if (!grants.success) throw new Error('REGIONAL_KEY_INVALID_RESPONSE');
  const ancestors = new Set<number>();
  let id: number | null = regionId;
  while (id !== null) {
    if (ancestors.has(id) || ancestors.size >= 16) throw new Error('REGIONAL_KEY_INVALID_RESPONSE');
    const parsed = z
      .object({
        org: z.object({
          id: f3Id,
          parentId: f3Id.nullable(),
          orgType: z.string(),
          isActive: z.literal(true),
        }),
      })
      .safeParse(await read(`/v1/org/id/${id}`));
    if (
      !parsed.success ||
      parsed.data.org.id !== id ||
      (id === regionId && parsed.data.org.orgType !== 'region')
    )
      throw new Error('REGIONAL_KEY_INVALID_RESPONSE');
    ancestors.add(id);
    id = parsed.data.org.parentId;
  }
  if (
    !grants.data.orgs.some(
      (g) => ancestors.has(g.id) && g.roles.some((r) => r === 'editor' || r === 'admin'),
    )
  )
    throw new Error('REGIONAL_KEY_EDITOR_REQUIRED');
}

export function assertRegionConnectionChange(
  current: { f3NationRegionId: number; version: number } | null,
  id: number,
  expectedVersion: number,
  configuredRegionId?: number,
) {
  if (
    (current && current.f3NationRegionId !== id) ||
    (configuredRegionId !== undefined && configuredRegionId !== id)
  )
    throw Error('REGION_RELINK_FORBIDDEN');
  if ((current?.version ?? 0) !== expectedVersion) throw Error('REGIONAL_CONNECTION_CHANGED');
}
