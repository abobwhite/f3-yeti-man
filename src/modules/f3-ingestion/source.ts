import { z } from 'zod';

const id = z.string().regex(/^[A-Z][A-Z0-9]+$/);
const ts = z.string().regex(/^\d{1,12}\.\d{1,6}$/);
export const sourceEventSchema = z.object({
  claimedUserId: id.optional(),
  teamId: id,
  eventId: z.string().min(1).max(200),
  channelId: id,
  messageTs: ts,
  order: z.string().regex(/^\d{20}$/),
  deleted: z.boolean(),
});
export const trustedBotSchema = z.object({
  ok: z.literal(true),
  user: z.object({
    id,
    team_id: id,
    is_bot: z.literal(true),
    deleted: z.literal(false),
    profile: z.object({ bot_id: id }),
  }),
});
export type SourceEvent = z.infer<typeof sourceEventSchema>;
export function sourceOrder(value: string): string {
  ts.parse(value);
  const [seconds, micros] = value.split('.');
  return `${seconds.padStart(14, '0')}${micros.padEnd(6, '0')}`;
}
/** Call only after signature verification. No narrative is retained in the inbox. */
export function normalizeMessageEvent(raw: unknown, appId: string): SourceEvent | null {
  const envelope = z
    .object({
      type: z.literal('event_callback'),
      api_app_id: z.literal(appId),
      team_id: id,
      event_id: z.string().min(1).max(200),
      event: z.object({
        type: z.literal('message'),
        user: id.optional(),
        channel: id,
        subtype: z.string().optional(),
        ts: ts.optional(),
        event_ts: ts.optional(),
        thread_ts: ts.optional(),
        deleted_ts: ts.optional(),
        message: z
          .object({
            ts: ts,
            user: id.optional(),
            thread_ts: ts.optional(),
            edited: z.object({ ts: ts }).optional(),
          })
          .optional(),
      }),
    })
    .safeParse(raw);
  if (!envelope.success) return null;
  const { event: e, team_id: teamId, event_id: eventId } = envelope.data;
  if (
    !e.channel.startsWith('C') ||
    ![undefined, 'bot_message', 'message_changed', 'message_deleted'].includes(e.subtype)
  )
    return null;
  const messageTs =
    e.subtype === 'message_deleted'
      ? e.deleted_ts
      : e.subtype === 'message_changed'
        ? e.message?.ts
        : e.ts;
  const threadTs = e.subtype === 'message_changed' ? e.message?.thread_ts : e.thread_ts;
  if (!messageTs || (threadTs && threadTs !== messageTs)) return null;
  const revision = e.event_ts ?? e.message?.edited?.ts ?? messageTs;
  return sourceEventSchema.parse({
    teamId,
    ...((e.subtype === 'message_changed' ? e.message?.user : e.user)
      ? { claimedUserId: e.subtype === 'message_changed' ? e.message?.user : e.user }
      : {}),
    eventId,
    channelId: e.channel,
    messageTs,
    order: sourceOrder(revision),
    deleted: e.subtype === 'message_deleted',
  });
}

export type ParsedBackblast = {
  eventInstanceId?: number;
  localDate: string;
  regionLabel?: string;
  aoLabel?: string;
};
function blockText(value: unknown, depth = 0): string {
  if (depth > 8 || value === null || typeof value !== 'object') return '';
  if (Array.isArray(value))
    return value
      .slice(0, 100)
      .map((v) => blockText(v, depth + 1))
      .join('\n');
  const v = value as Record<string, unknown>;
  if (['mrkdwn', 'plain_text', 'text'].includes(String(v.type)) && typeof v.text === 'string')
    return v.text.slice(0, 6000);
  if (v.type === 'user' && typeof v.user_id === 'string') return `<@${v.user_id}>`;
  return ['text', 'fields', 'elements']
    .map((k) => blockText(v[k], depth + 1))
    .filter(Boolean)
    .join('\n');
}
/** Supported upstream Block Kit fields and edit payload only; never inspect moleskin for identities. */
export function parseBackblast(raw: unknown): ParsedBackblast | null {
  try {
    if (JSON.stringify(raw).length > 150_000) return null;
    const m = z
      .object({
        text: z.string().optional(),
        blocks: z.array(z.unknown()).max(100).optional(),
        metadata: z
          .object({ event_type: z.string(), event_payload: z.unknown().optional() })
          .optional(),
      })
      .parse(raw);
    let payload: unknown =
      m.metadata?.event_type === 'backblast' ? m.metadata.event_payload : undefined;
    for (const block of m.blocks ?? []) {
      const actions = z
        .object({
          type: z.literal('actions'),
          elements: z.array(
            z.object({
              action_id: z.string().optional(),
              value: z.string().max(100_000).optional(),
            }),
          ),
        })
        .safeParse(block);
      for (const a of actions.success ? actions.data.elements : [])
        if (a.action_id === 'edit-backblast' && a.value) payload = JSON.parse(a.value);
    }
    const p = z
      .object({
        event_instance_id: z.number().int().positive().safe(),
        date: z.iso.date().optional(),
      })
      .safeParse(payload);
    if (payload !== undefined && !p.success) return null;
    // Downrange posts have no edit button or metadata. Labeled fields select candidates only;
    // original-event meta.downrange_posts must subsequently prove the exact source tuple.
    const text =
      (m.blocks ?? [])
        .filter((b) => typeof b === 'object' && b !== null && 'type' in b && b.type === 'section')
        .map((b) => blockText(b))
        .join('\n') ||
      m.text ||
      '';
    if (!p.success && !/\b(?:Downrange|Backblast)\b/i.test(text)) return null;
    const labels = new Map<string, string>();
    for (const line of text.split('\n')) {
      const match = /^\s*\*?(DATE|REGION|AO)\*?\s*:\*?\s*(.*?)\s*$/i.exec(line);
      if (match) {
        if (labels.has(match[1].toUpperCase())) return null;
        labels.set(match[1].toUpperCase(), match[2].replaceAll('*', '').trim());
      }
    }
    const payloadDate = p.success ? p.data.date : undefined;
    if (payloadDate && labels.has('DATE') && labels.get('DATE') !== payloadDate) return null;
    const date = z.iso.date().safeParse(payloadDate ?? labels.get('DATE'));
    if (!date.success) return null;
    return {
      ...(p.success ? { eventInstanceId: p.data.event_instance_id } : {}),
      localDate: date.data,
      regionLabel: labels.get('REGION'),
      aoLabel: labels.get('AO'),
    };
  } catch {
    return null;
  }
}
