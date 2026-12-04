import { z } from 'zod';

const responseSchema = z.object({
  ok: z.literal(true),
  user: z.object({
    id: z.string(),
    team_id: z.string(),
    deleted: z.literal(false),
    is_bot: z.boolean().optional(),
    is_app_user: z.boolean().optional(),
    is_admin: z.boolean().optional(),
    is_owner: z.boolean().optional(),
    is_primary_owner: z.boolean().optional(),
  }),
});
const installerResponseSchema = responseSchema.extend({
  user: responseSchema.shape.user.extend({
    is_restricted: z.boolean().optional(),
    is_ultra_restricted: z.boolean().optional(),
  }),
});
export type SlackUserLookup = (token: string, userId: string) => Promise<unknown>;
export function isSlackWorkspaceAdmin(raw: unknown, teamId: string, userId: string): boolean {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) return false;
  const user = parsed.data.user;
  return (
    user.id === userId &&
    user.team_id === teamId &&
    user.is_bot !== true &&
    user.is_app_user !== true &&
    (user.is_admin === true || user.is_owner === true || user.is_primary_owner === true)
  );
}

// Slack's successful OAuth grant enforces workspace app policy. Verify the local
// human installer here without imposing a separate workspace-admin requirement.
export function isSlackWorkspaceInstaller(raw: unknown, teamId: string, userId: string): boolean {
  const parsed = installerResponseSchema.safeParse(raw);
  if (!parsed.success) return false;
  const user = parsed.data.user;
  return (
    user.id === userId &&
    user.team_id === teamId &&
    user.is_bot !== true &&
    user.is_app_user !== true &&
    user.is_restricted !== true &&
    user.is_ultra_restricted !== true
  );
}
