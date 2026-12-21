import type { Db } from 'mongodb';

/** Erase credentials only for this exact recorded revocation on a still-inactive installation; claims/history survive. */
export async function removeRevokedRegionCredential(
  db: Db,
  appId: string,
  teamId: string,
  revocationId: string,
) {
  await db.client.withSession((session) =>
    session.withTransaction(
      async () => {
        const stopped = await db
          .collection<{
            _id: string;
            teamId: string;
            appId: string;
            active: boolean;
            regionalRevocationId?: string;
          }>('installations')
          .updateOne(
            { _id: teamId, teamId, appId, active: false, regionalRevocationId: revocationId },
            { $inc: { authorizationFence: 1 } },
            { session },
          );
        if (stopped.matchedCount !== 1) return;
        await db
          .collection('nationConnections')
          .updateOne({ teamId }, { $unset: { credential: '' } }, { session });
      },
      { timeoutMS: 10000 },
    ),
  );
}
