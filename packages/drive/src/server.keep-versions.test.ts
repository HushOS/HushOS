import { randomBytes } from 'node:crypto';
import { addLinksRepository, db, driveRepository, sentFilesRepository } from '@hushos/db';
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

import { metadataStatement, versionStatement, type StatementForm } from '../../db/src/signatures';
import {
    addLinkInput,
    closeDatabase,
    resetDatabase,
    sentFileInput,
    signerFor,
} from '../../db/test/helpers';
import { file, folder, member, minted, root, uploadInput, type Account } from '../test/fixtures';
import { DriveApiError, passing } from './api';
import * as server from './server';
import { takeIn } from './take-in';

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
function version(nodeId: string, objectId: string, form?: StatementForm) {
    const { id: versionId, seed: versionIdSeed } = minted('version', owner.workspaceId);
    const contentKeyEnvelope = randomBytes(84);
    const { workspaceId } = owner;
    const statement = { workspaceId, nodeId, versionId, objectId, contentSuite: 3 };
    return {
        versionId,
        versionIdSeed,
        contentKeyEnvelope: b64(contentKeyEnvelope),
        versionSignature: b64(
            signerFor(owner.userId).sign(
                versionStatement({ ...statement, contentKeyEnvelope }, form),
            ),
        ),
    };
}
async function begins(named: Named) {
    const object = minted('object', owner.workspaceId);
    return server.beginUpload(owner.userId, owner.workspaceId, {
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
}
async function save(named: Named) {
    const { upload } = await begins(named);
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
    const [result] = results;
    if (result?.status !== 'restored') throw new Error(result?.reason);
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

test('in a drive that holds twice its space each way to ask is told to come back, and one that has none is told that', async () => {
    setting.on = true;
    const named = { keyId: b64(randomBytes(16)) };
    for (let i = 0; i < 3; i++) await save(named);
    const space = (bytes: bigint) =>
        db.execute(`update workspace_storage set base_quota_bytes = ${bytes}`);
    // The file, and the three it was before.
    await space(2n * SIZE);
    const later = {
        status: 503,
        code: 'unavailable',
        message: 'Making room. Try again in a few minutes.',
        data: { retryInSeconds: 60 },
    };
    await expect(begins(named)).rejects.toMatchObject(later);
    await expect(copy(named)).rejects.toMatchObject(later);
    const refused = await begins(named).catch((error: unknown) =>
        server.uploadRefused('it', error),
    );
    expect(refused).toEqual({
        id: 'it',
        status: 'refused',
        code: 'unavailable',
        message: 'Making room. Try again in a few minutes.',
        data: { retryInSeconds: 60 },
    });
    // What an app does with it: it asks again, and not before it was told to.
    const heard = new DriveApiError(later.message, 'unavailable', later.status, later.data);
    expect(passing(heard)).toEqual({ unanswered: false, waitMs: 60_000 });
    await space(SIZE);
    await expect(begins(named)).rejects.toMatchObject({ status: 402, code: 'over-quota' });
});

test('a restore that the drive’s files have no room for says so', async () => {
    setting.on = true;
    const named = { keyId: b64(randomBytes(16)) };
    await save(named);
    const { before } = await versions();
    await db.execute(
        `update drive_objects set ciphertext_size = ${3n * SIZE} where id = '${before!.objectId}'`,
    );
    await db.execute(
        `update workspace_storage set base_quota_bytes = ${2n * SIZE}, used_bytes = ${4n * SIZE}`,
    );
    await expect(restore(named)).rejects.toThrow('over-quota');
    await expect(
        server.restoreVersion(owner.userId, owner.workspaceId, before!.id),
    ).rejects.toMatchObject({ status: 402, code: 'over-quota' });
});

test('a file from a link is taken in without its key’s name, also while more are kept', async () => {
    const { workspaceId, userId } = owner;
    const link = addLinkInput({ workspaceId, nodeId: into.id, makerUserId: userId });
    expect((await addLinksRepository.createAddLink(link)).status).toBe('ok');
    const sent = sentFileInput(link);
    await sentFilesRepository.beginSentFile(sent);
    const started = await sentFilesRepository.startReceiving(
        sent.visit,
        sent.id,
        sent.object.id,
        sent.box,
    );
    if (started.status !== 'ok') throw new Error(started.status);
    await sentFilesRepository.finishReceiving(started.row, started.row.ciphertextSize);

    setting.on = true;
    const { node } = await uploadInput(owner, owner, into);
    // A stranger wrote it, and the signature of whoever takes it in says so.
    const metadataEnvelope = Buffer.from(node.metadataEnvelope, 'base64url');
    const name = { workspaceId, nodeId: node.id, kind: 'file', metadataVersion: 1 } as const;
    const signed = signerFor(userId).sign(
        metadataStatement({ ...name, metadataEnvelope }, 'saved'),
    );
    const { results } = await takeIn(userId, workspaceId, [
        {
            id: sent.id,
            linkId: link.id,
            audience: b64(driveRepository.audienceDigest([])),
            node: { ...node, metadataSignature: b64(signed) },
            ...version(node.id, sent.object.id, 'saved'),
        },
    ]);
    expect(results).toMatchObject([{ id: sent.id, status: 'taken', node: { id: node.id } }]);
});
