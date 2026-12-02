import { randomBytes } from 'node:crypto';
import { driveRepository } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { versionStatement } from '../../db/src/signatures';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    resetDatabase,
    signerFor,
} from '../../db/test/helpers';
import { file, folder, member, minted, root, share, type Account } from '../test/fixtures';
import * as server from './server';

/*
 * Editing sessions through the routes' domain (docs/editing-design.md section 6):
 * who may amend is decided before the repository (the caller must still be able
 * to write the file, every id must be made for the workspace, an amend needs its
 * session), and a refusal names the version current now, as `{ currentVersionId }`.
 */

const stored = new Map<string, number>();
vi.mock('./storage', () => ({
    objectKey: (workspaceId: string, objectId: string) => `ws/${workspaceId}/${objectId}`,
    primaryStore: () => ({
        createMultipart: async (key: string) => `multipart-${key}`,
        abortMultipart: async () => {},
        presignPart: async (key: string, _id: string, part: number) =>
            `https://store.test/${key}?part=${part}`,
        // The store holds exactly what was declared at begin.
        completeMultipart: async (key: string) => ({ size: stored.get(key) ?? 0 }),
    }),
}));

const MiB = 1024n * 1024n;
const b64 = (bytes: Buffer) => bytes.toString('base64url');

let owner: Account;
let guest: Account;
let project: Awaited<ReturnType<typeof folder>>;
let shareId: string;
let target: Awaited<ReturnType<typeof file>>;

beforeEach(async () => {
    await resetDatabase();
    stored.clear();
    owner = await member({ quotaBytes: 100n * MiB });
    guest = await createTestAccount();
    await createTestIdentity(guest.userId);
    const top = await root(owner);
    project = await folder(owner, top);
    shareId = await share(owner, project, guest, 'editor');
    target = await file(owner, project);
});
afterAll(closeDatabase);

type Session = { editSessionId?: string | null; amends?: string | null };

/* A new version of `target` as `writer` signs it, from `expected`, in a session or not. */
async function beginAs(
    writer: Account,
    expected: string | null,
    session: Session,
    options: { badSeed?: boolean } = {},
) {
    const version = minted('version', owner.workspaceId);
    const object = minted('object', owner.workspaceId);
    const content = randomBytes(84);
    const size = MiB + 16n;
    stored.set(`ws/${owner.workspaceId}/${object.id}`, Number(size));
    const begun = await server.beginUpload(writer.userId, owner.workspaceId, {
        node: {
            existing: true,
            id: target.id,
            keyEpoch: target.keyEpoch,
            expectedVersionId: expected,
            expectedParentId: project.id,
            ...session,
        },
        versionId: version.id,
        versionIdSeed: options.badSeed ? randomBytes(16).toString('base64url') : version.seed,
        objectId: object.id,
        objectIdSeed: object.seed,
        contentKeyEnvelope: b64(content),
        versionSignature: b64(
            signerFor(writer.userId).sign(
                versionStatement({
                    workspaceId: owner.workspaceId,
                    nodeId: target.id,
                    versionId: version.id,
                    objectId: object.id,
                    contentSuite: 3,
                    contentKeyEnvelope: content,
                }),
            ),
        ),
        contentNonce: b64(randomBytes(16)),
        contentSuite: 3,
        chunkCount: 1,
        ciphertextSize: size.toString(),
    });
    return { uploadId: begun.upload.id, versionId: version.id };
}

async function completeAs(writer: Account, uploadId: string) {
    return server.completeUpload(writer.userId, owner.workspaceId, uploadId, [
        { partNumber: 1, etag: 'etag' },
    ]);
}

async function saveAs(writer: Account, expected: string | null, session: Session) {
    const begun = await beginAs(writer, expected, session);
    const done = await completeAs(writer, begun.uploadId);
    expect(done.status).toBe('completed');
    return begun.versionId;
}

