import { describe, expect, test, vi } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { historyKeyId, sealHistoryEntry, signHistoryList } from './drive/history';
import { digestOf, lineOf } from './drive/ring';
import {
    createCryptoSession,
    PART_HEARTBEAT_MS,
    PART_SILENCE_MS,
    type CryptoResults,
} from './session';
import { createWorkspaceGrant, openWorkspaceKey } from './drive/workspace';
import { BACKUP_DOCUMENT } from './drive/backup-record';
import { createIdentity, openIdentitySigningKey } from './account/identity';
import {
    CHUNK_SIZE,
    CHUNK_TAG_BYTES,
    ciphertextSize,
    CONTENT_SUITE,
    decryptChunk,
    decryptThumbnail,
    generateKey,
    openDocument,
    openMetadata,
    openNodeKey,
    openVersion,
    paddedLength,
    sealDocument,
    sealMetadata,
    sealVersion,
    thumbnailRange,
    wrapNodeKey,
} from './drive/drive';
import { decode, encode } from './primitives/keys';
import { ITEM_CHANGED } from './protocol';
import sodium from 'libsodium-wrappers';
import {
    metadataResealedStatement,
    metadataSavedStatement,
    metadataStatement,
    signStatement,
    verifyStatement,
    versionSavedStatement,
    versionStatement,
} from './primitives/signatures';
import { generateLinkSalt, generateLinkSecret, sealLinkKey } from './drive/links';

