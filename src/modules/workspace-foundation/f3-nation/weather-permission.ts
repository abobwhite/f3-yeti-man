import { z } from 'zod';
import type { F3NationClient } from './client.ts';
import { f3Id } from './directory.ts';

/** Resolve attribution only. F3 Nation App authorizes the update using the configured API key. */
export async function resolveNationWeatherActor(
  api: F3NationClient,
  actor: { teamId: string; userId: string },
): Promise<number> {
  let response: unknown;
  try {
    response = await api.get(
      `/v1/slack/user/${encodeURIComponent(actor.teamId)}/${encodeURIComponent(actor.userId)}`,
      {},
      true,
    );
  } catch (error) {
    if (error instanceof Error && error.message === 'F3_API_RATE_LIMITED') throw error;
    if (error instanceof Error && error.message === 'F3_API_INVALID_RESPONSE')
      throw new Error('NATION_IDENTITY_INVALID_RESPONSE');
    const status = error instanceof Error && 'status' in error ? error.status : undefined;
    if (status === 404) throw new Error('NATION_ACTOR_NOT_LINKED');
    if (status === 401 || status === 403) throw new Error('NATION_IDENTITY_LOOKUP_DENIED');
    throw new Error('NATION_IDENTITY_LOOKUP_FAILED');
  }
  const link = z.object({ userId: f3Id.nullable() }).safeParse(response);
  if (!link.success) throw new Error('NATION_IDENTITY_INVALID_RESPONSE');
  if (link.data.userId === null) throw new Error('NATION_ACTOR_NOT_LINKED');
  return link.data.userId;
}
