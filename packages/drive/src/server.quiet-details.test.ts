import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { metadataStatement } from '../../db/src/signatures';
import { closeDatabase, resetDatabase, signerFor } from '../../db/test/helpers';
import { file, member, root, share, type Account } from '../test/fixtures';
import * as server from './server';

/*
 * Details nobody typed, written into thousands of old files: every device hears of them, and none of
 * the files looks as if someone had just worked on it.
 */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const LONG_AGO = '2025-01-02T03:04:05.000Z';

let owner: Account;
let photo: Awaited<ReturnType<typeof file>>;
beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    photo = await file(owner, await root(owner));
    await db.$client.query('update drive_nodes set updated_at = $1', [LONG_AGO]);
});
afterAll(closeDatabase);

function write(by: Account, seen: number, quiet?: boolean) {
    const metadataEnvelope = randomBytes(24 + 512 + 16);
    const statement = {
        workspaceId: owner.workspaceId,
        nodeId: photo.id,
        kind: 'file' as const,
        metadataVersion: seen + 1,
        metadataEnvelope,
    };
    return server.renameNode(by.userId, owner.workspaceId, photo.id, {
        metadataVersion: seen,
        keyEpoch: photo.keyEpoch,
        metadataEnvelope: b64(metadataEnvelope),
        metadataSignature: b64(signerFor(by.userId).sign(metadataStatement(statement))),
        quiet,
    });
}

test('a quiet write reaches every device and leaves the changed date; any other moves it', async () => {
    const before = await server.changes(owner.userId, owner.workspaceId, 0);
    const { node } = await write(owner, 1, true);
    expect(node).toMatchObject({ metadataVersion: 2, updatedAt: LONG_AGO });
    const { changes } = await server.changes(owner.userId, owner.workspaceId, before.nextCursor);
    expect(changes).toMatchObject([
        { kind: 'node', node: { id: photo.id, metadataEnvelope: node.metadataEnvelope } },
    ]);
    // Of two devices that write the same details, the second is refused, quiet or not.
    await expect(write(owner, 1, true)).rejects.toMatchObject({ code: 'stale', status: 409 });
    const loud = await write(owner, 2);
    expect(loud.node.updatedAt > LONG_AGO).toBe(true);
});

test('someone the file is shared with can’t change it without its owner’s Recent showing it', async () => {
    const guest = await member();
    await share(owner, photo, guest, 'editor');
    await expect(write(guest, 1, true)).rejects.toMatchObject({ code: 'invalid', status: 400 });
    const { node } = await write(guest, 1);
    expect(node.metadataVersion).toBe(2);
    expect(node.updatedAt > LONG_AGO).toBe(true);
});
