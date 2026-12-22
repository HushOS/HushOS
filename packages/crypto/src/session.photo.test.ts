import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity } from './account/identity';
import {
    CHUNK_SIZE,
    CONTENT_SUITE,
    openNodeKey,
    openVersion,
    type NodeMetadata,
} from './drive/drive';
import { openPhoto, sealPhoto, UNKNOWN_PHOTO, type OpenedPhoto } from './drive/photo';
import { createWorkspaceGrant, openWorkspaceKey } from './drive/workspace';
import { decode } from './primitives/keys';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from './session';

/*
 * The `photo` value in the worker, from the first byte read to another device's reading of it: what a
 * file says of itself is of the bytes that were encrypted, for that object alone, and a fingerprint is
 * this account's own only when this account made it.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const uuid = (c: string) =>
    `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const [TOP, FILE, VERSION, OBJECT, COPY, VERSION_2, OBJECT_2] = 'abcdef0'.split('').map(uuid) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
];
const { fingerprint: _, ...nothing } = UNKNOWN_PHOTO;
const details = {
    ...nothing,
    kind: 'picture',
    taken: { state: 'local', at: 1_718_390_520_000, offsetMinutes: 60 },
    place: { state: 'at', latitudeE6: 38_711_900, longitudeE6: -9_130_400 },
} as const;
const meta = (name: string, photo?: string): NodeMetadata => ({
    name,
    mime: null,
    size: null,
    modified: null,
    ...(photo && { attributes: { photo } }),
});

async function device(root = crypto.getRandomValues(new Uint8Array(32))) {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: USER,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    const session = createCryptoSession();
    let id = 0;
    const call = <K extends keyof CryptoRequests>(operation: K, input: CryptoRequests[K]) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<CryptoResults[K]>;
    await call('restore', { deviceKey, bundle });
    await call('identityOpen', { userId: USER, identity: await createIdentity(root, USER) });
    const grant = await createWorkspaceGrant(root, USER, WS, 1);
    await call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant });
    return { call, session, root, grant };
}

/* One new file from its first byte read to its last encrypted. */
async function uploaded(content: Uint8Array, sent = content) {
    const at = await device();
    const { call } = at;
    const [top] = (
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: TOP,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
            ],
        })
    ).nodes;
    const size = content.byteLength;
    const chunks = Math.max(1, Math.ceil(size / CHUNK_SIZE));
    for (let index = 0; index < chunks; index++)
        await call('driveUploadHash', {
            objectId: OBJECT,
            file: new Blob([content.slice()]),
            size,
            index,
        });
    const { photo } = await call('driveUploadPhoto', {
        workspaceId: WS,
        objectId: OBJECT,
        key: 'new',
        details,
    });
    const [file] = (
        await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: FILE,
                    kind: 'file',
                    parentId: TOP,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('a.heic', photo),
                },
            ],
        })
    ).nodes;
    const prepared = await call('driveUploadPrepare', {
        workspaceId: WS,
        nodeId: FILE,
        keyEpoch: 2,
        versionId: VERSION,
        objectId: OBJECT,
        plaintextSize: size,
        thumbnail: null,
    });
    const encrypt = (bytes: Uint8Array) =>
        Promise.all(
            Array.from({ length: prepared.chunkCount }, (_, index) =>
                call('driveUploadEncrypt', {
                    objectId: OBJECT,
                    file: new Blob([bytes.slice()]),
                    index,
                }),
            ),
        ).then((parts) => parts.map((part) => part.check));
    const version = {
        id: VERSION,
        objectId: OBJECT,
        contentKeyEnvelope: prepared.contentKeyEnvelope,
        contentSuite: CONTENT_SUITE,
        plaintextSize: null,
    };
    return {
        ...at,
        top: top!,
        file: file!,
        photo,
        prepared,
        version,
        encrypt,
        given: await encrypt(sent),
    };
}
type Uploaded = Awaited<ReturnType<typeof uploaded>>;
const open = async (
    { call }: Pick<Uploaded, 'call'>,
    photo: string,
    version: Uploaded['version'],
    nodeId = FILE,
) =>
    (await call('driveOpenPhotos', { workspaceId: WS, files: [{ nodeId, version, photo }] }))
        .photos[0]!;
