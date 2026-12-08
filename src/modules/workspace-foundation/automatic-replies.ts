import type { ClientSession, MongoClient } from 'mongodb';
import type { ReadyConfiguration } from './configuration.ts';
import { assertWorkspaceContext, type WorkspaceContext } from './context.ts';

/** Future automatic ingestion must initiate its Slack request inside this boundary.
 * The callback starts the request synchronously and returns its response promise.
 * A settings save waits on the same configuration document until initiation is committed.
 * The remote response may arrive after OFF commits; a sent request cannot be recalled.
 */
export function createAutomaticReplyDispatcher(options: {
  client: MongoClient;
  configuration: {
    rawConfiguration(
      context: WorkspaceContext,
      session?: ClientSession,
    ): Promise<ReadyConfiguration | undefined>;
    assertConfigured(
      context: WorkspaceContext,
      expectedRevision?: number,
      session?: ClientSession,
    ): Promise<ReadyConfiguration>;
  };
}) {
  return {
    async dispatch<T>(
      context: WorkspaceContext,
      expectedRevision: number,
      initiate: () => Promise<T>,
      fence?: (session: ClientSession) => Promise<void>,
    ): Promise<{ status: 'suppressed' } | { status: 'initiated'; response: T }> {
      assertWorkspaceContext(context);
      const session = options.client.startSession();
      let initiated = false;
      try {
        // Never use withTransaction here: retrying a transaction must not repeat Slack calls.
        session.startTransaction();
        const current = await options.configuration.rawConfiguration(context, session);
        if (!current?.automaticBackblastRepliesEnabled) {
          await session.abortTransaction();
          return { status: 'suppressed' };
        }
        await options.configuration.assertConfigured(context, expectedRevision, session);
        await fence?.(session);
        // assertConfigured holds the document write fence, shared by settings saves.
        // There must be no await between this permission check and request initiation.
        initiated = true;
        const response = initiate();
        // Attach a rejection handler immediately while the local commit is in progress.
        const settled = response.then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        await session.commitTransaction();
        const result = await settled;
        if (!result.ok) throw result.error;
        return { status: 'initiated', response: result.value };
      } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        if (
          initiated &&
          !(
            typeof error === 'object' &&
            error !== null &&
            'retryAfter' in error &&
            Number(error.retryAfter) > 0
          )
        )
          throw new Error('AUTOMATIC_REPLY_OUTCOME_UNCERTAIN', { cause: error });
        throw error;
      } finally {
        await session.endSession();
      }
    },
  };
}
