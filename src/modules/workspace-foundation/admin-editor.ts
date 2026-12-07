import { inputBlock, sectionBlock } from '../../shared/slack-blocks.ts';
export function adminEditorBlocks(adminUserIds: string[]) {
  return [
    sectionBlock(
      'Slack workspace owners and admins inherit Yeti Man admin access automatically. Designate other local members here, regardless of their Slack role. Keep at least one designated admin.',
    ),
    inputBlock('admins', 'Designated admins', {
      type: 'multi_users_select',
      action_id: 'value',
      ...(adminUserIds.length ? { initial_users: adminUserIds } : {}),
      max_selected_items: 100,
    }),
  ];
}
