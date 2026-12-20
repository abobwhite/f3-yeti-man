import { actionBlock, button, sectionBlock, sectionParagraphs } from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import type { ReadyConfiguration } from './configuration.ts';
export function regionSettingsHomeBlock(configuration: ReadyConfiguration) {
  return {
    ...sectionBlock(
      `*Region*\n${escapeSlackText(configuration.regionName)} · ${escapeSlackText(configuration.timezone)}`,
    ),
    accessory: button('Edit', 'yeti_settings_region'),
  };
}
export function settingsHomeBlocks(configuration: ReadyConfiguration, adminUserIds: string[]) {
  return [
    { type: 'divider' as const },
    regionSettingsHomeBlock(configuration),
    { type: 'divider' as const },
    ...sectionParagraphs([
      '*AOs*',
      ...configuration.aos
        .filter((a) => a.active)
        .map((a) => `${escapeSlackText(a.name)} · <#${a.channelId}>`),
    ]).map((block, index) =>
      index === 0 ? { ...block, accessory: button('Edit', 'yeti_settings_aos') } : block,
    ),
    { type: 'divider' as const },
    {
      ...sectionBlock(
        `*Integrations*\nAutomatic Backblast replies: ${configuration.automaticBackblastRepliesEnabled ? 'On' : 'Off'}${configuration.trustedF3BotUserId ? ` · <@${configuration.trustedF3BotUserId}>` : ''}\nDownrange channel: ${configuration.downrangeChannelId ? `<#${configuration.downrangeChannelId}>` : 'Disabled'}`,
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