/*
 * The worker side of Drive: keys are opened parent-first and stay in the session,
 * a batch may chain on its own earlier nodes, wrong epochs are refused, and a
 * lock forgets everything. The session is unlocked the way a remembered device
 * does it, so no OPAQUE round trip is needed.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const ids = ['a', 'b', 'c', 'd', 'f', 'e'].map(
    (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`,
);
const [A, B, C, D, E, F] = ids as [string, string, string, string, string, string];

async function unlockedSession() {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: USER,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    const grant = await createWorkspaceGrant(root, USER, WS, 1);
    const session = createCryptoSession();
    let id = 0;
    const call = <K extends Parameters<typeof session.handle>[0]['operation']>(
        operation: K,
        input: Extract<Parameters<typeof session.handle>[0], { operation: K }>['input'],
    ) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<Extract<Awaited<ReturnType<typeof session.handle>>, object>>;
    await call('restore', { deviceKey, bundle });
    // Every write is signed, so the identity is open as it is in the app.
    const identity = await createIdentity(root, USER);
    await call('identityOpen', { userId: USER, identity });
    return { session, call, grant, root, identity };
}

const meta = (name: string) => ({ name, mime: null, size: null, modified: null });

describe('drive session operations', () => {
    test('creates a chain in one batch and reopens it parent-first', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('one'),
                },
                {
                    id: C,
                    kind: 'folder',
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 3,
                    metadata: meta('two'),
                },
            ],
        })) as { nodes: { id: string; keyEnvelope: string; metadataEnvelope: string }[] };
        expect(created.nodes.map((n) => n.id)).toEqual([A, B, C]);

        // Reopening from the envelopes reports the names; B's key is still cached.
        const opened = (await call('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    keyEnvelope: created.nodes[0]!.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: created.nodes[0]!.metadataEnvelope,
                },
                {
                    id: C,
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 3,
                    keyEnvelope: created.nodes[2]!.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: created.nodes[2]!.metadataEnvelope,
                },
            ],
        })) as { nodes: { id: string; metadata?: { name: string }; error?: string }[] };
        expect(opened.nodes[0]!.metadata?.name).toBe('Drive');
        expect(opened.nodes[1]!.metadata?.name).toBe('two');
    });

    test('a child cannot be opened before its parent, nor under a stale parent epoch', async () => {
        const { call, grant, root } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('one'),
                },
            ],
        })) as { nodes: { id: string; keyEnvelope: string; metadataEnvelope: string }[] };
        // A second device of the same account: same root, its own session and no cache.
        const second = createCryptoSession();
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(root, deviceKey, {
            userId: USER,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: 'device-2',
        });
        let id = 0;
        const call2 = (operation: string, input: unknown) =>
            second.handle({ id: ++id, operation, input } as Parameters<typeof second.handle>[0]);
        await call2('restore', { deviceKey, bundle });
        await call2('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const envelopes = (
            id: string,
            index: number,
            parentId: string,
            parentKeyEpoch: number,
            keyEpoch: number,
        ) => ({
            id,
            parentId,
            parentKeyEpoch,
            keyEpoch,
            keyEnvelope: created.nodes[index]!.keyEnvelope,
            metadataVersion: 1,
            metadataEnvelope: created.nodes[index]!.metadataEnvelope,
        });
        const childFirst = (await call2('driveOpenNodes', {
            workspaceId: WS,
            nodes: [envelopes(B, 1, A, 1, 2)],
        })) as { nodes: { error?: string }[] };
        expect(childFirst.nodes[0]!.error).toMatch(/containing folder/);
        // The same envelope presented under a different parent epoch does not open.
        const stale = (await call2('driveOpenNodes', {
            workspaceId: WS,
            nodes: [envelopes(A, 0, WS, 1, 1), envelopes(B, 1, A, 2, 2)],
        })) as { nodes: { metadata?: { name: string }; error?: string }[] };
        expect(stale.nodes[0]!.metadata?.name).toBe('Drive');
        expect(stale.nodes[1]!.error).toMatch(/older folder key/);
        const ok = (await call2('driveOpenNodes', {
            workspaceId: WS,
            nodes: [envelopes(B, 1, A, 1, 2)],
        })) as { nodes: { metadata?: { name: string }; error?: string }[] };
        expect(ok.nodes.map((n) => n.metadata?.name)).toEqual(['one']);
    });

    test('rename seals under the node key; a move rewraps it under the new parent', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('one'),
                },
                {
                    id: C,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 3,
                    metadata: meta('two'),
                },
                {
                    id: D,
                    kind: 'folder',
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 4,
                    metadata: meta('leaf'),
                },
            ],
        })) as { nodes: { id: string; keyEnvelope: string; metadataEnvelope: string }[] };
        const renamed = (await call('driveSealMetadata', {
            workspaceId: WS,
            nodeId: D,
            kind: 'folder',
            keyEpoch: 4,
            metadataVersion: 2,
            metadata: meta('renamed'),
        })) as { metadataEnvelope: string };
        // Reading it back through the opened node reports the new name at version 2.
        const reopened = (await call('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: D,
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 4,
                    keyEnvelope: created.nodes[3]!.keyEnvelope,
                    metadataVersion: 2,
                    metadataEnvelope: renamed.metadataEnvelope,
                },
            ],
        })) as { nodes: { metadata?: { name: string } }[] };
        expect(reopened.nodes[0]!.metadata?.name).toBe('renamed');

        // Move D from B to C: the rewrapped envelope opens under C's key at its epoch.
        const moved = (await call('driveRewrapNode', {
            workspaceId: WS,
            nodeId: D,
            parentId: C,
            parentKeyEpoch: 3,
            keyEpoch: 4,
        })) as { keyEnvelope: string };
        expect(moved.keyEnvelope).not.toBe(created.nodes[3]!.keyEnvelope);
        const afterMove = (await call('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: D,
                    parentId: C,
                    parentKeyEpoch: 3,
                    keyEpoch: 4,
                    keyEnvelope: moved.keyEnvelope,
                    metadataVersion: 2,
                    metadataEnvelope: renamed.metadataEnvelope,
                },
            ],
        })) as { nodes: { metadata?: { name: string }; error?: string }[] };
        expect(afterMove.nodes[0]!.metadata?.name).toBe('renamed');
        // A rewrap for an epoch the node does not have is refused.
        await expect(
            call('driveRewrapNode', {
                workspaceId: WS,
                nodeId: D,
                parentId: C,
                parentKeyEpoch: 3,
                keyEpoch: 5,
            }),
        ).rejects.toThrow(/changed/);
    });

    test('a copy rewraps the same content key under a fresh node key in the destination', async () => {
        const { call, grant, root, identity } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('dest'),
                },
                {
                    id: C,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 3,
                    metadata: meta('file'),
                },
            ],
        })) as {
            nodes: { keyEnvelope: string; metadataEnvelope: string; metadataSignature: string }[];
        };
        const objectId = D;
        const sourceVersion = 'dddddddd-dddd-4ddd-8ddd-000000000001';
        const copyVersion = 'dddddddd-dddd-4ddd-8ddd-000000000002';
        const copyId = 'dddddddd-dddd-4ddd-8ddd-000000000003';
        const prepared = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: C,
            keyEpoch: 3,
            versionId: sourceVersion,
            objectId,
            plaintextSize: 100,
        })) as CryptoResults['driveUploadPrepare'];

        // The source as served: its own records, signed by this account, so they verify.
        const source = {
            nodeId: C,
            id: sourceVersion,
            objectId,
            contentKeyEnvelope: prepared.contentKeyEnvelope,
            contentSuite: CONTENT_SUITE,
            plaintextSize: null,
            metadataVersion: 1,
            metadataEnvelope: created.nodes[2]!.metadataEnvelope,
            metadataSigner: USER,
            metadataSignature: created.nodes[2]!.metadataSignature,
            signer: USER,
            signature: prepared.versionSignature,
        };
        const copied = (await call('driveCopyFile', {
            workspaceId: WS,
            signers: {},
            source,
            node: {
                id: copyId,
                parentId: B,
                parentKeyEpoch: 2,
                keyEpoch: 4,
                metadata: meta('file (copy)'),
            },
            versionId: copyVersion,
        })) as CryptoResults['driveCopyFile'];

        // Checked with the raw primitives, so the session cannot agree with itself by accident.
        const { openWorkspaceKey } = await import('./drive/workspace');
        const workspaceKey = await openWorkspaceKey(root, USER, grant);
        const aKey = await openNodeKey(decode(created.nodes[0]!.keyEnvelope, 72), workspaceKey, {
            workspaceId: WS,
            nodeId: A,
            parentId: WS,
            parentKeyEpoch: 1,
            keyEpoch: 1,
        });
        const bKey = await openNodeKey(decode(created.nodes[1]!.keyEnvelope, 72), aKey, {
            workspaceId: WS,
            nodeId: B,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch: 2,
        });
        const cKey = await openNodeKey(decode(created.nodes[2]!.keyEnvelope, 72), aKey, {
            workspaceId: WS,
            nodeId: C,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch: 3,
        });
        const copyKey = await openNodeKey(decode(copied.keyEnvelope, 72), bKey, {
            workspaceId: WS,
            nodeId: copyId,
            parentId: B,
            parentKeyEpoch: 2,
            keyEpoch: 4,
        });
        expect(
            (
                await openMetadata(decode(copied.metadataEnvelope), copyKey, {
                    workspaceId: WS,
                    nodeId: copyId,
                    metadataVersion: 1,
                })
            ).name,
        ).toBe('file (copy)');
        const original = await openVersion(decode(prepared.contentKeyEnvelope, 84), cKey, {
            workspaceId: WS,
            nodeId: C,
            versionId: sourceVersion,
            objectId,
            suite: CONTENT_SUITE,
        });
        const rewrapped = await openVersion(decode(copied.contentKeyEnvelope, 84), copyKey, {
            workspaceId: WS,
            nodeId: copyId,
            versionId: copyVersion,
            objectId,
            suite: CONTENT_SUITE,
        });
        expect(Buffer.from(rewrapped.contentKey).equals(Buffer.from(original.contentKey))).toBe(
            true,
        );
        // Each names the key of the file its record is in: a later key change goes by the name.
        expect([prepared.keyId, copied.keyId]).toEqual([
            encode(await historyKeyId(cKey)),
            encode(await historyKeyId(copyKey)),
        ]);
        // The copy is signed as a new file and a new version of the shared object, by its copier.
        const signer = decode(identity.signingPublicKey, 32);
        expect(
            await verifyStatement(
                await metadataStatement(
                    { workspaceId: WS, nodeId: copyId, kind: 'file', metadataVersion: 1 },
                    decode(copied.metadataEnvelope),
                ),
                decode(copied.metadataSignature, 64),
                signer,
            ),
        ).toBe(true);
        expect(
            await verifyStatement(
                await versionStatement(
                    {
                        workspaceId: WS,
                        nodeId: copyId,
                        versionId: copyVersion,
                        objectId,
                        contentSuite: CONTENT_SUITE,
                    },
                    decode(copied.contentKeyEnvelope),
                ),
                decode(copied.versionSignature, 64),
                signer,
            ),
        ).toBe(true);
        // The sizes travel with the key: the copy opens the shared object exactly as the source does.
        expect(rewrapped.plaintextSize).toBe(100);
        expect(rewrapped.thumbnailBytes).toBe(0);
        // The new envelope is bound to the copy, not the source: the source's context refuses it.
        await expect(
            openVersion(decode(copied.contentKeyEnvelope, 84), copyKey, {
                workspaceId: WS,
                nodeId: C,
                versionId: sourceVersion,
                objectId,
                suite: CONTENT_SUITE,
            }),
        ).rejects.toThrow();
        // The copy's key is cached: a rename of the copy needs no reopen.
        await expect(
            call('driveSealMetadata', {
                workspaceId: WS,
                nodeId: copyId,
                kind: 'folder',
                keyEpoch: 4,
                metadataVersion: 2,
                metadata: meta('renamed'),
            }),
        ).resolves.toBeDefined();
        // A source whose folder is not open cannot be copied.
        await expect(
            call('driveCopyFile', {
                workspaceId: WS,
                signers: {},
                source: { ...source, nodeId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' },
                node: {
                    id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 5,
                    metadata: meta('x'),
                },
                versionId: copyVersion,
            }),
        ).rejects.toThrow(/containing folder/);
    });

    test('a version is sealed only under the key epoch it is for, not one a late listing put back', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const file = { id: B, parentId: A, parentKeyEpoch: 1 };
        const made = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                { ...file, kind: 'file', keyEpoch: 2, metadata: meta('plan.txt') },
            ],
        })) as { nodes: { keyEnvelope: string; metadataEnvelope: string }[] };
        const { nodeKey: folderKey } = (await call('driveExportKeys', {
            workspaceId: WS,
            nodeId: A,
            version: null,
        })) as { nodeKey: string };
        // The file re-keyed elsewhere to epoch 5, as its folder lists it now, and as it listed it before.
        const key = generateKey();
        const now = {
            ...file,
            keyEpoch: 5,
            keyEnvelope: encode(
                await wrapNodeKey(key, decode(folderKey, 32), {
                    workspaceId: WS,
                    nodeId: B,
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 5,
                }),
            ),
            metadataVersion: 1,
            metadataEnvelope: encode(
                await sealMetadata(meta('plan.txt'), key, {
                    workspaceId: WS,
                    nodeId: B,
                    metadataVersion: 1,
                }),
            ),
        };
        const before = { ...file, keyEpoch: 2, metadataVersion: 1, ...made.nodes[1]! };
        const list = async (node: typeof now) => {
            const { nodes } = (await call('driveOpenNodes', {
                workspaceId: WS,
                nodes: [node],
            })) as {
                nodes: { error?: string }[];
            };
            expect(nodes[0]!.error).toBeUndefined();
        };
        await list(now);
        // An older listing that lands last puts the file's old key back.
        await list(before);
        const upload = { workspaceId: WS, nodeId: B, versionId: C, objectId: D, keyEpoch: 5 };
        const prepare = () => call('driveUploadPrepare', { ...upload, plaintextSize: 9 });
        await expect(prepare()).rejects.toThrow(ITEM_CHANGED);
        await list(now);
        const opens = async (sealed: unknown) =>
            openVersion(
                decode((sealed as { contentKeyEnvelope: string }).contentKeyEnvelope),
                key,
                {
                    workspaceId: WS,
                    nodeId: B,
                    versionId: C,
                    objectId: D,
                    suite: CONTENT_SUITE,
                },
            );
        // Looked up again, it opens under the key everyone else holds.
        expect((await opens(await prepare())).plaintextSize).toBe(9);
        // The same for a rename or a colour: never sealed under a key nobody else reads the file with.
        const rename = () =>
            call('driveSealMetadata', {
                workspaceId: WS,
                nodeId: B,
                kind: 'file',
                keyEpoch: 5,
                metadataVersion: 2,
                metadata: meta('renamed.txt'),
            });
        await list(before);
        await expect(rename()).rejects.toThrow(ITEM_CHANGED);
        await list(now);
        const renamed = (await rename()) as { metadataEnvelope: string };
        const opened = await openMetadata(decode(renamed.metadataEnvelope), key, {
            workspaceId: WS,
            nodeId: B,
            metadataVersion: 2,
        });
        expect(opened.name).toBe('renamed.txt');
        // The same for an upload's content key wrapped again for the file as it is.
        await list(before);
        await expect(call('driveUploadRewrap', upload)).rejects.toThrow(ITEM_CHANGED);
        await list(now);
        expect((await opens(await call('driveUploadRewrap', upload))).plaintextSize).toBe(9);
    });

    test('a lock forgets every drive key', async () => {
        const { session, call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
            ],
        });
        session.reset();
        await expect(
            call('driveSealMetadata', {
                workspaceId: WS,
                nodeId: A,
                kind: 'folder',
                keyEpoch: 1,
                metadataVersion: 2,
                metadata: meta('x'),
            }),
        ).rejects.toThrow();
    });

    test('envelopes from the session open with the raw primitives', async () => {
        // Guards against the session and the primitives drifting apart in their contexts.
        const { call, grant, root } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 7,
                    metadata: meta('Drive'),
                },
            ],
        })) as { nodes: { keyEnvelope: string; metadataEnvelope: string }[] };
        const { openWorkspaceKey } = await import('./drive/workspace');
        const workspaceKey = await openWorkspaceKey(root, USER, grant);
        const nodeKey = await openNodeKey(decode(created.nodes[0]!.keyEnvelope, 72), workspaceKey, {
            workspaceId: WS,
            nodeId: A,
            parentId: WS,
            parentKeyEpoch: 1,
            keyEpoch: 7,
        });
        const metadata = await openMetadata(decode(created.nodes[0]!.metadataEnvelope), nodeKey, {
            workspaceId: WS,
            nodeId: A,
            metadataVersion: 1,
        });
        expect(metadata.name).toBe('Drive');
    });
});

describe('the thumbnail trailer', () => {
    test('is sealed at prepare, rides with the last chunk, and resumes only with the same bytes', async () => {
        const { call, grant, root } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('photo.jpg'),
                },
            ],
        })) as { nodes: { id: string; keyEnvelope: string; metadataEnvelope: string }[] };
        const webp = crypto.getRandomValues(new Uint8Array(1234));
        const size = CHUNK_SIZE + 3; // two chunks; the trailer rides behind the 3-byte one
        const version = { id: C, objectId: D, contentSuite: CONTENT_SUITE, plaintextSize: null };
        const prepared = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: size,
            thumbnail: webp,
        })) as {
            contentNonce: string;
            contentKeyEnvelope: string;
            chunkCount: number;
            ciphertextSize: number;
            thumbnail: Uint8Array | null;
        };
        expect(prepared.chunkCount).toBe(2);
        expect(prepared.thumbnail).toHaveLength(1234 + 16);
        expect(prepared.ciphertextSize).toBe(ciphertextSize(CONTENT_SUITE, size, 1234));
        // What the store learns is a Padmé bucket of the file and its trailer together.
        const seen = prepared.ciphertextSize - CHUNK_TAG_BYTES * prepared.chunkCount;
        expect(seen).toBe(paddedLength(size + 1234 + 16));
        expect(decode(prepared.contentKeyEnvelope)).toHaveLength(84);

        // The raw primitives agree on what was sealed: the sizes, and a trailer the content key opens.
        const { openWorkspaceKey } = await import('./drive/workspace');
        const workspaceKey = await openWorkspaceKey(root, USER, grant);
        const aKey = await openNodeKey(decode(created.nodes[0]!.keyEnvelope, 72), workspaceKey, {
            workspaceId: WS,
            nodeId: A,
            parentId: WS,
            parentKeyEpoch: 1,
            keyEpoch: 1,
        });
        const bKey = await openNodeKey(decode(created.nodes[1]!.keyEnvelope, 72), aKey, {
            workspaceId: WS,
            nodeId: B,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch: 2,
        });
        const opened = await openVersion(decode(prepared.contentKeyEnvelope, 84), bKey, {
            workspaceId: WS,
            nodeId: B,
            versionId: C,
            objectId: D,
            suite: CONTENT_SUITE,
        });
        expect(opened.plaintextSize).toBe(size);
        expect(opened.thumbnailBytes).toBe(1234);
        expect(
            await decryptThumbnail(
                prepared.thumbnail!,
                opened.contentKey,
                decode(prepared.contentNonce, 16),
                {
                    workspaceId: WS,
                    objectId: D,
                    suite: CONTENT_SUITE,
                    plaintextSize: size,
                    thumbnailBytes: 1234,
                },
            ),
        ).toEqual(webp);

        // The first part is a bare chunk; the last is the last chunk, its padding and the trailer.
        const file = new Blob([new Uint8Array(size)]);
        const first = (await call('driveUploadEncrypt', { objectId: D, file, index: 0 })) as {
            bytes: number;
        };
        expect(first.bytes).toBe(CHUNK_SIZE + 16);
        const last = (await call('driveUploadEncrypt', { objectId: D, file, index: 1 })) as {
            bytes: number;
        };
        expect(last.bytes).toBe(prepared.ciphertextSize - (CHUNK_SIZE + 16));
        expect(last.bytes).toBeGreaterThan(3 + 16 + 1234 + 16);

        // A listing opens the sizes beside the name; a download opens them too.
        const envelope = { ...version, contentKeyEnvelope: prepared.contentKeyEnvelope };
        const listed = (await call('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: B,
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    keyEnvelope: created.nodes[1]!.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: created.nodes[1]!.metadataEnvelope,
                    version: envelope,
                },
            ],
        })) as { nodes: { content?: { plaintextSize: number; thumbnailBytes: number } }[] };
        expect(listed.nodes[0]!.content).toEqual({ plaintextSize: size, thumbnailBytes: 1234 });
        const download = await call('driveDownloadOpen', {
            reader: 'preview',
            workspaceId: WS,
            nodeId: B,
            version: envelope,
            contentNonce: prepared.contentNonce,
        });
        expect(download).toEqual({
            chunkCount: 2,
            plaintextSize: size,
            thumbnailBytes: 1234,
            listed: true,
        });
        const versions = (await call('driveOpenVersions', {
            workspaceId: WS,
            nodeId: B,
            versions: [
                envelope,
                // One byte of the tag changed, whatever the last character happens to be.
                {
                    ...envelope,
                    contentKeyEnvelope: prepared.contentKeyEnvelope.replace(/.$/, (c) =>
                        c === 'A' ? 'B' : 'A',
                    ),
                },
            ],
        })) as { versions: { id: string; plaintextSize?: number; error?: string }[] };
        expect(versions.versions[0]).toEqual({ id: C, plaintextSize: size, thumbnailBytes: 1234 });
        expect(versions.versions[1]!.error).toBeDefined();

        // A thumbnail fetch asks the object's URL for the fixed-length tail, not the trailer's own range.
        const range = thumbnailRange(CONTENT_SUITE, size, 1234);
        const fetched = vi.fn(async (_url: string, init?: RequestInit) => {
            expect((init?.headers as Record<string, string> | undefined)?.Range).toBe(
                `bytes=${range.start}-${range.end}`,
            );
            // The object's tail: the end of its last chunk, then the trailer.
            const tail = new Uint8Array(range.end - range.start + 1);
            tail.set(prepared.thumbnail!, tail.length - prepared.thumbnail!.length);
            return new Response(new Blob([tail as BlobPart]), { status: 206 });
        });
        vi.stubGlobal('fetch', fetched);
        try {
            const { plaintext } = (await call('driveThumbnailFetch', {
                workspaceId: WS,
                nodeId: B,
                version: envelope,
                contentNonce: prepared.contentNonce,
                url: 'https://store/object',
            })) as { plaintext: Uint8Array };
            expect(plaintext).toEqual(webp);
            expect(fetched).toHaveBeenCalledTimes(1);

            // Kept by the device as it came, still sealed, and opened from there without asking again.
            const asked = {
                workspaceId: WS,
                nodeId: B,
                version: envelope,
                contentNonce: prepared.contentNonce,
            };
            const { sealed } = (await call('driveThumbnailFetch', {
                ...asked,
                url: 'https://store/object',
                keep: true,
            })) as { sealed: Uint8Array };
            expect(sealed.join()).not.toContain(webp.subarray(0, 32).join());
            expect(await call('driveThumbnailFetch', { ...asked, url: sealed })).toEqual({
                plaintext: webp,
            });
            // Damaged on the disk, or cut short: refused, never shown in part.
            const damaged = sealed.slice();
            damaged[damaged.length - 20]! ^= 1;
            for (const url of [damaged, sealed.slice(0, -1), new Uint8Array()])
                await expect(call('driveThumbnailFetch', { ...asked, url })).rejects.toThrow();
            expect(fetched).toHaveBeenCalledTimes(2);
        } finally {
            vi.unstubAllGlobals();
        }

        // Reopen resumes only from a journal that holds the very trailer that was sealed,
        // agrees on the size, and was written under the current suite.
        await call('driveUploadForget', { objectId: D });
        const reopen = {
            workspaceId: WS,
            nodeId: B,
            versionId: C,
            objectId: D,
            contentSuite: CONTENT_SUITE,
            contentKeyEnvelope: prepared.contentKeyEnvelope,
            contentNonce: prepared.contentNonce,
            plaintextSize: size,
            thumbnail: prepared.thumbnail,
        };
        await expect(call('driveUploadReopen', { ...reopen, thumbnail: null })).rejects.toThrow(
            /cannot be resumed/,
        );
        await expect(
            call('driveUploadReopen', { ...reopen, thumbnail: prepared.thumbnail!.slice(1) }),
        ).rejects.toThrow(/cannot be resumed/);
        await expect(
            call('driveUploadReopen', { ...reopen, plaintextSize: size + 1 }),
        ).rejects.toThrow();
        for (const contentSuite of [1, 2])
            await expect(call('driveUploadReopen', { ...reopen, contentSuite })).rejects.toThrow(
                /older version/,
            );
        expect(await call('driveUploadReopen', reopen)).toEqual({
            chunkCount: 2,
            ciphertextSize: prepared.ciphertextSize,
        });
        const again = (await call('driveUploadEncrypt', { objectId: D, file, index: 1 })) as {
            bytes: number;
        };
        expect(again.bytes).toBe(last.bytes);

        // Without a thumbnail there is no trailer, and the envelope says so.
        const bare = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: 5,
            thumbnail: null,
        })) as { ciphertextSize: number; thumbnail: Uint8Array | null; contentKeyEnvelope: string };
        expect(bare.thumbnail).toBeNull();
        expect(bare.ciphertextSize).toBe(256 + 16);
        await expect(
            call('driveThumbnailFetch', {
                workspaceId: WS,
                nodeId: B,
                version: { ...version, contentKeyEnvelope: bare.contentKeyEnvelope },
                contentNonce: prepared.contentNonce,
                url: 'https://store/object',
            }),
        ).rejects.toThrow(/no thumbnail/);
    });
});

/*
 * What a PUT carries, captured: the worker sends parts with XMLHttpRequest,
 * which the test environment lacks, so a stand-in records the body and answers
 * with an ETag the way the store does.
 */
