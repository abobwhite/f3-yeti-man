import type { Block } from '@slack/types';
import {
  actionBlock,
  button,
  headerBlock,
  sectionBlock,
  singleListView,
} from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import { type HomeResult, homeResultBlocks } from './home-results.ts';
import type { SetupStatus } from './setup-status.ts';
import { setupRequiredMessage } from './setup-status.ts';
export type AdminHomeStatus = { blocks?: Block[]; history?: Block };
export function setupHome(
  status: SetupStatus,
  isAdmin: boolean,
  notice?: string,
  resumeDraft?: string,
  adminBlocks: Block[] = [],
  result?: HomeResult,
  adminStatus?: AdminHomeStatus,
) {
  return singleListView({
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
      ...(isAdmin ? (adminStatus?.blocks ?? []) : []),
      headerBlock('F3 Yeti Man configuration'),
      ...(!status.ready
        ? [sectionBlock(setupRequiredMessage(status))]
        : [actionBlock(button('Add downrange entry', 'yeti_downrange_add'))]),
      ...(isAdmin
        ? [
            ...(status.warnings?.map((w) => sectionBlock(escapeSlackText(w))) ?? []),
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
            ...(adminStatus?.history ? [adminStatus.history] : []),
            ...adminBlocks,
          ]
        : []),
    ],
  });
}
