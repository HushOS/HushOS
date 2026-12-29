import { randomBytes } from 'node:crypto';
import { driveRepository } from '@hushos/db';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';

const setting = vi.hoisted(() => ({ on: false }));
vi.mock('@hushos/env/versions', () => ({
    versionsEnv: {
        get DRIVE_KEEP_VERSIONS_ENABLED() {
            return setting.on;
        },
    },
}));
vi.mock('./storage', () => ({
    objectKey: (workspaceId: string, objectId: string) => `ws/${workspaceId}/${objectId}`,
    primaryStore: () => ({
        createMultipart: async (key: string) => `multipart-${key}`,
        abortMultipart: async () => {},
        presignPart: async (key: string) => `https://store.test/${key}`,
    }),
}));

import { versionStatement } from '../../db/src/signatures';
import { closeDatabase, resetDatabase, signerFor } from '../../db/test/helpers';
import { file, folder, member, minted, root, uploadInput, type Account } from '../test/fixtures';
import * as server from './server';

/*
 * An app that doesn't say which of the file's keys a new version is under (docs/version-history-design.md 4) is
 * served for as long as a file has one earlier version. Once it keeps more, each way to make a version asks for it,
 * and the person is told to update.
 */
const SIZE = 1n << 20n;
const b64 = (bytes: Buffer) => bytes.toString('base64url');

let owner: Account;
let into: Awaited<ReturnType<typeof folder>>;
let target: Awaited<ReturnType<typeof file>>;
beforeEach(async () => {
    setting.on = false;
    await resetDatabase();
    owner = await member({ quotaBytes: 1n << 30n });
    into = await folder(owner, await root(owner));
    target = await file(owner, into);
});
afterAll(closeDatabase);

type Named = { keyId?: string };
/* The file's versions as they are now: the present one, and the one before it. */
async function versions() {
    const { versions: all, currentVersionId } = (await driveRepository.listVersions(
        owner.workspaceId,
        target.id,
    ))!;
    const present = all.find((version) => version.id === currentVersionId)!;
    return { present, before: all.find((version) => version !== present) };
}
/* A new version of `nodeId` with these bytes: its ids and its record, signed. */
function version(nodeId: string, objectId: string) {
    const { id: versionId, seed: versionIdSeed } = minted('version', owner.workspaceId);
    const contentKeyEnvelope = randomBytes(84);
    const { workspaceId } = owner;
    const statement = { workspaceId, nodeId, versionId, objectId, contentSuite: 3 };
    return {
        versionId,
        versionIdSeed,
        contentKeyEnvelope: b64(contentKeyEnvelope),
        versionSignature: b64(
            signerFor(owner.userId).sign(versionStatement({ ...statement, contentKeyEnvelope })),
        ),
    };
}
async function save(named: Named) {
    const object = minted('object', owner.workspaceId);
    const { upload } = await server.beginUpload(owner.userId, owner.workspaceId, {
        node: {
            existing: true,
            id: target.id,
            keyEpoch: target.keyEpoch,
            expectedVersionId: (await versions()).present.id,
            expectedParentId: into.id,
        },
        ...version(target.id, object.id),
        objectId: object.id,
        objectIdSeed: object.seed,
        contentNonce: b64(randomBytes(16)),
        contentSuite: 3,
        chunkCount: 1,
        ciphertextSize: SIZE.toString(),
        ...named,
    });
    await driveRepository.startCompleting(owner.workspaceId, upload.id);
    const done = await driveRepository.finishCompleting(owner.workspaceId, upload.id, SIZE);
    expect(done.status).toBe('published');
}
async function copy(named: Named) {
    const { node } = await uploadInput(owner, owner, into);
    const { present } = await versions();
    await server.copyNode(owner.userId, owner.workspaceId, target.id, {
        sourceVersionId: present.id,
        node,
        ...version(node.id, present.objectId!),
        ...named,
    });
}
async function restore(named: Named) {
    const { present, before } = await versions();
    const { results } = await server.restoreVersions(owner.userId, owner.workspaceId, [
        {
            nodeId: target.id,
            keyEnvelope: b64(target.keyEnvelope!),
            fromVersionId: before!.id,
            expectedVersionId: present.id,
            ...version(target.id, before!.objectId!),
            ...named,
        },
    ]);
    expect(results).toMatchObject([{ status: 'restored' }]);
}

test.each([
    ['a save', save],
    ['a copy', copy],
    ['a restore', restore],
])('%s without its key’s name is refused only while more are kept', async (_, make) => {
    const named = { keyId: b64(randomBytes(16)) };
    await save(named);
    await make({});
    await make(named);
    setting.on = true;
    await expect(make({})).rejects.toMatchObject({
        status: 426,
        message: 'Update HushOS to save this.',
    });
    await make(named);
});
