import { z } from 'zod';
import { nationBackblastRouteSchema } from '../workspace-foundation/f3-nation/backblast-route.ts';
import { sourceSchema } from './entry-source.ts';
export const nationReferenceSchema = z.object({
  linkOrigin: z.literal('manual').optional(),
  destinationChannelId: z
    .string()
    .regex(/^C[A-Z0-9]+$/)
    .optional(),
  backblastRoute: nationBackblastRouteSchema.optional(),
  trustedBotUserId: z
    .string()
    .regex(/^[A-Z][A-Z0-9]+$/)
    .optional(),
  eventInstanceId: z.number().int().positive().safe(),
  regionId: z.number().int().positive().safe(),
  aoId: z.number().int().positive().safe(),
  aoName: z.string().min(1).max(300),
  localDate: z.iso.date(),
  manualStartTime: z.literal(true).optional(),
  localStartTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().min(1).max(100),
  source: sourceSchema.pick({ channelId: true, messageTs: true }),
  identities: z
    .array(
      z.object({
        f3UserId: z.number().int().positive().safe(),
        userId: z.string().regex(/^[A-Z][A-Z0-9]+$/),
        isQ: z.boolean(),
      }),
    )
    .max(1000),
});
export type NationReference = z.infer<typeof nationReferenceSchema>;