/* The version's content key, by the raw primitives: what anyone who can write to the file holds. */
async function contentKeyOf({ root, grant, top, file, version }: Uploaded) {
    const workspaceKey = await openWorkspaceKey(root, USER, grant);
    const chain = { workspaceId: WS, parentKeyEpoch: 1 };
    const topKey = await openNodeKey(decode(top.keyEnvelope, 72), workspaceKey, {
        ...chain,
        nodeId: TOP,
        parentId: WS,
        keyEpoch: 1,
    });
    const fileKey = await openNodeKey(decode(file.keyEnvelope, 72), topKey, {
        ...chain,
        nodeId: FILE,
        parentId: TOP,
        keyEpoch: 2,
    });
    const { contentKey } = await openVersion(decode(version.contentKeyEnvelope, 84), fileKey, {
        workspaceId: WS,
        nodeId: FILE,
        versionId: VERSION,
        objectId: OBJECT,
        suite: CONTENT_SUITE,
    });
    return contentKey;
}
const bytesOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 13 + 5) & 0xff);

describe('a new file’s photo value', () => {
    test('names the SHA-256 of the bytes encrypted, chunk checks and all, as this account’s own', async () => {
        // Three chunks, whose padding fills the third: the padding is no part of the file.
        const content = bytesOf(2 * CHUNK_SIZE + 5);
        const up = await uploaded(content);
        expect(up.prepared.checks).toHaveLength(3);
        expect(up.given).toEqual(up.prepared.checks);
        expect(await open(up, up.photo, up.version)).toEqual({
            state: 'open',
            details: {
                ...details,
                fingerprint: createHash('sha256').update(content).digest('base64url'),
            },
            own: true,
        });
    }, 60_000);

    test('of a file of no bytes, and of one whose object is padded by a chunk of its own', async () => {
        const empty = await uploaded(new Uint8Array(0));
        expect(empty.given).toEqual(empty.prepared.checks);
        const opened = await open(empty, empty.photo, empty.version);
        expect(opened).toMatchObject({
            details: { fingerprint: createHash('sha256').digest('base64url') },
        });
        // 8 MiB and a little is padded past its second chunk at some size: every chunk of padding gives none.
        const exact = await uploaded(bytesOf(CHUNK_SIZE));
        expect(exact.given.slice(0, 1)).toEqual(exact.prepared.checks);
        expect(exact.given.slice(1).every((check) => check === null)).toBe(true);
    }, 60_000);

    test('tells a byte changed after it was hashed, in the chunk it is in', async () => {
        const content = bytesOf(2 * CHUNK_SIZE + 5);
        const changed = content.slice();
        changed[CHUNK_SIZE + 9]! ^= 1;
        const up = await uploaded(content, changed);
        expect(up.given.map((check, i) => check === up.prepared.checks![i])).toEqual([
            true,
            false,
            true,
        ]);
    }, 60_000);

    test('gives the same checks after a reload, from the keys the journal reopens', async () => {
        const up = await uploaded(bytesOf(40));
        await up.call('driveUploadForget', { objectId: OBJECT });
        await up.call('driveUploadReopen', {
            workspaceId: WS,
            nodeId: FILE,
            versionId: VERSION,
            objectId: OBJECT,
            contentSuite: CONTENT_SUITE,
            contentKeyEnvelope: up.version.contentKeyEnvelope,
            contentNonce: up.prepared.contentNonce,
            plaintextSize: 40,
            thumbnail: null,
        });
        expect(await up.encrypt(bytesOf(40))).toEqual(up.prepared.checks);
        // Keyed: the same file in another upload has others, so the journal confirms no guessed file.
        expect((await uploaded(bytesOf(40))).prepared.checks).not.toEqual(up.prepared.checks);
    });

    test('names no fingerprint for a file read only in part, or in no order', async () => {
        const { call } = await device();
        const file = new Blob([bytesOf(CHUNK_SIZE + 9)]);
        const input = { objectId: OBJECT, file, size: CHUNK_SIZE + 9 };
        expect(await call('driveUploadHash', { ...input, index: 0 })).toEqual({ hashed: false });
        await expect(call('driveUploadHash', { ...input, index: 2 })).rejects.toThrow();
        const prepared = await sealedAlone(call);
        expect(prepared.opened).toMatchObject({ details: { fingerprint: null }, own: true });
        expect(prepared.checks).toBeNull();
    });

    test('opens under the last content key made for it, never one a refused begin was given', async () => {
        const { call } = await device();
        const refused = await call('driveUploadPhoto', {
            workspaceId: WS,
            objectId: OBJECT,
            key: 'new',
            details,
        });
        const { opened, version } = await sealedAlone(call);
        expect(opened).toMatchObject({ state: 'open' });
        expect(await open({ call }, refused.photo, version)).toEqual({ state: 'unopened' });
    });
});

