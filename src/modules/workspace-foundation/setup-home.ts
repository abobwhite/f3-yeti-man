import type { Block } from '@slack/types';
import { actionBlock, button, headerBlock, sectionBlock } from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import { type HomeResult, homeResultBlocks } from './home-results.ts';
import type { SetupStatus } from './setup-status.ts';
import { setupRequiredMessage } from './setup-status.ts';
export function setupHome(
  status: SetupStatus,
  isAdmin: boolean,
  notice?: string,
  resumeDraft?: string,
  adminBlocks: Block[] = [],
  result?: HomeResult,
) {
  return {
    type: 'home' as const,
    blocks: [
      ...homeResultBlocks(
        isAdmin
          ? (result ??
              (notice
                ? {
                    id: 'legacy',
                    message: notice,
                    status: /not saved|failed|could not/i.test(notice) ? 'failure' : 'success',
                  }
                : undefined))
          : undefined,
      ),
      headerBlock('F3 Yeti Man configuration'),
      sectionBlock(status.ready ? 'Competition setup is confirmed.' : setupRequiredMessage(status)),
      ...(isAdmin
        ? [
            ...(status.warnings?.slice(0, 8).map((w) => sectionBlock(escapeSlackText(w))) ?? []),
            ...adminBlocks,
            ...(!status.ready
              ? [
                  actionBlock(
                    button('Configure setup', 'yeti_setup_open'),
                    ...(resumeDraft
                      ? [button('Continue draft', 'yeti_setup_resume', resumeDraft)]
                      : []),
                  ),
                ]
              : []),
          ]
        : []),
    ],
  };
}
