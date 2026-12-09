import { z } from 'zod';
import type { ReadyConfiguration } from '../configuration.ts';
import { f3Id } from './directory.ts';

/** Evidence returned by F3 Nation App's includeSlackChannelId event read, never inferred from names. */
export const nationBackblastRouteSchema = z.object({
  regionId: f3Id,
  aoId: f3Id,
  channelId: z.string().regex(/^[CG][A-Z0-9]+$/),
});
export type NationBackblastRoute = z.infer<typeof nationBackblastRouteSchema>;
export function matchesNationBackblastRoute(
  config: ReadyConfiguration,
  channelId: string,
  route?: NationBackblastRoute,
): boolean {
  return (
    !!route &&
    route.channelId === channelId &&
    route.regionId === config.f3NationRegionId &&
    config.aos.some((a) => a.active && a.f3NationAoId === route.aoId)
  );
}
export function allowsAutomaticChannel(
  config: ReadyConfiguration,
  channelId: string,
  route?: NationBackblastRoute,
): boolean {
  return (
    config.downrangeChannelId === channelId ||
    config.aos.some((a) => a.active && a.channelId === channelId) ||
    matchesNationBackblastRoute(config, channelId, route)
  );
}