/* A folder and a file in it around whatever driveUploadHash was given, and its value opened. */
async function sealedAlone(call: Uploaded['call']) {
    const node = { parentKeyEpoch: 1 };
    const { photo } = await call('driveUploadPhoto', {
        workspaceId: WS,
        objectId: OBJECT,
        key: 'new',
        details,
    });
    await call('driveCreateNodes', {
        workspaceId: WS,
        nodes: [
            {
                ...node,
                id: TOP,
                kind: 'folder',
                parentId: WS,
                keyEpoch: 1,
                metadata: meta('Drive'),
            },
            { ...node, id: FILE, kind: 'file', parentId: TOP, keyEpoch: 2, metadata: meta('a') },
        ],
    });
    const { contentKeyEnvelope, checks } = await call('driveUploadPrepare', {
        workspaceId: WS,
        nodeId: FILE,
        keyEpoch: 2,
        versionId: VERSION,
        objectId: OBJECT,
        plaintextSize: CHUNK_SIZE + 9,
    });
    const version = {
        id: VERSION,
        objectId: OBJECT,
        contentKeyEnvelope,
        contentSuite: CONTENT_SUITE,
        plaintextSize: null,
    };
    return { opened: await open({ call }, photo, version), checks, version };
}

describe('the value once the file is there', () => {
    test('says nothing of a new version: one an older app, or a cleaning in place, leaves on the record', async () => {
        const up = await uploaded(bytesOf(40));
        const { contentKeyEnvelope } = await up.call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: FILE,
            keyEpoch: 2,
            versionId: VERSION_2,
            objectId: OBJECT_2,
            plaintextSize: 40,
        });
        const cleaned = { ...up.version, id: VERSION_2, objectId: OBJECT_2, contentKeyEnvelope };
        // The original's time and place are in it, and don't open for the bytes that are there now.
        expect(await open(up, up.photo, cleaned)).toEqual({ state: 'unopened' });
        // Nor is it any of the new version's own to say: the kind alone, once it is a file of its own.
        const held = await up.call('driveUploadPhoto', {
            workspaceId: WS,
            objectId: OBJECT_2,
            key: 'held',
            details: { ...nothing, kind: 'picture' },
        });
        expect(await open(up, held.photo, cleaned)).toEqual({
            state: 'open',
            details: { ...UNKNOWN_PHOTO, kind: 'picture' },
            own: true,
        });
        // One whose version can't be opened is null, and the others are still read.
        const damaged = { ...up.version, contentKeyEnvelope: cleaned.contentKeyEnvelope };
        const { photos } = await up.call('driveOpenPhotos', {
            workspaceId: WS,
            files: [damaged, up.version].map((version) => ({
                nodeId: FILE,
                version,
                photo: up.photo,
            })),
        });
        expect(photos).toEqual([null, expect.objectContaining({ state: 'open' })]);
    });

    test('still opens, as one’s own, on a copy in the same drive', async () => {
        const up = await uploaded(bytesOf(40));
        const copied = await up.call('driveCopyFile', {
            workspaceId: WS,
            signers: {},
            source: {
                nodeId: FILE,
                ...up.version,
                metadataVersion: 1,
                metadataEnvelope: up.file.metadataEnvelope,
                metadataSigner: USER,
                metadataSignature: up.file.metadataSignature,
                signer: USER,
                signature: up.prepared.versionSignature,
            },
            node: {
                id: COPY,
                parentId: TOP,
                parentKeyEpoch: 1,
                keyEpoch: 3,
                metadata: meta('a (copy).heic', up.photo),
            },
            versionId: VERSION_2,
        });
        const version = {
            ...up.version,
            id: VERSION_2,
            contentKeyEnvelope: copied.contentKeyEnvelope,
        };
        expect(await open(up, up.photo, version, COPY)).toMatchObject({ state: 'open', own: true });
    });

    test('planted by an editor stays worthless after the owner changes the keys and signs it', async () => {
        const up = await uploaded(bytesOf(40));
        const contentKey = await contentKeyOf(up);
        const ctx = { workspaceId: WS, objectId: OBJECT };
        // The hash of a photo the owner still has on the phone, which a backup would then skip. The
        // editor holds the content key and every id, and none of the owner's keys.
        const wanted = createHash('sha256').update('still on the phone').digest('base64url');
        const editor = { userId: USER, accountKey: crypto.getRandomValues(new Uint8Array(32)) };
        const planted = await sealPhoto(
            { ...UNKNOWN_PHOTO, fingerprint: wanted },
            contentKey,
            ctx,
            editor,
        );
        // On the record at its next version, signed by the owner outright: the most a key change could do.
        const record = await up.call('driveSealMetadata', {
            workspaceId: WS,
            nodeId: FILE,
            kind: 'file',
            keyEpoch: 2,
            metadataVersion: 2,
            metadata: meta('a.heic', planted),
        });
        const { nodes } = await up.call('driveRotateNodes', {
            workspaceId: WS,
            targetEpoch: 9,
            granterUserId: USER,
            signers: {},
            nodes: [
                {
                    id: FILE,
                    kind: 'file',
                    parentId: TOP,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    wrappedParentKeyEpoch: 1,
                    keyEnvelope: up.file.keyEnvelope,
                    metadataVersion: 2,
                    metadataEnvelope: record.metadataEnvelope,
                    metadataSigner: USER,
                    metadataSignature: record.metadataSignature,
                    versions: [
                        { ...up.version, signer: USER, signature: up.prepared.versionSignature },
                    ],
                    shares: [],
                    links: [],
                },
            ],
        });
        const [rotated] = nodes as Extract<(typeof nodes)[number], { metadataEnvelope: string }>[];
        expect(rotated).not.toHaveProperty('error');
        await up.call('driveRotateCommit', { workspaceId: WS, nodeIds: [FILE] });
        const served = await up.call('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: FILE,
                    parentId: TOP,
                    parentKeyEpoch: 1,
                    keyEpoch: 9,
                    keyEnvelope: rotated!.keyEnvelope,
                    metadataVersion: 2,
                    metadataEnvelope: rotated!.metadataEnvelope,
                },
            ],
        });
        const carried = served.nodes[0]!.metadata!.attributes!.photo!;
        expect(carried).toBe(planted);
        const version = {
            ...up.version,
            contentKeyEnvelope: rotated!.versions[0]!.contentKeyEnvelope,
        };
        const opened = (await open(up, carried, version)) as Extract<
            OpenedPhoto,
            { state: 'open' }
        >;
        expect(opened.details.fingerprint).toBe(wanted);
        expect(opened.own).toBe(false);
        // And the owner's own, through the same key change, still counts.
        expect(await open(up, up.photo, version)).toMatchObject({ state: 'open', own: true });
    }, 60_000);

    test('is no longer one’s own under new account keys, and still says the rest', async () => {
        const up = await uploaded(bytesOf(40));
        const contentKey = await contentKeyOf(up);
        const ctx = { workspaceId: WS, objectId: OBJECT };
        const after = { userId: USER, accountKey: crypto.getRandomValues(new Uint8Array(32)) };
        expect(await openPhoto(up.photo, contentKey, ctx, after)).toMatchObject({
            details,
            own: false,
        });
    });
});

