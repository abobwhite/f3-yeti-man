import { z } from 'zod';
import { inputBlock, plainText } from '../../shared/slack-blocks.ts';

export function regionKeyInput(connected: boolean) {
  return {
    ...inputBlock(
      'wizard_regional_key',
      connected ? 'Replacement regional API key' : 'Regional API key',
      {
        type: 'plain_text_input',
        action_id: 'value',
        max_length: 3000,
        placeholder: plainText(
          connected ? 'Leave blank to keep the current key' : 'Paste a regional editor key',
        ),
      },
    ),
    optional: connected,
  };
}

/** The key is read only from the current submission, never from durable wizard state. */
export function submittedRegionKey(values: unknown) {
  const input = z
    .object({
      wizard_regional_key: z
        .object({ value: z.object({ value: z.string().max(3000).nullish() }) })
        .optional(),
    })
    .parse(values);
  return input.wizard_regional_key?.value.value?.trim() || undefined;
}
