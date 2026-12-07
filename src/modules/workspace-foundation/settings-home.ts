import { actionBlock, button, sectionBlock } from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import type { ReadyConfiguration } from './configuration.ts';
export function settingsHomeBlocks(configuration: ReadyConfiguration, adminUserIds: string[]) {
  return [
    { type: 'divider' as const },
    {
      ...sectionBlock(
        `*Region*\n${escapeSlackText(configuration.regionName)} · ${escapeSlackText(configuration.timezone)}`,
      ),
      accessory: button('Edit', 'yeti_settings_region'),
    },
    { type: 'divider' as const },
    {
      ...sectionBlock(
        `*AOs*\n${configuration.aos
          .filter((a) => a.active)
          .map((a) => `${escapeSlackText(a.name)} · <#${a.channelId}>`)
          .join('\n')
          .slice(0, 2700)}`,
      ),
      accessory: button('Edit', 'yeti_settings_aos'),
    },
    { type: 'divider' as const },
    {
      ...sectionBlock(
        '*Temperature ranges & points*\nChoose a season in the shared editor to view its applied ranges or preview changes.',
      ),
      accessory: button('Edit', 'yeti_settings_scoring'),
    },
    { type: 'divider' as const },
    {
      ...sectionBlock(
        `*Integrations*\nAutomatic Backblast replies: ${configuration.automaticBackblastRepliesEnabled ? 'On' : 'Off'}${configuration.trustedF3BotUserId ? ` · <@${configuration.trustedF3BotUserId}>` : ''}`,
      ),
      accessory: button('Edit', 'yeti_settings_integrations'),
    },
    { type: 'divider' as const },
    sectionBlock(
      `*Administrators*\nSlack workspace owners/admins inherit access.\nDesignated: ${adminUserIds.map((id) => `<@${id}>`).join(', ')}`,
    ),
    actionBlock(button('Edit administrators', 'yeti_admins_open')),
    { type: 'divider' as const },
  ];
}
