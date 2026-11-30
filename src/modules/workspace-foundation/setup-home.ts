import type { Block } from '@slack/types';
import {
  actionBlock,
  button,
  headerBlock,
  plainTextSections,
  sectionBlock,
} from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import type { SetupStatus } from './setup-status.ts';
import { setupRequiredMessage } from './setup-status.ts';
export function setupHome(
  status: SetupStatus,
  isAdmin: boolean,
  notice?: string,
  resumeDraft?: string,
  adminBlocks: Block[] = [],
) {
  return {
    type: 'home' as const,
    blocks: [
      headerBlock('F3 Yeti Man configuration'),
      sectionBlock(status.ready ? 'Competition setup is confirmed.' : setupRequiredMessage(status)),
      ...(isAdmin
        ? [
            ...(notice ? plainTextSections(notice) : []),
            ...(status.warnings?.slice(0, 8).map((w) => sectionBlock(escapeSlackText(w))) ?? []),
            ...adminBlocks,
            actionBlock(
              button(status.ready ? 'Edit configuration' : 'Configure setup', 'yeti_setup_open'),
              ...(resumeDraft ? [button('Continue draft', 'yeti_setup_resume', resumeDraft)] : []),
            ),
          ]
        : []),
    ],
  };
}