function captureUploads() {
    const sent = new Map<string, Uint8Array>();
    class FakeRequest {
        upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
        status = 0;
        timeout = 0;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        ontimeout: (() => void) | null = null;
        onabort: (() => void) | null = null;
        private url = '';
        open(_method: string, url: string) {
            this.url = url;
        }
        setRequestHeader() {}
        getResponseHeader(name: string) {
            return name === 'ETag' ? '"etag"' : null;
        }
        abort() {
            this.onabort?.();
        }
        send(body: Uint8Array) {
            sent.set(this.url, body.slice());
            this.status = 200;
            queueMicrotask(() => this.onload?.());
        }
    }
    vi.stubGlobal('XMLHttpRequest', FakeRequest);
    return sent;
}

describe('a lock that begins while uploads wait', () => {
    test('stops them in the worker: every part sending is aborted, one asked for after never sends, a draft seal still runs', async () => {
        const { session, call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('big.bin'),
                },
            ],
        });
        const size = CHUNK_SIZE + 3;
        const file = new Blob([new Uint8Array(size).fill(5)]);
        const prepared = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: size,
            thumbnail: null,
        })) as { chunkCount: number };
        expect(prepared.chunkCount).toBe(2);
        await call('driveUploadEncrypt', { objectId: D, file, index: 0 });
        await call('driveUploadEncrypt', { objectId: D, file, index: 1 });
        // A store that never answers: both parts hang in flight.
        const sends: string[] = [];
        let aborted = 0;
        class Hanging {
            upload = { onprogress: null };
            status = 0;
            timeout = 0;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            ontimeout: (() => void) | null = null;
            onabort: (() => void) | null = null;
            private url = '';
            open(_method: string, url: string) {
                this.url = url;
            }
            setRequestHeader() {}
            getResponseHeader() {
                return null;
            }
            abort() {
                aborted += 1;
                this.onabort?.();
            }
            send() {
                sends.push(this.url);
            }
        }
        vi.stubGlobal('XMLHttpRequest', Hanging);
        try {
            const first = call('driveUploadSend', {
                objectId: D,
                index: 0,
                url: 'https://store/part/0',
            });
            const second = call('driveUploadSend', {
                objectId: D,
                index: 1,
                url: 'https://store/part/1',
            });
            await vi.waitFor(() =>
                expect(sends).toEqual(['https://store/part/0', 'https://store/part/1']),
            );
            // Behind a chunk read whose bytes have not come, a send waits its turn.
            let release = () => {};
            const gate = new Promise<void>((resolve) => (release = resolve));
            let readBegun = false;
            class Stalled extends Blob {
                override slice(start?: number, end?: number) {
                    const part = file.slice(start, end);
                    return {
                        arrayBuffer: () => {
                            readBegun = true;
                            return gate.then(() => part.arrayBuffer());
                        },
                    } as unknown as Blob;
                }
            }
            const reading = call('driveUploadEncrypt', {
                objectId: D,
                file: new Stalled([new Uint8Array(size)]),
                index: 1,
            });
            const queued = call('driveUploadSend', {
                objectId: D,
                index: 1,
                url: 'https://store/part/1-queued',
            });
            await vi.waitFor(() => expect(readBegun).toBe(true));
            session.lockBegins();
            expect(aborted).toBe(2);
            await expect(first).resolves.toMatchObject({ ok: false, cancelled: true });
            await expect(second).resolves.toMatchObject({ ok: false, cancelled: true });
            release();
            await reading;
            // Queued before the lock began, its turn came after: it never reaches the store.
            await expect(queued).rejects.toThrow('locked');
            // Nothing asked for once the lock began goes out, or runs.
            const late = call('driveUploadSend', {
                objectId: D,
                index: 0,
                url: 'https://store/part/0-again',
            });
            const seal = call('driveDraftSlot', { userId: USER, workspaceId: WS, nodeId: B });
            await expect(late).rejects.toThrow('locked');
            await expect(seal).rejects.toThrow('locked');
            expect(sends).toEqual(['https://store/part/0', 'https://store/part/1']);
            // Only the draft seal still runs while the worker drains.
            await expect(
                call('driveDraftSeal', {
                    userId: USER,
                    workspaceId: WS,
                    nodeId: B,
                    draft: {
                        frame: {
                            baseVersionId: C,
                            encoding: 'utf-8',
                            lineEnding: 'lf',
                            mixed: false,
                            savedAt: 1,
                        },
                        text: 'last words',
                        selection: null,
                        sourceVersionId: null,
                    },
                }),
            ).resolves.toHaveProperty('record');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('a cancel while a part is sending on a slow line', () => {
    test('aborts every PUT out at once, and a part asked for after it still sends', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('big.bin'),
                },
            ],
        });
        const size = CHUNK_SIZE + 3;
        const file = new Blob([new Uint8Array(size).fill(5)]);
        await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: size,
            thumbnail: null,
        });
        await call('driveUploadEncrypt', { objectId: D, file, index: 0 });
        await call('driveUploadEncrypt', { objectId: D, file, index: 1 });
        // The store answers no PUT until the cancel is in, then answers the rest.
        const sends: string[] = [];
        let aborted = 0;
        let answering = false;
        class Slow {
            upload = { onprogress: null };
            status = 0;
            timeout = 0;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            ontimeout: (() => void) | null = null;
            onabort: (() => void) | null = null;
            private url = '';
            open(_method: string, url: string) {
                this.url = url;
            }
            setRequestHeader() {}
            getResponseHeader() {
                return '"etag"';
            }
            abort() {
                aborted += 1;
                this.onabort?.();
            }
            send() {
                sends.push(this.url);
                if (!answering) return;
                this.status = 200;
                queueMicrotask(() => this.onload?.());
            }
        }
        vi.stubGlobal('XMLHttpRequest', Slow);
        try {
            const first = call('driveUploadSend', {
                objectId: D,
                index: 0,
                url: 'https://store/part/0',
            });
            const second = call('driveUploadSend', {
                objectId: D,
                index: 1,
                url: 'https://store/part/1',
            });
            await vi.waitFor(() =>
                expect(sends).toEqual(['https://store/part/0', 'https://store/part/1']),
            );
            answering = true;
            // Answered while both PUTs are still out: it is never stuck behind them.
            await expect(call('driveUploadCancel', { objectId: D })).resolves.toEqual({
                cancelled: 2,
            });
            expect(aborted).toBe(2);
            await expect(first).resolves.toMatchObject({ ok: false, cancelled: true });
            await expect(second).resolves.toMatchObject({ ok: false, cancelled: true });
            // A resume sends the part again: the cancel holds back only what came before it.
            await expect(
                call('driveUploadSend', { objectId: D, index: 1, url: 'https://store/part/1' }),
            ).resolves.toMatchObject({ ok: true });
            expect(sends).toEqual([
                'https://store/part/0',
                'https://store/part/1',
                'https://store/part/1',
            ]);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('a cancel that overtakes a queued prepare', () => {
    test('still holds back the send queued behind it: the prepare retires only older marks', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('big.bin'),
                },
            ],
        });
        const size = CHUNK_SIZE + 3;
        const file = new Blob([new Uint8Array(size).fill(5)]);
        const prepare = {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: size,
            thumbnail: null,
        };
        await call('driveUploadPrepare', prepare);
        await call('driveUploadEncrypt', { objectId: D, file, index: 1 });
        const sends: string[] = [];
        let answering = false;
        class SlowStore {
            upload = { onprogress: null };
            status = 0;
            timeout = 0;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            ontimeout: (() => void) | null = null;
            onabort: (() => void) | null = null;
            private url = '';
            open(_method: string, url: string) {
                this.url = url;
            }
            setRequestHeader() {}
            getResponseHeader() {
                return '"etag"';
            }
            abort() {
                this.onabort?.();
            }
            send() {
                sends.push(this.url);
                if (!answering) return;
                this.status = 200;
                queueMicrotask(() => this.onload?.());
            }
        }
        vi.stubGlobal('XMLHttpRequest', SlowStore);
        try {
            // A PUT is out, and the worker is busy reading a chunk whose bytes have not come; behind
            // that read, the upload is prepared afresh, a chunk sealed and its send asked for. Then
            // the cancel, out of band.
            const busy = call('driveUploadSend', {
                objectId: D,
                index: 1,
                url: 'https://store/part/1',
            });
            await vi.waitFor(() => expect(sends).toEqual(['https://store/part/1']));
            let release = () => {};
            const gate = new Promise<void>((resolve) => (release = resolve));
            class Slow extends Blob {
                override slice(start?: number, end?: number) {
                    const part = file.slice(start, end);
                    return {
                        arrayBuffer: () => gate.then(() => part.arrayBuffer()),
                    } as unknown as Blob;
                }
            }
            const reading = call('driveUploadEncrypt', {
                objectId: D,
                file: new Slow([new Uint8Array(size)]),
                index: 0,
            });
            const again = call('driveUploadPrepare', prepare);
            const sealed = call('driveUploadEncrypt', { objectId: D, file, index: 0 });
            const queued = call('driveUploadSend', {
                objectId: D,
                index: 0,
                url: 'https://store/part/0',
            });
            answering = true;
            await call('driveUploadCancel', { objectId: D });
            await expect(busy).resolves.toMatchObject({ ok: false, cancelled: true });
            release();
            await reading;
            await again;
            await sealed;
            // Asked for before the cancel: it goes nowhere, though the prepare ran after the cancel.
            await expect(queued).resolves.toMatchObject({ ok: false, cancelled: true });
            expect(sends).toEqual(['https://store/part/1']);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('a part on its way to the store', () => {
    test('holds up nothing else in the worker: the next part is sealed and sent while it is out', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('big.bin'),
                },
            ],
        });
        const size = CHUNK_SIZE + 3;
        const file = new Blob([new Uint8Array(size).fill(5)]);
        await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: size,
            thumbnail: null,
        });
        await call('driveUploadEncrypt', { objectId: D, file, index: 0 });
        // A slow line: no PUT is answered until the test says so.
        const out = new Map<string, () => void>();
        class Uplink {
            upload = { onprogress: null };
            status = 0;
            timeout = 0;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            ontimeout: (() => void) | null = null;
            onabort: (() => void) | null = null;
            private url = '';
            open(_method: string, url: string) {
                this.url = url;
            }
            setRequestHeader() {}
            getResponseHeader(name: string) {
                return name === 'ETag' ? `"${this.url}"` : null;
            }
            abort() {
                this.onabort?.();
            }
            send() {
                out.set(this.url, () => {
                    this.status = 200;
                    this.onload?.();
                });
            }
        }
        vi.stubGlobal('XMLHttpRequest', Uplink);
        try {
            const first = call('driveUploadSend', {
                objectId: D,
                index: 0,
                url: 'https://store/part/0',
            });
            await vi.waitFor(() => expect([...out.keys()]).toEqual(['https://store/part/0']));
            // With the first PUT still out: the next part is sealed, its PUT goes out beside it,
            // and the folder's keys answer, none of them waiting for the store.
            await call('driveUploadEncrypt', { objectId: D, file, index: 1 });
            const second = call('driveUploadSend', {
                objectId: D,
                index: 1,
                url: 'https://store/part/1',
            });
            await vi.waitFor(() =>
                expect([...out.keys()]).toEqual(['https://store/part/0', 'https://store/part/1']),
            );
            await call('driveDraftSlot', { userId: USER, workspaceId: WS, nodeId: B });
            // Each answers with its own part, in the order the store does.
            out.get('https://store/part/1')!();
            await expect(second).resolves.toEqual({
                ok: true,
                etag: '"https://store/part/1"',
                bytes: expect.any(Number),
            });
            out.get('https://store/part/0')!();
            await expect(first).resolves.toMatchObject({
                ok: true,
                etag: '"https://store/part/0"',
            });
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('a part that cannot go out as asked', () => {
    async function preparedTwoParts() {
        const opened = await unlockedSession();
        const { call, grant } = opened;
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('big.bin'),
                },
            ],
        });
        const size = CHUNK_SIZE + 3;
        const file = new Blob([new Uint8Array(size).fill(5)]);
        await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: size,
            thumbnail: null,
        });
        await call('driveUploadEncrypt', { objectId: D, file, index: 0 });
        return opened;
    }

    test('a second send of a part already on its way is refused, and a cancel still reaches the first', async () => {
        const { call } = await preparedTwoParts();
        const sends: string[] = [];
        let aborted = 0;
        class Hanging {
            upload = { onprogress: null };
            status = 0;
            timeout = 0;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            ontimeout: (() => void) | null = null;
            onabort: (() => void) | null = null;
            private url = '';
            open(_method: string, url: string) {
                this.url = url;
            }
            setRequestHeader() {}
            getResponseHeader() {
                return null;
            }
            abort() {
                aborted += 1;
                this.onabort?.();
            }
            send() {
                sends.push(this.url);
            }
        }
        vi.stubGlobal('XMLHttpRequest', Hanging);
        try {
            const first = call('driveUploadSend', {
                objectId: D,
                index: 0,
                url: 'https://store/part/0',
            });
            await vi.waitFor(() => expect(sends).toEqual(['https://store/part/0']));
            await expect(
                call('driveUploadSend', {
                    objectId: D,
                    index: 0,
                    url: 'https://store/part/0-twice',
                }),
            ).rejects.toThrow('already on its way');
            await expect(call('driveUploadCancel', { objectId: D })).resolves.toEqual({
                cancelled: 1,
            });
            expect(aborted).toBe(1);
            await expect(first).resolves.toMatchObject({ ok: false, cancelled: true });
            expect(sends).toEqual(['https://store/part/0']);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('an address the browser will not open fails the send, and the part may be sent again', async () => {
        const { call } = await preparedTwoParts();
        const sent: string[] = [];
        class Picky {
            upload = { onprogress: null };
            status = 0;
            timeout = 0;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            ontimeout: (() => void) | null = null;
            onabort: (() => void) | null = null;
            private url = '';
            open(_method: string, url: string) {
                if (!url.startsWith('https://')) throw new SyntaxError('Invalid URL');
                this.url = url;
            }
            setRequestHeader() {}
            getResponseHeader(name: string) {
                return name === 'ETag' ? '"etag"' : null;
            }
            abort() {
                this.onabort?.();
            }
            send() {
                sent.push(this.url);
                this.status = 200;
                queueMicrotask(() => this.onload?.());
            }
        }
        vi.stubGlobal('XMLHttpRequest', Picky);
        try {
            // Answered, not left waiting (which the page would take for a stalled worker).
            await expect(
                call('driveUploadSend', { objectId: D, index: 0, url: 'not a url' }),
            ).rejects.toThrow('could not be sent');
            await expect(
                call('driveUploadSend', { objectId: D, index: 0, url: 'https://store/part/0' }),
            ).resolves.toMatchObject({ ok: true });
            expect(sent).toEqual(['https://store/part/0']);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('a part on a line that is slow or silent', () => {
    test('the worker says it is alive while the PUT is out, waits as long as bytes move, and gives up after a silence', async () => {
        const { session, call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('big.bin'),
                },
            ],
        });
        const size = CHUNK_SIZE + 3;
        await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: size,
            thumbnail: null,
        });
        await call('driveUploadEncrypt', {
            objectId: D,
            file: new Blob([new Uint8Array(size).fill(5)]),
            index: 0,
        });
        let line: { progress: (loaded: number) => void } | null = null;
        let aborted = 0;
        class Line {
            upload: { onprogress: ((event: { loaded: number }) => void) | null } = {
                onprogress: null,
            };
            status = 0;
            timeout = 0;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            ontimeout: (() => void) | null = null;
            onabort: (() => void) | null = null;
            open() {}
            setRequestHeader() {}
            getResponseHeader() {
                return null;
            }
            abort() {
                aborted += 1;
                this.onabort?.();
            }
            send() {
                line = { progress: (loaded) => this.upload.onprogress?.({ loaded }) };
            }
        }
        vi.stubGlobal('XMLHttpRequest', Line);
        vi.useFakeTimers({
            toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
        });
        try {
            const heard: number[] = [];
            const heardAt: number[] = [];
            const sentAt = Date.now();
            let settled = false;
            const sending = session
                .handle(
                    {
                        id: 1_000,
                        operation: 'driveUploadSend',
                        input: { objectId: D, index: 0, url: 'https://store/part/0' },
                    },
                    {
                        progress: (value) => {
                            heard.push((value as { loaded: number }).loaded);
                            heardAt.push(Date.now());
                        },
                    },
                )
                .finally(() => (settled = true));
            await vi.advanceTimersByTimeAsync(0);
            expect(line).not.toBeNull();
            // Nothing moves yet (the browser may hold it for a connection): the worker still speaks.
            await vi.advanceTimersByTimeAsync(PART_HEARTBEAT_MS);
            expect(heard).toEqual([0]);
            // Bytes move just before the silence would end it: the wait starts again from there.
            await vi.advanceTimersByTimeAsync(PART_SILENCE_MS - PART_HEARTBEAT_MS - 1_000);
            line!.progress(4_096);
            await vi.advanceTimersByTimeAsync(PART_SILENCE_MS - 1_000);
            expect(settled).toBe(false);
            expect(aborted).toBe(0);
            expect(heard.at(-1)).toBe(4_096);
            // Then a whole silence: given up as a timeout, to be tried again, not as a pause.
            await vi.advanceTimersByTimeAsync(1_000);
            expect(aborted).toBe(1);
            await expect(sending).resolves.toEqual({
                ok: false,
                status: 0,
                retryable: true,
                message: 'The storage server timed out.',
            });
            // All along, the page never went as long as its watch (120 s) without hearing from it.
            const times = [sentAt, ...heardAt, Date.now()];
            const gaps = times.slice(1).map((at, i) => at - times[i]!);
            expect(Math.max(...gaps)).toBeLessThan(120_000);
            // Answered: the worker says nothing more about it.
            const said = heard.length;
            await vi.advanceTimersByTimeAsync(PART_HEARTBEAT_MS * 3);
            expect(heard).toHaveLength(said);
        } finally {
            vi.useRealTimers();
            vi.unstubAllGlobals();
        }
    });
});

describe('a suite 3 object end to end', () => {
    test('uploads the file and zeros, and downloads exactly the file, every chunk fetched', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('clip.mp4'),
                },
            ],
        });
        // Just past a chunk, with a thumbnail: the padding pushes past the file into a full second chunk.
        const size = CHUNK_SIZE + 3;
        const content = Uint8Array.from({ length: size }, (_, i) => (i * 7 + 1) & 0xff);
        const file = new Blob([content]);
        const webp = new Uint8Array(500).fill(9);
        const prepared = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: size,
            thumbnail: webp,
        })) as {
            contentNonce: string;
            contentKeyEnvelope: string;
            chunkCount: number;
            ciphertextSize: number;
        };
        const sent = captureUploads();
        try {
            for (let index = 0; index < prepared.chunkCount; index++) {
                await call('driveUploadEncrypt', { objectId: D, file, index });
                const result = (await call('driveUploadSend', {
                    objectId: D,
                    index,
                    url: `https://store/part/${index}`,
                })) as { ok: boolean };
                expect(result.ok).toBe(true);
            }
        } finally {
            vi.unstubAllGlobals();
        }
        const object = new Uint8Array(prepared.ciphertextSize);
        let offset = 0;
        for (let index = 0; index < prepared.chunkCount; index++) {
            const part = sent.get(`https://store/part/${index}`)!;
            object.set(part, offset);
            offset += part.length;
        }
        expect(offset).toBe(prepared.ciphertextSize);

        // The last chunk, opened with the primitives, is the file's tail and then zeros.
        const { contentKey } = (await call('driveExportKeys', {
            workspaceId: WS,
            nodeId: B,
            version: {
                id: C,
                objectId: D,
                contentKeyEnvelope: prepared.contentKeyEnvelope,
                contentNonce: prepared.contentNonce,
                contentSuite: CONTENT_SUITE,
                plaintextSize: null,
            },
        }).then((keys) => ({
            contentKey: decode((keys as { content: { key: string } }).content.key, 32),
        }))) as { contentKey: Uint8Array };
        const lastStart = CHUNK_SIZE + 16;
        const last = await decryptChunk(
            object.subarray(lastStart),
            contentKey,
            decode(prepared.contentNonce, 16),
            {
                workspaceId: WS,
                objectId: D,
                suite: CONTENT_SUITE,
                index: 1,
                chunkCount: 2,
                plaintextSize: size,
                thumbnailBytes: 500,
            },
        );
        expect(Array.from(last.subarray(0, 3))).toEqual(Array.from(content.subarray(CHUNK_SIZE)));
        expect(last.length).toBeGreaterThan(3);
        expect(last.subarray(3).every((byte) => byte === 0)).toBe(true);

        // The download fetches both chunks by range and hands back the file and nothing else.
        const version = {
            id: C,
            objectId: D,
            contentKeyEnvelope: prepared.contentKeyEnvelope,
            contentSuite: CONTENT_SUITE,
            plaintextSize: null,
        };
        const opened = (await call('driveDownloadOpen', {
            reader: 'preview',
            workspaceId: WS,
            nodeId: B,
            version,
            contentNonce: prepared.contentNonce,
        })) as { chunkCount: number; plaintextSize: number };
        expect(opened.chunkCount).toBe(2);
        const ranges: string[] = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const range = (init.headers as Record<string, string>).Range!;
            ranges.push(range);
            const [start, end] = range.replace('bytes=', '').split('-').map(Number) as [
                number,
                number,
            ];
            return new Response(object.slice(start, end + 1), { status: 206 });
        });
        const received: Uint8Array[] = [];
        try {
            for (let index = 0; index < opened.chunkCount; index++) {
                const chunk = (await call('driveDownloadChunk', {
                    reader: 'preview',
                    url: 'https://store/object',
                    index,
                })) as { ok: true; plaintext: Uint8Array };
                expect(chunk.ok).toBe(true);
                received.push(chunk.plaintext);
            }
        } finally {
            vi.unstubAllGlobals();
        }
        expect(received[1]).toHaveLength(3);
        expect(Buffer.concat(received).equals(Buffer.from(content))).toBe(true);
        // The last range runs to the object's end, padding and trailer included.
        expect(ranges[1]).toBe(`bytes=${lastStart}-${prepared.ciphertextSize - 1}`);

        // A second reader of the same object (the viewer reopened for it) holds a key of its
        // own: the first one closing takes only its own, and the second reads on.
        await call('driveDownloadOpen', {
            reader: 'reopened',
            workspaceId: WS,
            nodeId: B,
            version,
            contentNonce: prepared.contentNonce,
        });
        expect(await call('driveDownloadClose', { reader: 'preview' })).toEqual({ closed: true });
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const [start, end] = (init.headers as Record<string, string>)
                .Range!.replace('bytes=', '')
                .split('-')
                .map(Number) as [number, number];
            return new Response(object.slice(start, end + 1), { status: 206 });
        });
        try {
            const again = (await call('driveDownloadChunk', {
                reader: 'reopened',
                url: 'https://store/object',
                index: 0,
            })) as { ok: true; plaintext: Uint8Array };
            expect(Buffer.from(again.plaintext).equals(Buffer.from(received[0]!))).toBe(true);
            await expect(
                call('driveDownloadChunk', {
                    reader: 'preview',
                    url: 'https://store/object',
                    index: 0,
                }),
            ).rejects.toThrow(/no longer open/);
        } finally {
            vi.unstubAllGlobals();
        }
        expect(await call('driveDownloadClose', { reader: 'reopened' })).toEqual({ closed: true });
    });

    test('a suite 2 object written before padding still downloads', async () => {
        const { call, grant, root } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('old.txt'),
                },
            ],
        })) as { nodes: { keyEnvelope: string }[] };
        const { openWorkspaceKey } = await import('./drive/workspace');
        const { encryptChunk, generateContentNonce, generateKey, sealVersion } =
            await import('./drive/drive');
        const aKey = await openNodeKey(
            decode(created.nodes[0]!.keyEnvelope, 72),
            await openWorkspaceKey(root, USER, grant),
            { workspaceId: WS, nodeId: A, parentId: WS, parentKeyEpoch: 1, keyEpoch: 1 },
        );
        const bKey = await openNodeKey(decode(created.nodes[1]!.keyEnvelope, 72), aKey, {
            workspaceId: WS,
            nodeId: B,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch: 2,
        });
        const contentKey = generateKey();
        const nonce = generateContentNonce();
        const text = new TextEncoder().encode('written under suite 2');
        const envelope = await sealVersion(
            { contentKey, plaintextSize: text.length, thumbnailBytes: 0 },
            bKey,
            { workspaceId: WS, nodeId: B, versionId: C, objectId: D, suite: 2 },
        );
        const object = await encryptChunk(text, contentKey, nonce, {
            workspaceId: WS,
            objectId: D,
            suite: 2,
            index: 0,
            chunkCount: 1,
            plaintextSize: text.length,
            thumbnailBytes: 0,
        });
        expect(object).toHaveLength(text.length + 16);
        await call('driveDownloadOpen', {
            reader: 'preview',
            workspaceId: WS,
            nodeId: B,
            version: {
                id: C,
                objectId: D,
                contentKeyEnvelope: encode(envelope),
                contentSuite: 2,
                plaintextSize: null,
            },
            contentNonce: encode(nonce),
        });
        vi.stubGlobal('fetch', async () => new Response(object.slice(), { status: 206 }));
        try {
            const chunk = (await call('driveDownloadChunk', {
                reader: 'preview',
                url: 'https://store/object',
                index: 0,
            })) as { ok: true; plaintext: Uint8Array };
            expect(new TextDecoder().decode(chunk.plaintext)).toBe('written under suite 2');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('writer signatures', () => {
    test('every write is signed by the account making it, as the raw primitives check it', async () => {
        const { call, grant, identity } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('a.txt'),
                },
            ],
        })) as {
            nodes: { id: string; metadataEnvelope: string; metadataSignature: string }[];
        };
        const signer = decode(identity.signingPublicKey, 32);
        const holds = async (statement: Uint8Array, signature: string) =>
            verifyStatement(statement, decode(signature, 64), signer);
        for (const [index, kind] of [
            [0, 'folder'],
            [1, 'file'],
        ] as const) {
            const node = created.nodes[index]!;
            const ctx = { workspaceId: WS, nodeId: node.id, kind, metadataVersion: 1 };
            expect(
                await holds(
                    await metadataStatement(ctx, decode(node.metadataEnvelope)),
                    node.metadataSignature,
                ),
            ).toBe(true);
            // The kind is signed: the folder's statement is not the file's.
            expect(
                await holds(
                    await metadataStatement(
                        { ...ctx, kind: kind === 'file' ? 'folder' : 'file' },
                        decode(node.metadataEnvelope),
                    ),
                    node.metadataSignature,
                ),
            ).toBe(false);
        }
        const renamed = (await call('driveSealMetadata', {
            workspaceId: WS,
            nodeId: B,
            kind: 'file',
            keyEpoch: 2,
            metadataVersion: 2,
            metadata: meta('b.txt'),
        })) as { metadataEnvelope: string; metadataSignature: string };
        expect(
            await holds(
                await metadataStatement(
                    { workspaceId: WS, nodeId: B, kind: 'file', metadataVersion: 2 },
                    decode(renamed.metadataEnvelope),
                ),
                renamed.metadataSignature,
            ),
        ).toBe(true);
        // Renaming a record that did not verify re-locks it: the re-sealed statement holds, the
        // ordinary one does not, so the rename cannot launder the rest of the record.
        const relocked = (await call('driveSealMetadata', {
            workspaceId: WS,
            nodeId: B,
            kind: 'file',
            keyEpoch: 2,
            metadataVersion: 3,
            metadata: meta('c.txt'),
            signAs: 'resealed',
        })) as { metadataEnvelope: string; metadataSignature: string };
        const relockedCtx = {
            workspaceId: WS,
            nodeId: B,
            kind: 'file' as const,
            metadataVersion: 3,
        };
        expect(
            await holds(
                await metadataStatement(relockedCtx, decode(relocked.metadataEnvelope)),
                relocked.metadataSignature,
            ),
        ).toBe(false);
        expect(
            await holds(
                await metadataResealedStatement(relockedCtx, decode(relocked.metadataEnvelope)),
                relocked.metadataSignature,
            ),
        ).toBe(true);
        const prepared = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: 10,
        })) as CryptoResults['driveUploadPrepare'];
        const versionCtx = {
            workspaceId: WS,
            nodeId: B,
            versionId: C,
            objectId: D,
            contentSuite: CONTENT_SUITE,
        };
        expect(
            await holds(
                await versionStatement(versionCtx, decode(prepared.contentKeyEnvelope)),
                prepared.versionSignature!,
            ),
        ).toBe(true);
        const rewrapped = (await call('driveUploadRewrap', {
            workspaceId: WS,
            objectId: D,
            nodeId: B,
            keyEpoch: 2,
            versionId: E,
        })) as CryptoResults['driveUploadRewrap'];
        expect(rewrapped.keyId).toBe(prepared.keyId);
        expect(
            await holds(
                await versionStatement(
                    { ...versionCtx, versionId: E },
                    decode(rewrapped.contentKeyEnvelope),
                ),
                rewrapped.versionSignature,
            ),
        ).toBe(true);
        // A save from a link signs the saved statements, and only those, on both records.
        const saved = (await call('driveSealMetadata', {
            workspaceId: WS,
            nodeId: B,
            kind: 'file',
            keyEpoch: 2,
            metadataVersion: 4,
            metadata: meta('d.txt'),
            signAs: 'saved',
        })) as { metadataEnvelope: string; metadataSignature: string };
        const savedCtx = { workspaceId: WS, nodeId: B, kind: 'file' as const, metadataVersion: 4 };
        const savedEnvelope = decode(saved.metadataEnvelope);
        expect(
            await holds(
                await metadataSavedStatement(savedCtx, savedEnvelope),
                saved.metadataSignature,
            ),
        ).toBe(true);
        for (const other of [
            await metadataStatement(savedCtx, savedEnvelope),
            await metadataResealedStatement(savedCtx, savedEnvelope),
        ])
            expect(await holds(other, saved.metadataSignature)).toBe(false);
        const savedVersion = (await call('driveUploadRewrap', {
            workspaceId: WS,
            objectId: D,
            nodeId: B,
            keyEpoch: 2,
            versionId: F,
            signAs: 'saved',
        })) as { contentKeyEnvelope: string; versionSignature: string };
        const savedVersionCtx = { ...versionCtx, versionId: F };
        expect(
            await holds(
                await versionSavedStatement(
                    savedVersionCtx,
                    decode(savedVersion.contentKeyEnvelope),
                ),
                savedVersion.versionSignature,
            ),
        ).toBe(true);
        expect(
            await holds(
                await versionStatement(savedVersionCtx, decode(savedVersion.contentKeyEnvelope)),
                savedVersion.versionSignature,
            ),
        ).toBe(false);
    });

    test('nothing is written unsigned: without the identity open, writes are refused', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(root, deviceKey, {
            userId: USER,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: 'device',
        });
        const session = createCryptoSession();
        const call = (operation: string, input: unknown) =>
            session.handle({ id: 1, operation, input } as Parameters<typeof session.handle>[0]);
        await call('restore', { deviceKey, bundle });
        await call('driveOpenWorkspace', {
            userId: USER,
            workspaceId: WS,
            grant: await createWorkspaceGrant(root, USER, WS, 1),
        });
        await expect(
            call('driveCreateNodes', {
                workspaceId: WS,
                nodes: [
                    {
                        id: A,
                        kind: 'folder',
                        parentId: WS,
                        parentKeyEpoch: 1,
                        keyEpoch: 1,
                        metadata: meta('Drive'),
                    },
                ],
            }),
        ).rejects.toThrow('Open your identity first.');
    });

    test('a reader is told who wrote a record, and when that cannot be trusted, why', async () => {
        const { call, grant, identity, root } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('a.txt'),
                },
            ],
        })) as { nodes: { metadataEnvelope: string; metadataSignature: string }[] };
        const prepared = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: 10,
        })) as { contentKeyEnvelope: string; versionSignature: string };
        const version = {
            id: C,
            objectId: D,
            contentSuite: CONTENT_SUITE,
            contentKeyEnvelope: prepared.contentKeyEnvelope,
            signer: USER,
            signature: prepared.versionSignature,
        };
        const file = {
            id: B,
            kind: 'file' as const,
            metadataVersion: 1,
            metadataEnvelope: created.nodes[1]!.metadataEnvelope,
            metadataSigner: USER,
            metadataSignature: created.nodes[1]!.metadataSignature,
            versions: [version],
        };
        // Someone holding the folder's key (a viewer, a link, the server with a stolen key)
        // seals a name of their own and signs it with their own identity.
        await sodium.ready;
        const intruder = sodium.crypto_sign_keypair();
        const INTRUDER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
        const planted = encode(
            await signStatement(
                await metadataStatement(
                    { workspaceId: WS, nodeId: B, kind: 'file', metadataVersion: 1 },
                    decode(file.metadataEnvelope),
                ),
                intruder.privateKey,
            ),
        );
        const verify = async (
            nodes: unknown[],
            signers: Record<string, { current: string; retired: string[]; seen?: boolean }> = {},
            owner?: string,
        ) =>
            (
                (await call('driveVerify', {
                    workspaceId: WS,
                    signers,
                    owner,
                    nodes: nodes as never,
                })) as {
                    nodes: {
                        id: string;
                        metadata: string;
                        versions: { id: string; integrity: string }[];
                    }[];
                }
            ).nodes;
        const [own, intruded, lied, swapped, replayed, old, otherVersion] = await verify([
            // This account's own records: the worker knows its own key without being told.
            file,
            // Signed by someone this person never verified.
            { ...file, metadataSigner: INTRUDER, metadataSignature: planted, versions: [] },
            // The server names this account as the writer of the intruder's record.
            { ...file, metadataSignature: planted, versions: [] },
            // A different envelope under the real signature (the folder's metadata, here).
            { ...file, metadataEnvelope: created.nodes[0]!.metadataEnvelope, versions: [] },
            // The real signature replayed at another metadata version, and onto another version.
            {
                ...file,
                metadataVersion: 2,
                versions: [{ ...version, id: E }],
            },
            // Written before signatures.
            {
                ...file,
                metadataSigner: null,
                metadataSignature: null,
                versions: [{ ...version, signer: null, signature: null }],
            },
            // A version signature presented for the same version of another object.
            { ...file, versions: [{ ...version, objectId: A }] },
        ]);
        expect(own).toEqual({
            id: B,
            metadata: 'verified',
            versions: [{ id: C, integrity: 'verified' }],
        });
        expect(intruded!.metadata).toBe('unknown-signer');
        expect(lied!.metadata).toBe('bad-signature');
        expect(swapped!.metadata).toBe('bad-signature');
        expect(replayed!.metadata).toBe('bad-signature');
        expect(replayed!.versions).toEqual([{ id: E, integrity: 'bad-signature' }]);
        expect(old!.metadata).toBe('unsigned');
        expect(old!.versions).toEqual([{ id: C, integrity: 'unsigned' }]);
        expect(otherVersion!.versions[0]!.integrity).toBe('bad-signature');
        // Once the caller has verified the intruder (say, they compared words), their record is theirs.
        const [known] = await verify(
            [{ ...file, metadataSigner: INTRUDER, metadataSignature: planted, versions: [] }],
            { [INTRUDER]: { current: encode(intruder.publicKey), retired: [] } },
        );
        expect(known!.metadata).toBe('verified');
        // A key the caller passes for this account does not stand in for its own: the
        // intruder's signature under this account's name is still bad.
        const [impostor] = await verify([{ ...file, metadataSignature: planted, versions: [] }], {
            [USER]: { current: encode(intruder.publicKey), retired: [] },
        });
        expect(impostor!.metadata).toBe('bad-signature');
        // A key only a succession vouched for is retired: the record is no longer vouched for.
        const [retired] = await verify(
            [{ ...file, metadataSigner: INTRUDER, metadataSignature: planted, versions: [] }],
            {
                [INTRUDER]: {
                    current: encode(sodium.crypto_sign_keypair().publicKey),
                    retired: [encode(intruder.publicKey)],
                },
            },
        );
        expect(retired!.metadata).toBe('retired-key');
        // Nor a version of theirs, on the list this account closed its key with: that says only that it was there.
        const past = generateKey();
        const record = await sealVersion(
            { contentKey: generateKey(), plaintextSize: 10, thumbnailBytes: 0 },
            past,
            { workspaceId: WS, nodeId: B, versionId: C, objectId: D, suite: CONTENT_SUITE },
        );
        const of = { workspaceId: WS, nodeId: B };
        const theirs = {
            ...version,
            contentKeyEnvelope: encode(record),
            plaintextSize: null,
            signer: INTRUDER,
            signature: encode(
                await signStatement(
                    await versionStatement(
                        { ...of, versionId: C, objectId: D, contentSuite: CONTENT_SUITE },
                        record,
                    ),
                    intruder.privateKey,
                ),
            ),
        };
        const listed = (await lineOf(theirs))!;
        const keyId = await historyKeyId(past);
        const list = await signHistoryList(
            { version: 1, ...of, closes: { key: keyId }, signer: { userId: USER, keyVersion: 1 } },
            1,
            await digestOf(listed),
            await openIdentitySigningKey(root, USER, identity),
        );
        const { nodeKey } = (await call('driveExportKeys', { ...of, version: null })) as {
            nodeKey: string;
        };
        const pastKey = {
            keyId: encode(keyId),
            keyEnvelope: encode(
                await sealHistoryEntry({ ...of, keyId, keyEpoch: 2 }, decode(nodeKey), {
                    key: past,
                    list: list.statementDigest,
                    upgrade: null,
                    reserved: null,
                }),
            ),
            keyEpoch: 2,
            ofEpoch: 1,
            listed: encode(listed),
            signerId: USER,
            signerKeyVersion: 1,
            signature: encode(list.signature),
        };
        const current = encode(intruder.publicKey);
        const later = encode(sodium.crypto_sign_keypair().publicKey);
        const underPast = [{ ...file, keyEpoch: 2, versions: [{ ...theirs, pastKey }] }];
        for (const [keys, integrity] of [
            [{ current, retired: [] }, 'verified'],
            [{ current: later, retired: [current] }, 'retired-key'],
        ] as const) {
            const [found] = await verify(underPast, { [INTRUDER]: keys as never });
            expect(found!.versions[0]).toMatchObject({ integrity, listed: 'listed' });
        }
        // A list the drive's owner closed it with, by a key noted as never having signed version 1: not by its word.
        const theirList = await signHistoryList(
            {
                version: 1,
                ...of,
                closes: { key: keyId },
                signer: { userId: INTRUDER, keyVersion: 1 },
            },
            1,
            await digestOf(listed),
            intruder.privateKey,
        );
        const byThem = {
            ...pastKey,
            signerId: INTRUDER,
            signature: encode(theirList.signature),
            keyEnvelope: encode(
                await sealHistoryEntry({ ...of, keyId, keyEpoch: 2 }, decode(nodeKey), {
                    key: past,
                    list: theirList.statementDigest,
                    upgrade: null,
                    reserved: null,
                }),
            ),
        };
        for (const [noted, said] of [
            [{}, 'listed'],
            [{ onlyVersion2: [later] }, 'listed'],
            [{ onlyVersion2: [current] }, 'unchecked'],
        ] as const) {
            const signers = { [INTRUDER]: { current, retired: [], ...noted } };
            const rows = [{ ...file, keyEpoch: 2, versions: [{ ...theirs, pastKey: byThem }] }];
            const [found] = await verify(rows, signers as never, INTRUDER);
            expect(found!.versions[0]).toMatchObject({ listed: said });
        }
        // The server names the suite. One nobody knows yet can't be told, and the next version is read as ever.
        const beside = { ...theirs, id: B, contentSuite: 9, pastKey: byThem };
        const [page] = await verify(
            [{ ...file, keyEpoch: 2, versions: [beside, { ...theirs, pastKey: byThem }] }],
            { [INTRUDER]: { current, retired: [] } },
            INTRUDER,
        );
        expect(page!.versions).toMatchObject([
            { id: B, integrity: 'unchecked', listed: 'unchecked' },
            { id: theirs.id, integrity: 'verified', listed: 'listed' },
        ]);
        // Under a first-seen pin's key (docs/optional-verification.md 2.6): the signature holds,
        // and the record reads as seen, never as verified; under a verified pin's, verified;
        // under neither, as above, unknown-signer.
        const intruderRecord = {
            ...file,
            metadataSigner: INTRUDER,
            metadataSignature: planted,
            versions: [],
        };
        const [seen] = await verify([intruderRecord], {
            [INTRUDER]: { current: encode(intruder.publicKey), retired: [], seen: true },
        });
        expect(seen!.metadata).toBe('seen');
        const [checked] = await verify([intruderRecord], {
            [INTRUDER]: { current: encode(intruder.publicKey), retired: [], seen: false },
        });
        expect(checked!.metadata).toBe('verified');
        // Seen never covers a bad signature or a retired key.
        const [seenRetired] = await verify([intruderRecord], {
            [INTRUDER]: {
                current: encode(sodium.crypto_sign_keypair().publicKey),
                retired: [encode(intruder.publicKey)],
                seen: true,
            },
        });
        expect(seenRetired!.metadata).toBe('retired-key');
        // A pool helper (rule 6) is a session that never opened anything: told this account's own
        // keys by the one that did, it gives every verdict the keyed session gives.
        const helper = createCryptoSession();
        const self = (await call('driveOwnSigner', { workspaceId: WS, signers: {} })) as {
            userId: string;
            current: string;
            retired: string[];
        };
        expect(self).toEqual({ userId: USER, current: identity.signingPublicKey, retired: [] });
        const records = [
            file,
            { ...file, metadataSigner: INTRUDER, metadataSignature: planted, versions: [] },
            { ...file, metadataSignature: planted, versions: [] },
            { ...file, metadataEnvelope: created.nodes[0]!.metadataEnvelope, versions: [] },
            { ...file, metadataVersion: 2, versions: [{ ...version, id: E }] },
            { ...file, versions: [{ ...version, objectId: A }] },
            intruderRecord,
        ];
        const signers = {
            [INTRUDER]: { current: encode(intruder.publicKey), retired: [], seen: true },
            // Passed for this account by the page: never stands in for its own keys.
            [USER]: { current: encode(intruder.publicKey), retired: [] },
        };
        const keyless = (nodes: unknown[], told = self) =>
            helper.handle({
                id: 1,
                operation: 'driveVerifyAs',
                input: { workspaceId: WS, signers, self: told, nodes: nodes as never },
            }) as Promise<{ nodes: unknown[] }>;
        expect((await keyless(records)).nodes).toEqual(await verify(records, signers));
        // Told nothing of its own keys, this account's records are not its own there.
        const [stranger] = (await keyless([file], { ...self, userId: INTRUDER })).nodes as {
            metadata: string;
        }[];
        expect(stranger!.metadata).toBe('bad-signature');
        // A re-keyed record opens only under the node's key, which a helper never has: refused,
        // never answered.
        const rekey = { origin: { signerId: USER }, signature: 'x', binding: 'y' };
        await expect(keyless([{ ...file, metadataRekey: rekey }])).rejects.toThrow(/re-keyed/);
        await expect(keyless([{ ...file, versions: [{ ...version, rekey }] }])).rejects.toThrow(
            /re-keyed/,
        );
        // Without a trust set, or with one that does not read, nothing is checked at all.
        await expect(
            call('driveVerify', { workspaceId: WS, signers: null as never, nodes: [file] }),
        ).rejects.toThrow(/couldn’t load/);
        await expect(
            call('driveVerify', {
                workspaceId: WS,
                signers: { [INTRUDER]: { current: 'not a key', retired: [] } },
                nodes: [file],
            }),
        ).rejects.toThrow(/couldn’t read the keys of someone you trust/);
    });

    test('a copy of a record nobody verified is signed re-sealed, so copying never launders it', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('planted.pdf'),
                },
            ],
        })) as { nodes: { metadataEnvelope: string; metadataSignature: string }[] };
        const prepared = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: 10,
        })) as { contentKeyEnvelope: string; versionSignature: string };
        // The server (or anyone holding the folder key) planted this file and signed it
        // with a key of its own, naming someone this person never checked.
        await sodium.ready;
        const intruder = sodium.crypto_sign_keypair();
        const INTRUDER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
        const metadataEnvelope = created.nodes[1]!.metadataEnvelope;
        const planted: {
            nodeId: string;
            id: string;
            objectId: string;
            contentKeyEnvelope: string;
            contentSuite: number;
            plaintextSize: null;
            metadataVersion: number;
            metadataEnvelope: string;
            metadataSigner: string | null;
            metadataSignature: string | null;
            signer: string | null;
            signature: string | null;
        } = {
            nodeId: B,
            id: C,
            objectId: D,
            contentKeyEnvelope: prepared.contentKeyEnvelope,
            contentSuite: CONTENT_SUITE,
            plaintextSize: null,
            metadataVersion: 1,
            metadataEnvelope,
            metadataSigner: INTRUDER,
            metadataSignature: encode(
                await signStatement(
                    await metadataStatement(
                        { workspaceId: WS, nodeId: B, kind: 'file', metadataVersion: 1 },
                        decode(metadataEnvelope),
                    ),
                    intruder.privateKey,
                ),
            ),
            signer: INTRUDER,
            signature: encode(
                await signStatement(
                    await versionStatement(
                        {
                            workspaceId: WS,
                            nodeId: B,
                            versionId: C,
                            objectId: D,
                            contentSuite: CONTENT_SUITE,
                        },
                        decode(prepared.contentKeyEnvelope),
                    ),
                    intruder.privateKey,
                ),
            ),
        };
        const copyId = 'dddddddd-dddd-4ddd-8ddd-000000000003';
        const copyVersion = 'dddddddd-dddd-4ddd-8ddd-000000000002';
        const copy = (signers: unknown, source = planted) =>
            call('driveCopyFile', {
                workspaceId: WS,
                signers: signers as never,
                source,
                node: {
                    id: copyId,
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 3,
                    metadata: meta('x'),
                },
                versionId: copyVersion,
            }) as Promise<{
                metadataEnvelope: string;
                metadataSignature: string;
                contentKeyEnvelope: string;
                versionSignature: string;
            }>;
        // Without the trust set the copy does not happen: it never re-signs blind.
        await expect(copy(undefined)).rejects.toThrow(/couldn’t load/);
        const readBack = async (copied: Awaited<ReturnType<typeof copy>>) =>
            (
                (await call('driveVerify', {
                    workspaceId: WS,
                    signers: {},
                    nodes: [
                        {
                            id: copyId,
                            kind: 'file',
                            metadataVersion: 1,
                            metadataEnvelope: copied.metadataEnvelope,
                            metadataSigner: USER,
                            metadataSignature: copied.metadataSignature,
                            versions: [
                                {
                                    id: copyVersion,
                                    objectId: D,
                                    contentSuite: CONTENT_SUITE,
                                    contentKeyEnvelope: copied.contentKeyEnvelope,
                                    signer: USER,
                                    signature: copied.versionSignature,
                                },
                            ],
                        },
                    ],
                })) as { nodes: { metadata: string; versions: { integrity: string }[] }[] }
            ).nodes[0]!;
        // Re-locked by this person, who vouches for nothing more: never verified.
        const read = await readBack(await copy({}));
        expect(read.metadata).toBe('resealed');
        expect(read.versions[0]!.integrity).toBe('resealed');
        // Once the intruder is someone this person checked, a copy is theirs to vouch for.
        const trusted = { [INTRUDER]: { current: encode(intruder.publicKey), retired: [] } };
        const vouched = await readBack(await copy(trusted));
        expect(vouched.metadata).toBe('verified');
        expect(vouched.versions[0]!.integrity).toBe('verified');
        // A key the intruder has since replaced vouches for nothing: re-sealed again.
        const replaced = await readBack(
            await copy({
                [INTRUDER]: {
                    current: encode(sodium.crypto_sign_keypair().publicKey),
                    retired: [encode(intruder.publicKey)],
                },
            }),
        );
        expect(replaced.metadata).toBe('resealed');
        // An unsigned source (written before signatures, or stripped) is re-sealed too,
        // and so is each record on its own: a stripped name beside a signed version.
        const stripped = await readBack(
            await copy(trusted, { ...planted, metadataSigner: null, metadataSignature: null }),
        );
        expect(stripped.metadata).toBe('resealed');
        expect(stripped.versions[0]!.integrity).toBe('verified');
    });
});

