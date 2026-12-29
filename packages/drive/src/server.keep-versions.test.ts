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
import {
    epoch,
    file,
    folder,
    keyEnvelope,
    member,
    minted,
    root,
    type Account,
} from '../test/fixtures';
import * as server from './server';

/*
 * An app that doesn't say which of the file's keys a new version is under (docs/version-history-design.md 4) is
 * served for as long as a file has one earlier version. Once it keeps more, each way to make a version asks for it,
 * and the person is told to update.
 */
const SIZE = 1_048_592n;
const paddedMetadata = () => randomBytes(24 + 256 + 16);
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
const nodeId = () => target.id;
/* The record of a version of `node` with these bytes, signed. */
function record(node: string, versionId: string, objectId: string, contentSuite: number) {
    const contentKeyEnvelope = randomBytes(contentSuite === 1 ? 72 : 84);
    const statement = versionStatement({
        workspaceId: owner.workspaceId,
        nodeId: node,
        versionId,
        objectId,
        contentSuite,
        contentKeyEnvelope,
    });
    return {
        contentKeyEnvelope: b64(contentKeyEnvelope),
        versionSignature: b64(signerFor(owner.userId).sign(statement)),
    };
}
async function begin(named: Named) {
    const version = minted('version', owner.workspaceId);
    const object = minted('object', owner.workspaceId);
    const listed = await driveRepository.listVersions(owner.workspaceId, nodeId());
    return server.beginUpload(owner.userId, owner.workspaceId, {
        node: {
            existing: true,
            id: nodeId(),
            keyEpoch: target.keyEpoch,
            expectedVersionId: listed!.currentVersionId,
            expectedParentId: into.id,
        },
        versionId: version.id,
        versionIdSeed: version.seed,
        objectId: object.id,
        objectIdSeed: object.seed,
        ...record(nodeId(), version.id, object.id, 3),
        contentNonce: b64(randomBytes(16)),
        contentSuite: 3,
        chunkCount: 1,
        ciphertextSize: SIZE.toString(),
        ...named,
    });
}
async function copy(named: Named) {
    const node = minted('node', owner.workspaceId);
    const version = minted('version', owner.workspaceId);
    const { objectId, id } = target.currentVersion!;
    return server.copyNode(owner.userId, owner.workspaceId, nodeId(), {
        sourceVersionId: id,
        node: {
            id: node.id,
            idSeed: node.seed,
            parentId: into.id,
            keyEpoch: await epoch(owner.workspaceId),
            parentKeyEpoch: into.keyEpoch,
            keyEnvelope: b64(keyEnvelope()),
            metadataEnvelope: b64(paddedMetadata()),
            metadataSignature: b64(randomBytes(64)),
        } as Parameters<typeof server.copyNode>[3]['node'],
        versionId: version.id,
        versionIdSeed: version.seed,
        ...record(node.id, version.id, objectId!, 3),
        ...named,
    });
}
async function restore(named: Named) {
    const version = minted('version', owner.workspaceId);
    return server.restoreVersions(owner.userId, owner.workspaceId, [
        {
            nodeId: nodeId(),
            keyEnvelope: b64(randomBytes(72)),
            fromVersionId: target.currentVersion!.id,
            expectedVersionId: target.currentVersion!.id,
            versionId: version.id,
            versionIdSeed: version.seed,
            ...record(nodeId(), version.id, target.currentVersion!.objectId!, 3),
            ...named,
        } as Parameters<typeof server.restoreVersions>[2][number],
    ]);
}
const code = (made: Promise<unknown>) =>
    made.then(
        () => 200,
        (error: unknown) =>
            error instanceof server.DriveError && error.status !== 400
                ? error.status
                : String(error),
    );

const ways: [string, (named: Named) => Promise<unknown>][] = [
    ['a save', begin],
    ['a copy', copy],
    ['a restore', restore],
];
test.each(ways)(
    '%s without its key’s name is refused only while more are kept',
    async (_, make) => {
        const keyId = b64(randomBytes(32));
        const before = [await code(make({})), await code(make({ keyId }))];
        expect(before).not.toContain(426);
        setting.on = true;
        expect(await code(make({}))).toBe(426);
        expect(await code(make({ keyId }))).toBe(before[1]);
    },
);