async function refusal(call: () => Promise<unknown>) {
    const error = await call().then(
        () => null,
        (failure: unknown) => failure,
    );
    if (!(error instanceof server.DriveError)) throw new Error(`not refused: ${String(error)}`);
    return { status: error.status, code: error.code, data: error.data };
}

async function readyVersions() {
    const listed = await driveRepository.listVersions(owner.workspaceId, target.id);
    return listed!.versions.map((version) => version.id).sort();
}

describe('a session’s saves through the routes', () => {
    test('an editor through a share amends their own session’s version: one version for the session', async () => {
        const session = crypto.randomUUID();
        const first = await saveAs(guest, target.currentVersion!.id, { editSessionId: session });
        const second = await saveAs(guest, first, { editSessionId: session, amends: first });
        expect(await readyVersions()).toEqual([target.currentVersion!.id, second].sort());
    });

    test('the owner can’t amend the editor’s version, even naming the session: 409 stale with the current version, the amend said refused', async () => {
        const session = crypto.randomUUID();
        const first = await saveAs(guest, target.currentVersion!.id, { editSessionId: session });
        expect(
            await refusal(() => beginAs(owner, first, { editSessionId: session, amends: first })),
        ).toEqual({
            status: 409,
            code: 'stale',
            data: { currentVersionId: first, amendRefused: true },
        });
        expect(await readyVersions()).toEqual([target.currentVersion!.id, first].sort());
    });

    test('a save that started from an older version is told the current one', async () => {
        const theirs = await saveAs(owner, target.currentVersion!.id, {});
        expect(
            await refusal(() =>
                beginAs(guest, target.currentVersion!.id, {
                    editSessionId: crypto.randomUUID(),
                }),
            ),
        ).toEqual({ status: 409, code: 'stale', data: { currentVersionId: theirs } });
    });
});

describe('who may still amend', () => {
    test('an editor made a viewer since can’t amend their own session’s version (403)', async () => {
        const session = crypto.randomUUID();
        const first = await saveAs(guest, target.currentVersion!.id, { editSessionId: session });
        await driveRepository.revokeShare(owner.workspaceId, shareId, owner.userId);
        await share(owner, project, guest, 'viewer');
        expect(
            await refusal(() => beginAs(guest, first, { editSessionId: session, amends: first })),
        ).toMatchObject({ status: 403 });
        expect(await readyVersions()).toEqual([target.currentVersion!.id, first].sort());
    });

    test('an editor whose share was revoked can’t amend at all (404)', async () => {
        const session = crypto.randomUUID();
        const first = await saveAs(guest, target.currentVersion!.id, { editSessionId: session });
        await driveRepository.revokeShare(owner.workspaceId, shareId, owner.userId);
        expect(
            await refusal(() => beginAs(guest, first, { editSessionId: session, amends: first })),
        ).toMatchObject({ status: 404 });
    });

    test('made a viewer between begin and complete: the amend is refused at completion, the version kept', async () => {
        const session = crypto.randomUUID();
        const first = await saveAs(guest, target.currentVersion!.id, { editSessionId: session });
        const begun = await beginAs(guest, first, { editSessionId: session, amends: first });
        await driveRepository.revokeShare(owner.workspaceId, shareId, owner.userId);
        await share(owner, project, guest, 'viewer');
        expect(await refusal(() => completeAs(guest, begun.uploadId))).toMatchObject({
            status: 403,
        });
        expect(await readyVersions()).toEqual([target.currentVersion!.id, first].sort());
    });

    test('an amend without its session is invalid, and so is an id not made for the workspace', async () => {
        const session = crypto.randomUUID();
        const first = await saveAs(guest, target.currentVersion!.id, { editSessionId: session });
        expect(await refusal(() => beginAs(guest, first, { amends: first }))).toMatchObject({
            status: 400,
            code: 'invalid',
        });
        expect(
            await refusal(() =>
                beginAs(guest, first, { editSessionId: session, amends: first }, { badSeed: true }),
            ),
        ).toMatchObject({ status: 400, code: 'invalid' });
        expect(await readyVersions()).toEqual([target.currentVersion!.id, first].sort());
    });
});
