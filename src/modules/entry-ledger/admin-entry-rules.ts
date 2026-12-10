import { z } from 'zod';
import type { Entry } from './entry-repository.ts';
export const adminQuerySchema = z.object({
  season: z.union([z.literal('current'), z.literal('all'), z.uuid()]).default('current'),
  status: z.enum(['active', 'archived', 'all']).default('active'),
  sort: z.enum(['newest', 'oldest']).default('newest'),
  aoId: z.uuid().optional(),
  paxUserId: z
    .string()
    .regex(/^[A-Z][A-Z0-9]+$/)
    .optional(),
});
export type AdminQuery = z.infer<typeof adminQuerySchema>;
export const parseAdminQuery = (raw: unknown) => adminQuerySchema.parse(raw);
export const lifecycleCommandSchema = z.object({
  entryId: z.uuid(),
  action: z.enum(['archive', 'restore']),
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(1).max(500),
  operationKey: z.string().min(1).max(200),
});
export function lifecycleEntry(
  before: Entry,
  action: 'archive' | 'restore',
  expectedVersion: number,
  reason: string,
  actor: string,
  now: Date,
): Entry {
  z.string().trim().min(1).max(500).parse(reason);
  const status = action === 'archive' ? 'archived' : 'active';
  if (before.status === status) return before;
  if (before.version !== expectedVersion) throw new Error('VERSION_CONFLICT');
  const { archivedBy: _by, archivedAt: _at, archiveReason: _reason, ...retained } = before;
  return {
    ...retained,
    status,
    version: before.version + 1,
    updatedBy: actor,
    updatedAt: now,
    ...(action === 'archive'
      ? { archivedBy: actor, archivedAt: now, archiveReason: reason.trim() }
      : {}),
  };
}

export function historicalAoOptions(
  configured: readonly { aoId: string; name: string }[],
  historical: readonly { aoId: string; name?: string | null }[],
) {
  const configuredIds = new Set(configured.map((a) => a.aoId));
  const choices = new Map(configured.map((a) => [a.aoId, { value: a.aoId, label: a.name }]));
  for (const item of historical) {
    const existing = choices.get(item.aoId);
    if (
      !existing ||
      (!configuredIds.has(item.aoId) && existing.label === 'Historical AO' && item.name)
    )
      choices.set(item.aoId, { value: item.aoId, label: item.name ?? 'Historical AO' });
  }
  return [...choices.values()];
}
/** Display-only save feedback; ledger queries remain the authority for filtering and access. */
export function matchesAdminQuery(
  query: AdminQuery,
  entry: { seasonId: string; status: Entry['status']; aoId: string; paxUserIds: readonly string[] },
) {
  return (
    (query.season === 'all' || query.season === 'current' || query.season === entry.seasonId) &&
    (query.status === 'all' || query.status === entry.status) &&
    (!query.aoId || query.aoId === entry.aoId) &&
    (!query.paxUserId || entry.paxUserIds.includes(query.paxUserId))
  );
}
