/** Small typed builders for the Block Kit shapes shared by Home and modal views. */
export const plainText = (text: string) => ({ type: 'plain_text' as const, text });
export const markdownText = (text: string) => ({ type: 'mrkdwn' as const, text });

export const headerBlock = (text: string) => ({
  type: 'header' as const,
  text: plainText(text),
});

export const sectionBlock = (text: string) => ({
  type: 'section' as const,
  text: markdownText(text),
});

export const button = (text: string, actionId: string, value?: string) => ({
  type: 'button' as const,
  text: plainText(text),
  action_id: actionId,
  ...(value === undefined ? {} : { value }),
});

export const actionBlock = (...elements: ReturnType<typeof button>[]) => ({
  type: 'actions' as const,
  elements,
});

export const inputBlock = <T>(blockId: string, label: string, element: T, dispatch = false) => ({
  type: 'input' as const,
  block_id: blockId,
  label: plainText(label),
  element,
  ...(dispatch ? { dispatch_action: true } : {}),
});

export const textInputBlock = (
  blockId: string,
  label: string,
  initialValue = '',
  multiline = false,
  optional = false,
) => ({
  type: 'input' as const,
  block_id: blockId,
  label: plainText(label),
  element: {
    type: 'plain_text_input' as const,
    action_id: 'value',
    initial_value: initialValue,
    ...(multiline ? { multiline: true } : {}),
  },
  ...(optional ? { optional: true } : {}),
});

/** Long plain-text notices retain every channel while staying within Slack section limits. */
export const plainTextSections = (message: string) =>
  Array.from({ length: Math.ceil(message.length / 2500) }, (_, i) => ({
    type: 'section' as const,
    text: plainText(message.slice(i * 2500, (i + 1) * 2500)),
  }));

/** Slack alert blocks are modal-only and support at most 500 characters. */
export function modalErrorBlock(text: string) {
  if (!text || text.length > 500)
    throw new RangeError('Modal error text must be 1–500 characters.');
  return { type: 'alert' as const, level: 'error' as const, text: markdownText(text) };
}

/** Keep an admin list in one view; never offer a partial review for submission. */
export function singleListView<T extends { blocks: unknown[]; submit?: unknown }>(
  view: T,
): Omit<T, 'submit'> & ('submit' extends keyof T ? { submit?: T['submit'] } : object) {
  if (view.blocks.length <= 100) return view;
  const limited = {
    ...view,
    blocks: [
      sectionBlock(
        'This complete list exceeds Slack’s single-view limit. A larger-list interface is required to display it here.',
      ),
    ],
  };
  Reflect.deleteProperty(limited, 'submit');
  return limited;
}

/** Pack paragraphs together while retaining Slack’s section text limit. */
export function sectionParagraphs(paragraphs: readonly string[]) {
  const blocks: ReturnType<typeof sectionBlock>[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    for (let offset = 0; offset < paragraph.length; offset += 2500) {
      const part = paragraph.slice(offset, offset + 2500);
      if (current && current.length + part.length + 2 > 2500) {
        blocks.push(sectionBlock(current));
        current = '';
      }
      current += `${current ? '\n\n' : ''}${part}`;
    }
  }
  if (current) blocks.push(sectionBlock(current));
  return blocks;
}
