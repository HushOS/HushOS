import { randomBytes, randomUUID } from 'node:crypto';
import type { Edge } from '@/test/auth-edge.server';

/* Their own drive, for somebody signed in through the edge. Call each after loadEdge, whose database it uses. */
export async function signedIn(edge: Edge) {
    const helpers = await import('../../../../packages/db/test/helpers');
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    // A signing key the test holds, in place of the random bytes the account registered with.
    await edge.db.execute(`delete from account_identities where user_id = '${who.userId}'`);
    await helpers.createTestIdentity(who.userId);
    const { workspaceId } = (await edge.db.select().from(edge.schema.personalWorkspaces)).find(
        (row) => row.userId === who.userId,
    )!;
    return { userId: who.userId, workspaceId, cookie };
}

/* A family they made, whose one folder's key they hold. */
export async function ownFamily(edge: Edge, userId: string) {
    const helpers = await import('../../../../packages/db/test/helpers');
    const { groupId, areaIds } = await helpers.createTestFamily({ organizerId: userId });
    const workspaceId = areaIds[0]!;
    await edge.db.insert(edge.schema.workspaceKeys).values({
        workspaceId,
        userId,
        keyVersion: 1,
        workspaceKeyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
    return { groupId, workspaceId };
}

/* The top folder of a drive, and one in it. */
export async function folders(workspaceId: string, userId: string) {
    const { driveRepository: drive } = await import('@hushos/db');
    const signed = await import('../../../../packages/db/test/signed');
    const epochs = (await drive.allocateKeyEpochs(workspaceId, 2))!;
    const envelopes = (keyEpoch: number, parentKeyEpoch: number) => ({
        keyEpoch,
        parentKeyEpoch,
        keyEnvelope: randomBytes(72),
        metadataEnvelope: randomBytes(296),
    });
    const root = await signed.createRoot({
        workspaceId,
        userId,
        id: randomUUID(),
        envelopes: envelopes(epochs.from, 1),
    });
    if (root.status !== 'created') throw new Error(root.status);
    const made = await signed.createFolders({
        workspaceId,
        userId,
        folders: [
            {
                id: randomUUID(),
                parentId: root.root.id,
                envelopes: envelopes(epochs.from + 1, epochs.from),
            },
        ],
    });
    if (made.status !== 'created') throw new Error(made.status);
    return made.nodes[0]!;
}
