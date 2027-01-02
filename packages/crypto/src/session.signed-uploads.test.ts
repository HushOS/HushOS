import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity, type IdentityEnvelopeV2 } from './account/identity';
import { upgradeToV3 } from './account/identity-v3';
import { CHUNK_SIZE, chunkCount, CONTENT_SUITE, SIGNED_CONTENT_SUITE } from './drive/drive';
import { chunkHash, contentRoot } from './drive/content-root';
import { createWorkspaceGrant } from './drive/workspace';
import { decode, encode } from './primitives/keys';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from './session';
import { concat } from './testing';

/*
 * Files in suite 4 as a device of their writer uploads them: what goes to the store is what was hashed and signed, by a
 * session that sealed all of it or only the rest.
 */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [USER, WS, FILE, VERSION, OBJECT] = [1, 2, 4, 5, 6].map(uuid) as [
    string,
    string,
    string,
    string,
    string,
];
const WEBP = new Uint8Array(1200).fill(7);
const SIZE = 2 * CHUNK_SIZE + 5000;
const file = (change = 0) => {
    const bytes = Uint8Array.from({ length: SIZE }, (_, at) => (at * 31) & 0xff);
    bytes[CHUNK_SIZE + 9]! ^= change;
    return new Blob([bytes]);
};

/* What the store was sent, by address, and with which headers. */
const store = new Map<string, { bytes: Uint8Array; headers: Record<string, string> }>();
beforeEach(() => {
    store.clear();
    vi.stubGlobal(
        'XMLHttpRequest',
        class {
            upload = {};
            status = 200;
            onload?: () => void;
            private url = '';
            private headers: Record<string, string> = {};
            open = (_: string, url: string) => void (this.url = url);
            setRequestHeader = (name: string, value: string) => void (this.headers[name] = value);
            getResponseHeader = () => '"etag"';
            abort() {}
            send(body: Uint8Array) {
                store.set(this.url, { bytes: body.slice(), headers: this.headers });
                queueMicrotask(() => this.onload?.());
            }
        },
    );
});
afterEach(() => void vi.unstubAllGlobals());

/* One account on version 3 keys (or 2), whose devices each have a file's row open. */
async function account(version: 2 | 3 = 3) {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const grant = await createWorkspaceGrant(root, USER, WS, 1);
    const old = (await createIdentity(root, USER)) as IdentityEnvelopeV2;
    const identity = version === 3 ? (await upgradeToV3(root, USER, old)).identity : old;
    let made: CryptoResults['driveCreateNodes']['nodes'][number] | undefined;
    const row = { id: FILE, parentId: WS, parentKeyEpoch: 1, keyEpoch: 1 };
    return async () => {
        const deviceKey = await createDeviceKey();
        const session = createCryptoSession();
        let id = 0;
        const call = <K extends keyof CryptoRequests>(operation: K, input: CryptoRequests[K]) =>
            session.handle({ id: ++id, operation, input } as Parameters<
                typeof session.handle
            >[0]) as Promise<CryptoResults[K]>;
        const of = { userId: USER, keyVersion: 1, credentialVersion: 1, deviceKeyId: 'device' };
        await call('restore', {
            deviceKey,
            bundle: await rememberAccountKey(root, deviceKey, of),
        });
        await call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant });
        await call('identityOpen', { userId: USER, identity });
        const metadata = { name: 'a', mime: null, size: null, modified: null };
        if (made)
            await call('driveOpenNodes', {
                workspaceId: WS,
                nodes: [{ ...row, metadataVersion: 1, ...made }],
            });
        else
            [made] = (
                await call('driveCreateNodes', {
                    workspaceId: WS,
                    nodes: [{ ...row, kind: 'file', metadata }],
                })
            ).nodes;
        return call;
    };
}
type Call = Awaited<ReturnType<Awaited<ReturnType<typeof account>>>>;
const at = { workspaceId: WS, nodeId: FILE, versionId: VERSION, objectId: OBJECT };
const prepare = (call: Call) =>
    call('driveUploadPrepare', {
        ...at,
        keyEpoch: 1,
        plaintextSize: SIZE,
        thumbnail: WEBP,
        contentSuite: SIGNED_CONTENT_SUITE,
    });
type Prepared = Awaited<ReturnType<typeof prepare>>;
const reopen = (call: Call, prepared: Prepared, hashes: (string | null)[]) =>
    call('driveUploadReopen', {
        ...at,
        contentSuite: prepared.contentSuite,
        contentKeyEnvelope: prepared.contentKeyEnvelope,
        contentNonce: prepared.contentNonce,
        plaintextSize: SIZE,
        thumbnail: prepared.thumbnail,
        hashes,
    });