describe('exporting keys', () => {
    test('the exported keys open the real envelopes; an unopened node has nothing to export', async () => {
        const { session, call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const created = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'file',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('file.bin'),
                },
            ],
        })) as { nodes: { id: string; keyEnvelope: string; metadataEnvelope: string }[] };
        const prepared = (await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            versionId: C,
            objectId: D,
            plaintextSize: 10,
        })) as { contentNonce: string; contentKeyEnvelope: string };
        const folder = (await call('driveExportKeys', {
            workspaceId: WS,
            nodeId: A,
            version: null,
        })) as {
            nodeKey: string;
            keyEpoch: number;
            content: null;
        };
        expect(folder.keyEpoch).toBe(1);
        expect(folder.content).toBeNull();
        expect(decode(folder.nodeKey)).toHaveLength(32);
        const file = (await call('driveExportKeys', {
            workspaceId: WS,
            nodeId: B,
            version: {
                id: C,
                objectId: D,
                contentKeyEnvelope: prepared.contentKeyEnvelope,
                contentNonce: prepared.contentNonce,
                contentSuite: CONTENT_SUITE,
                plaintextSize: null,
            },
        })) as {
            nodeKey: string;
            keyEpoch: number;
            content: { key: string; nonce: string; plaintextSize: number; thumbnailBytes: number };
        };
        // The file's key opens under the exported folder key, and the exported content
        // key is what the file's envelope holds: these are the keys, not look-alikes.
        const fileKey = await openNodeKey(
            decode(created.nodes[1]!.keyEnvelope, 72),
            decode(folder.nodeKey),
            {
                workspaceId: WS,
                nodeId: B,
                parentId: A,
                parentKeyEpoch: 1,
                keyEpoch: 2,
            },
        );
        expect(encode(fileKey)).toBe(file.nodeKey);
        const { contentKey } = await openVersion(decode(prepared.contentKeyEnvelope, 84), fileKey, {
            workspaceId: WS,
            nodeId: B,
            versionId: C,
            objectId: D,
            suite: CONTENT_SUITE,
        });
        expect(encode(contentKey)).toBe(file.content.key);
        expect(file.content.nonce).toBe(prepared.contentNonce);
        expect(file.content.plaintextSize).toBe(10);
        expect(file.content.thumbnailBytes).toBe(0);
        // A node this device never opened has no key to give.
        await expect(
            call('driveExportKeys', { workspaceId: WS, nodeId: D, version: null }),
        ).rejects.toThrow('Open the containing folder first.');
        // After a lock, nothing is exportable.
        session.reset();
        await expect(
            call('driveExportKeys', { workspaceId: WS, nodeId: A, version: null }),
        ).rejects.toThrow();
    });
});

