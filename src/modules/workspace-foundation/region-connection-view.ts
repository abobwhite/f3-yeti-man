import type { ModalView } from '@slack/types';
import { inputBlock, modalErrorBlock, plainText, sectionBlock } from '../../shared/slack-blocks.ts';

export function regionalConnectionNotice(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  const messages: Record<string, string> = {
    REGION_ALREADY_CLAIMED:
      'This region is already linked to another workspace. Ask the operator to review ownership before continuing.',
    REGION_RELINK_FORBIDDEN:
      'This workspace is already linked to a different region. Changing regions requires a reviewed migration.',
    REGIONAL_KEY_EDITOR_REQUIRED:
      'This API key needs edit access to the selected region in the F3 Nation App.',
    REGIONAL_KEY_UNAVAILABLE:
      'The F3 Nation App could not validate this key. Check the key and environment, then retry.',
    REGIONAL_KEY_INVALID_RESPONSE:
      'The F3 Nation App returned unsupported permission data. Retry later or contact the operator.',
    REGIONAL_CONNECTION_CHANGED:
      'The connection changed while this form was open. Reopen it before replacing the key.',
    REGIONAL_CONNECTION_REQUIRED:
      'Connect this workspace to the F3 Nation App before configuring Yeti Man.',
    NOT_FOUND_OR_FORBIDDEN: 'Current Yeti Man administrator access is required.',
  };
  return (
    messages[code] ??
    'The connection was not saved. Check the selected region and API key, then retry.'
  );
}
export function regionConnectionView(
  status: { version: number; f3NationRegionId: number } | undefined,
  operationId: string,
  error?: string,
): ModalView {
  return {
    type: 'modal',
    callback_id: 'yeti_region_connection',
    title: plainText('F3 Nation App connection'),
    close: plainText('Cancel'),
    submit: plainText('Save connection'),
    notify_on_close: true,
    private_metadata: JSON.stringify({
      version: status?.version ?? 0,
      ...(status ? { regionId: status.f3NationRegionId } : {}),
      operationId,
    }),
    blocks: [
      ...(error ? [modalErrorBlock(error)] : []),
      sectionBlock(
        'Connect this workspace using an F3 Nation App API key with edit access to your region. Use a staging key for staging and a production key for production. The key is stored encrypted and is never shown again.',
      ),
      ...(status
        ? [
            sectionBlock(
              'Your region is already linked. Saving replaces its API key; competition history stays in this workspace.',
            ),
          ]
        : [
            inputBlock('regional_region', 'Region', {
              type: 'external_select',
              action_id: 'regional_region',
              min_query_length: 2,
              placeholder: plainText('Search F3 Nation App regions'),
            }),
          ]),
      inputBlock('regional_key', status ? 'Replacement API key' : 'Regional API key', {
        type: 'plain_text_input',
        action_id: 'regional_key',
        max_length: 3000,
      }),
    ],
  };
}