const seal = async (call: Call, index: number, of = file()) =>
    (await call('driveUploadEncrypt', { objectId: OBJECT, file: of, index })).digest;
const send = (call: Call, index: number, headers?: { name: string; value: string }[]) =>
    call('driveUploadSend', { objectId: OBJECT, index, url: `part/${index}`, headers });
const sign = (call: Call) => call('driveUploadSign', { workspaceId: WS, objectId: OBJECT });

test('a file is sealed by one session and finished by another, and reads as its writer’s', async () => {
    const device = await account();
    const first = await device();
    const prepared = await prepare(first);
    expect(prepared).toMatchObject({ contentSuite: 4, chunkCount: 3, versionSignature: null });
    const hashes = [await seal(first, 0), await seal(first, 2)];
    await send(first, 0);
    // Nothing says what the second part is yet.
    await expect(sign(first)).rejects.toThrow('This upload isn’t finished.');

    const second = await device();
    await reopen(second, prepared, [hashes[0]!, null, hashes[1]!]);
    const all = [hashes[0]!, await seal(second, 1), await seal(second, 2)];
    expect(all[2]).toBe(hashes[1]);
    const { versionSignature } = await sign(second);
    for (const index of [1, 2]) await send(second, index);

    const parts = [0, 1, 2].map((index) => store.get(`part/${index}`)!.bytes);
    for (const [index, part] of parts.entries())
        expect(encode(await chunkHash(part))).toBe(all[index]);
    const object = concat(...parts);
    expect(object.length).toBe(prepared.ciphertextSize);

    // To anybody who has the row, by the signature as the server was sent it.
    const reader = await device();
    const list = concat(...all.map((hash) => decode(hash)));
    const nonce = decode(prepared.contentNonce);
    const root = await contentRoot(
        { objectId: OBJECT, contentNonce: nonce, objectBytes: object.length },
        list,
    );
    const sent = await second('driveSignatures', { signatures: [versionSignature] });
    if (sent.tooOld) throw new Error('It was made just now.');
    const version = {
        id: VERSION,
        objectId: OBJECT,
        contentSuite: 4,
        contentRoot: root,
        contentKeyEnvelope: prepared.contentKeyEnvelope,
        plaintextSize: null,
    };
    const verdict = async (contentRoot: string) => {
        const { nodes } = await reader('driveVerify', {
            workspaceId: WS,
            signers: {},
            halves: sent.halves ?? undefined,
            nodes: [
                {
                    id: FILE,
                    kind: 'file',
                    metadataVersion: 1,
                    metadataEnvelope: encode(new Uint8Array(80)),
                    metadataSigner: null,
                    metadataSignature: null,
                    versions: [
                        { ...version, contentRoot, signer: USER, signature: sent.signatures[0]! },
                    ],
                },
            ],
        });
        return nodes[0]!.versions[0]!.integrity;
    };
    expect(await verdict(root)).toBe('verified');
    expect(await verdict(encode(new Uint8Array(32)))).not.toBe('verified');

    vi.stubGlobal('fetch', async (_: string, { headers }: { headers: { Range: string } }) => {
        const [from, to] = headers.Range.slice(6).split('-').map(Number) as [number, number];
        return new Response(object.slice(from, to + 1), { status: 206 });
    });
    const address = { pieces: [{ url: 'x', from: '0', bytes: String(object.length) }] };
    const row = { workspaceId: WS, nodeId: FILE, version, contentNonce: prepared.contentNonce };
    await reader('driveDownloadOpen', { reader: 'r', ...row, hashes: encode(list) });
    const read: Uint8Array[] = [];
    for (let index = 0; index < chunkCount(SIZE); index++) {
        const got = await reader('driveDownloadChunk', { reader: 'r', index, ...address });
        read.push((got as { plaintext: Uint8Array }).plaintext);
    }
    expect(Buffer.from(concat(...read)).equals(Buffer.from(await file().arrayBuffer()))).toBe(true);
    expect(await reader('driveThumbnailFetch', { ...row, ...address })).toEqual({
        plaintext: WEBP,
    });
}, 60_000);

test('a file that changed since is never sealed a second time under the same key', async () => {
    const device = await account();
    const first = await device();
    const prepared = await prepare(first);
    const hash = await seal(first, 1);
    const second = await device();
    await reopen(second, prepared, [null, hash, null]);
    expect(await seal(second, 1, file(1))).not.toBe(hash);
    await expect(send(second, 1)).rejects.toThrow();
    expect(store.size).toBe(0);
    // What it was before still goes on.
    expect(await seal(second, 1)).toBe(hash);
    expect(await send(second, 1)).toMatchObject({ ok: true });
}, 60_000);