describe('workspace documents in the session', () => {
    test('a document seals only once Drive is open, and opens only at the version it was sealed as', async () => {
        const { session, call, grant } = await unlockedSession();
        const document = { version: 1, tags: [{ id: A, name: 'Home', colour: 'blue' }] };
        await expect(
            call('driveSealDocument', { workspaceId: WS, kind: 'tags', version: 1, document }),
        ).rejects.toThrow('Open Drive first');
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const { envelope } = (await call('driveSealDocument', {
            workspaceId: WS,
            kind: 'tags',
            version: 1,
            document,
        })) as { envelope: string };
        await expect(
            call('driveOpenDocument', { workspaceId: WS, kind: 'tags', version: 1, envelope }),
        ).resolves.toEqual({ document, workspaceKeyVersion: 1, version: 1 });
        await expect(
            call('driveOpenDocument', { workspaceId: WS, kind: 'tags', version: 2, envelope }),
        ).rejects.toThrow('could not be opened');
        session.reset();
        await expect(
            call('driveOpenDocument', { workspaceId: WS, kind: 'tags', version: 1, envelope }),
        ).rejects.toThrow();
    });
});

describe('the backup record in the session', () => {
    test('the page is told of folders and devices, and no key in the record comes with them', async () => {
        const { call, grant, root } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const key = await openWorkspaceKey(root, USER, grant);
        const at = { workspaceId: WS, kind: BACKUP_DOCUMENT };
        const photoKey = encode(new Uint8Array(32).fill(7));
        const place = { space: WS, folder: A };
        const document = {
            version: 1,
            id: B,
            by: C,
            replaces: [],
            undone: 0,
            devices: [{ id: C, name: 'Maya’s iPhone', to: [place] }],
            folders: [],
            families: [],
            keys: [photoKey],
        };
        const envelope = encode(await sealDocument(document, key, { ...at, version: 4 }));
        const row = { workspaceId: WS, row: { version: 4, envelope }, mark: null, me: D };

        const { devices, id, undone } = document;
        const seen = await call('driveReadBackup', row);
        expect(seen).toMatchObject({ record: { id, undone, devices }, mark: { version: 4, id } });
        const asked = { record: B, undone: 0 };
        const changed = await call('driveChangeBackup', {
            ...row,
            changes: [{ do: 'yes', ...place, who: `link:${E}`, shares: [], asked }],
        });
        for (const told of [seen, changed]) expect(JSON.stringify(told)).not.toContain(photoKey);
        // Nor by asking for it as any other document.
        await expect(call('driveOpenDocument', { ...at, version: 4, envelope })).rejects.toThrow(
            'worker',
        );
        await expect(
            call('driveSealDocument', { ...at, version: 5, document: { ...document, keys: [] } }),
        ).rejects.toThrow('worker');

        // Eight of the page's own would push the kept key out.
        const old = { do: 'old-key', key: encode(new Uint8Array(32)), now: photoKey };
        await expect(
            call('driveChangeBackup', { ...row, changes: [old as never] }),
        ).rejects.toThrow('adds no key');

        // The yes is in the record as written, and the key is still there.
        const { write } = changed as { write: { sealed: { over: number; envelope: string } } };
        expect(write).toMatchObject({ applied: [true], sealed: { over: 4 }, mark: { version: 5 } });
        expect(
            await openDocument(decode(write.sealed.envelope), key, { ...at, version: 5 }),
        ).toEqual({ ...document, folders: [{ ...place, yes: [{ who: `link:${E}` }] }] });
    });

    test('a row that doesn’t open is no record to change', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const envelope = encode(new Uint8Array(80));
        const row = { workspaceId: WS, row: { version: 4, envelope }, mark: null, me: D };
        const changes = [{ do: 'drop-device', id: C }] as const;
        await expect(call('driveChangeBackup', { ...row, changes })).resolves.toMatchObject({
            record: null,
            write: null,
            mark: { unread: 4 },
        });
    });
});

