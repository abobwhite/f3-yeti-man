import { z } from 'zod';

const id = z.string().regex(/^[A-Z][A-Z0-9]+$/);
export const sourceSchema = z.object({
  channelId: id,
  messageTs: z.string().regex(/^\d+\.\d+$/),
  role: z.enum(['preblast', 'backblast']),
  qUserIds: z.array(id).default([]),
});