test('a thumbnail that changed on the device since is never sent with the file', async () => {
    const device = await account();
    const prepared = await prepare(await device());
    const thumbnail = Uint8Array.from(prepared.thumbnail!);
    thumbnail[40]! ^= 1;
    const second = await device();
    await expect(reopen(second, { ...prepared, thumbnail }, [])).rejects.toThrow(
        'This upload cannot be resumed on this device.',
    );
});

test('a part whose address never came isn’t held on to', async () => {
    const call = await (await account())();
    await prepare(call);
    await seal(call, 0);
    await seal(call, 1);
    await call('driveUploadCancel', { objectId: OBJECT, index: 0 });
    await expect(send(call, 0)).rejects.toThrow('This chunk was not encrypted yet.');
    await send(call, 1);
    await seal(call, 0);
    await send(call, 0);
    expect(store.size).toBe(2);
});

test('a part goes with the headers its address came with, and with no others', async () => {
    const call = await (await account())();
    await prepare(call);
    await seal(call, 2);
    for (const name of ['x-amz-acl', 'Content-Type', 'X-Amz-Checksum-Sha256'])
        await expect(send(call, 2, [{ name, value: 'x' }])).rejects.toThrow(
            'something this app can’t read',
        );
    const headers = { 'x-amz-checksum-sha256': 'one', 'content-md5': 'two' };
    await send(
        call,
        2,
        Object.entries(headers).map(([name, value]) => ({ name, value })),
    );
    expect(store.get('part/2')!.headers).toMatchObject(headers);
});

describe('whoever can’t sign a file’s parts', () => {
    test('uploads it as before', async () => {
        const call = await (await account(2))();
        const prepared = await prepare(call);
        expect(prepared.contentSuite).toBe(CONTENT_SUITE);
        expect(prepared.versionSignature).toEqual(expect.any(String));
        await seal(call, 0);
        await expect(sign(call)).rejects.toThrow('no longer prepared');
    });
});

describe('what the server says it published', () => {
    const EMPTY = { ...at, versionId: uuid(7), objectId: uuid(8) };
    /* A file of 9 bytes, as its row is served once it is published. */
    async function published() {
        const device = await account();
        const call = await device();
        const { contentKeyEnvelope, contentNonce, contentSuite, ciphertextSize } = await call(
            'driveUploadPrepare',
            { ...EMPTY, keyEpoch: 1, plaintextSize: 9, contentSuite: SIGNED_CONTENT_SUITE },
        );
        const { objectId } = EMPTY;
        const { digest } = await call('driveUploadEncrypt', {
            objectId,
            file: new Blob(['nine here']),
            index: 0,
        });
        const { versionSignature } = await call('driveUploadSign', { workspaceId: WS, objectId });
        const sent = await call('driveSignatures', { signatures: [versionSignature] });
        if (sent.tooOld) throw new Error('It was made just now.');
        const of = {
            objectId,
            contentNonce: decode(contentNonce),
            objectBytes: ciphertextSize,
        };
        const row = {
            id: EMPTY.versionId,
            objectId,
            contentSuite,
            contentKeyEnvelope,
            contentRoot: await contentRoot(of, decode(digest)),
            signer: USER as string | null,
            signature: sent.signatures[0]!,
        };
        const landed = async (change: Partial<typeof row> = {}, keyEpoch = 1, size = 9) =>
            (
                await call('driveUploadLanded', {
                    workspaceId: WS,
                    nodeId: FILE,
                    keyEpoch,
                    version: { ...row, ...change },
                    plaintextSize: size,
                })
            ).well;
        return { landed, row };
    }

    test('is the file as it was sent, or it isn’t', async () => {
        const { landed, row } = await published();
        expect(await landed()).toBe(true);
        const other = encode(new Uint8Array(32).fill(3));
        expect(await landed({ contentRoot: other })).toBe(false);
        expect(await landed({ id: uuid(9) })).toBe(false);
        expect(await landed({ signer: null })).toBe(false);
        expect(await landed({ signer: uuid(3) })).toBe(false);
        const damaged = decode(row.contentKeyEnvelope);
        damaged[60]! ^= 1;
        expect(await landed({ contentKeyEnvelope: encode(damaged) })).toBe(false);
        expect(await landed({}, 1, 10)).toBe(false);
    });
    test('can’t be told under keys this device doesn’t have', async () => {
        const { landed, row } = await published();
        expect(await landed({}, 2)).toBeNull();
        // Signed with the account's keys of another version, which its head names.
        const signature = decode(row.signature);
        new DataView(signature.buffer, signature.byteOffset).setUint32(4, 9);
        expect(await landed({ signature: encode(signature) })).toBeNull();
    });
});