describe('keys from links, shares and reports', () => {
    const OTHER_WS = '33333333-3333-4333-8333-333333333333';
    const LINK = '44444444-4444-4444-8444-444444444444';

    /* A link the server made for a node id of its choosing, under a key it knows. */
    async function plantedLink(workspaceId: string, nodeId: string) {
        const planted = crypto.getRandomValues(new Uint8Array(32));
        const secret = generateLinkSecret();
        const salt = generateLinkSalt();
        const linkEnvelope = await sealLinkKey(planted, secret, null, salt, {
            workspaceId,
            nodeId,
            keyEpoch: 1,
            linkId: LINK,
        });
        return {
            planted,
            input: {
                workspaceId,
                nodeId,
                keyEpoch: 1,
                linkId: LINK,
                secret: encode(secret),
                password: null,
                salt: encode(salt),
                linkEnvelope: encode(linkEnvelope),
            },
        };
    }

    test('never replace the key of a folder of the person’s own, whatever workspace they name', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Mine'),
                },
            ],
        });
        const exported = async () =>
            (
                (await call('driveExportKeys', { workspaceId: WS, nodeId: A, version: null })) as {
                    nodeKey: string;
                }
            ).nodeKey;
        const before = await exported();

        // Naming the person's own workspace is refused outright.
        const own = await plantedLink(WS, A);
        await expect(call('driveOpenLink', own.input)).rejects.toThrow(/folder of your own/);
        // Naming another workspace opens, but only in that workspace's pool: the folder of
        // their own keeps its key, and a child made under it is wrapped under the real one.
        const elsewhere = await plantedLink(OTHER_WS, A);
        await call('driveOpenLink', elsewhere.input);
        expect(await exported()).toBe(before);
        expect(before).not.toBe(encode(own.planted));
        const child = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('new'),
                },
            ],
        })) as { nodes: { keyEnvelope: string }[] };
        const ctx = { workspaceId: WS, nodeId: B, parentId: A, parentKeyEpoch: 1, keyEpoch: 2 };
        await expect(
            openNodeKey(decode(child.nodes[0]!.keyEnvelope, 72), decode(before), ctx),
        ).resolves.toHaveLength(32);
        await expect(
            openNodeKey(decode(child.nodes[0]!.keyEnvelope, 72), elsewhere.planted, ctx),
        ).rejects.toThrow();
    });
});