/* A file hashed as it is encrypted (driveUploadPrepare's `hash`), for a record sealed when it is all in. */
describe('the value made once the bytes are sent', () => {
    const content = bytesOf(2 * CHUNK_SIZE + 5);
    async function sending() {
        const up = await uploaded(bytesOf(40));
        const prepared = await up.call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: FILE,
            keyEpoch: 2,
            versionId: VERSION_2,
            objectId: OBJECT_2,
            plaintextSize: content.byteLength,
            hash: true,
        });
        expect(prepared.checks).toBeNull();
        const { contentKeyEnvelope } = prepared;
        const version = { ...up.version, id: VERSION_2, objectId: OBJECT_2, contentKeyEnvelope };
        const send = (index: number, bytes = content) =>
            up.call('driveUploadEncrypt', {
                objectId: OBJECT_2,
                file: new Blob([bytes.slice()]),
                index,
            });
        const ended = async () => {
            const held = await up.call('driveUploadPhoto', {
                workspaceId: WS,
                objectId: OBJECT_2,
                key: 'held',
                details,
            });
            const opened = await open(up, held.photo, version);
            if (opened.state !== 'open') throw new Error('Not opened.');
            expect(held.hashed).toBe(opened.details.fingerprint !== null);
            return opened;
        };
        return { up, prepared, version, send, ended };
    }

    test('names the SHA-256 of the file, whatever order its chunks came in and however often', async () => {
        const { prepared, send, ended } = await sending();
        for (const index of [2, 0, 0, 2]) await send(index);
        // Not before all of it was encrypted: until then it is the hash of something else.
        expect((await ended()).details.fingerprint).toBeNull();
        for (let index = 0; index < prepared.chunkCount; index++) await send(index);
        const opened = await ended();
        expect(opened.own).toBe(true);
        expect(opened.details).toEqual({
            ...details,
            fingerprint: createHash('sha256').update(content).digest('base64url'),
        });
    }, 60_000);

    test('names none once a chunk encrypted again held other bytes, though the first ones come back', async () => {
        const changed = content.slice();
        changed[CHUNK_SIZE + 9]! ^= 1;
        const { send, ended } = await sending();
        for (const index of [0, 1, 2]) await send(index);
        await send(1, changed);
        expect((await ended()).details.fingerprint).toBeNull();
        for (const index of [0, 1, 2]) await send(index);
        expect((await ended()).details.fingerprint).toBeNull();
    }, 60_000);

    test('names none for an upload opened again part-way, whatever is still encrypted', async () => {
        const { up, prepared, version, send, ended } = await sending();
        await send(0);
        await up.call('driveUploadReopen', {
            workspaceId: WS,
            nodeId: FILE,
            versionId: VERSION_2,
            objectId: OBJECT_2,
            contentSuite: CONTENT_SUITE,
            contentKeyEnvelope: version.contentKeyEnvelope,
            contentNonce: prepared.contentNonce,
            plaintextSize: content.byteLength,
            thumbnail: null,
        });
        for (const index of [1, 2]) await send(index);
        expect((await ended()).details.fingerprint).toBeNull();
    }, 60_000);
});
