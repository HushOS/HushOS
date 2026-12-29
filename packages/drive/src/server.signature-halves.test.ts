import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeEach, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    resetDatabase,
} from '../../db/test/helpers';
import { onSigningVersion3, penV2 } from '../../db/test/writing';
import { epoch, folder, keyEnvelope, member, minted, root, share } from '../test/fixtures';
import * as server from './server';

/*
 * The lattice halves of version 2 signatures at the domain: what a request brings is what a reader is handed,
 * for as long as the reader can read anything in that drive. How they are checked and stored is packages/db's
 * (record-signatures.test.ts, halves.test.ts).
 */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const digest = (signature: Uint8Array) => b64(createHash('sha256').update(signature).digest());

beforeEach(resetDatabase);
afterAll(closeDatabase);

/* A folder in the top one, signed in version 2, in the request that makes it. */
async function signedFolder() {
    const owner = await member();
    const top = await root(owner);
    const guest = await createTestAccount();
    await createTestIdentity(guest.userId);
    // Shared before the upgrade, as most shares were.
    const shareId = await share(owner, await folder(owner, top), guest, 'viewer');
    await onSigningVersion3(owner.userId);
    const pen = penV2(owner.userId);
    const node = minted('node', owner.workspaceId);
    const metadataEnvelope = randomBytes(296);
    const statement = {
        workspaceId: owner.workspaceId,
        nodeId: node.id,
        kind: 'folder',
        metadataVersion: 1,
    } as const;
    const wire = {
        id: node.id,
        idSeed: node.seed,
        parentId: top.id,
        keyEpoch: await epoch(owner.workspaceId),
        parentKeyEpoch: top.keyEpoch,
        keyEnvelope: b64(keyEnvelope()),
        metadataEnvelope: b64(metadataEnvelope),
        metadataSignature: b64(await pen.name(statement, metadataEnvelope)),
    };
    const { batches, records } = await pen.sent();
    const halves = {
        batches: batches.map(({ count, signature }) => ({ count, signature: b64(signature) })),
        records: records.map(({ id, path, ...at }) => ({ ...at, id: b64(id), path: b64(path) })),
    };
    return { owner, guest, shareId, wire, halves, id: digest(pen.signed[0]!.ed25519) };
}
const refusal = (promise: Promise<unknown>) =>
    promise.then(
        () => null,
        (error: unknown) => {
            if (!(error instanceof server.DriveError)) throw error;
            return { status: error.status, code: error.code };
        },
    );

test('somebody one folder is shared with is handed them, until it no longer is', async () => {
    const { owner, guest, shareId, wire, halves, id } = await signedFolder();
    await server.createFolders(owner.userId, owner.workspaceId, [wire], halves);
    const asks = () => server.signatureHalves(guest.userId, owner.workspaceId, [id]);
    expect(await asks()).toEqual(halves);
    await server.revokeShare(owner.userId, owner.workspaceId, shareId);
    expect(await refusal(asks())).toEqual({ status: 404, code: 'not-found' });
});

test('halves of another record store nothing, neither the folder nor themselves', async () => {
    const { owner, wire, halves, id } = await signedFolder();
    const { halves: others } = await signedFolder();
    const make = (sent: typeof halves) =>
        server.createFolders(owner.userId, owner.workspaceId, [wire], sent);
    const mixed = { batches: others.batches, records: halves.records };
    expect(await refusal(make(mixed))).toEqual({ status: 400, code: 'bad-signature' });
    expect(await server.signatureHalves(owner.userId, owner.workspaceId, [id])).toEqual({
        batches: [],
        records: [],
    });
    expect((await make(halves)).nodes).toHaveLength(1);
});