/*
 * A browser opens the workspace grant it kept before the server's arrives (docs/fast-open-design.md,
 * rule 1), so the server's comes at a version already held. It is opened all the same: one that
 * opens to another key, or doesn't open, is refused, never taken for the one held.
 */
describe('a workspace grant at a version already held', () => {
    test('opens again when it is the same grant', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await expect(
            call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant }),
        ).resolves.toEqual({
            workspaceId: WS,
            workspaceKeyVersion: 1,
        });
    });

    test('is refused when it opens to another key', async () => {
        const { call, grant, root } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const other = await createWorkspaceGrant(root, USER, WS, 1);
        await expect(
            call('driveOpenWorkspace', {
                userId: USER,
                workspaceId: other.workspaceId,
                grant: other,
            }),
        ).rejects.toThrow(/isn’t the one this browser opened/);
    });

    test('is refused when it is sealed for another workspace than the one asked for', async () => {
        const { call, root } = await unlockedSession();
        const OTHER = '33333333-3333-4333-8333-333333333333';
        const theirs = await createWorkspaceGrant(root, USER, OTHER, 1);
        await expect(
            call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant: theirs }),
        ).rejects.toThrow(/belongs to another drive/);
        // Nor does it open under that name with the id rewritten: the id is sealed into it.
        await expect(
            call('driveOpenWorkspace', {
                userId: USER,
                workspaceId: WS,
                grant: { ...theirs, workspaceId: WS },
            }),
        ).rejects.toThrow();
    });

    test('is refused when it is damaged', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const bytes = decode(grant.encryptedKey);
        bytes[0]! ^= 1;
        await expect(
            call('driveOpenWorkspace', {
                userId: USER,
                workspaceId: WS,
                grant: { ...grant, encryptedKey: encode(bytes) },
            }),
        ).rejects.toThrow();
    });
});

describe('a new link password', () => {
    const LINK = '44444444-4444-4444-8444-444444444444';

    test('is refused by the worker when it is under eight characters with its accents composed', async () => {
        const { call, grant } = await unlockedSession();
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
            ],
        });
        const on = { workspaceId: WS, nodeId: A, keyEpoch: 1, linkId: LINK };
        // Eight code points as typed (e and a combining accent), four characters.
        const short = '\u00e9'.repeat(4).normalize('NFD');
        const long = '\u00e9'.repeat(8).normalize('NFD');

        await expect(call('driveSealLink', { ...on, password: short })).rejects.toThrow(
            'at least 8',
        );
        const { secretEnvelope } = (await call('driveSealLink', { ...on, password: long })) as {
            secretEnvelope: string;
        };
        await expect(
            call('driveResealLink', { ...on, secretEnvelope, password: short }),
        ).rejects.toThrow('at least 8');
        // A longer one, and taking the password off, still go through.
        await call('driveResealLink', { ...on, secretEnvelope, password: long });
        await call('driveResealLink', { ...on, secretEnvelope, password: null });
    });
});
