import sodium from 'libsodium-wrappers';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity } from './account/identity';
import {
    CHUNK_SIZE,
    chunkCount,
    CONTENT_SUITE,
    contentLength,
    encryptChunk,
    encryptThumbnail,
    generateContentNonce,
    generateKey,
    openNodeKey,
    sealVersion,
} from './drive/drive';
import { READ_HEARTBEAT_MS, READ_SILENCE_MS } from './drive/store-read';
import { createWorkspaceGrant, openWorkspaceKey } from './drive/workspace';
import { decode, encode } from './primitives/keys';
import { createCryptoSession, type SessionHooks } from './session';

/*
 * Reads from the store (a file's chunks, thumbnails) leave the worker's queue while the store
 * answers. What must hold: nothing waits for the store, and what comes back late (after a lock,
 * another sign-in, a close) is opened for nobody.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const RELATIVE = '33333333-3333-4333-8333-333333333333';
const WS = '22222222-2222-4222-8222-222222222222';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FOLDER = uuid(1);
const FILE = uuid(2);
const PHOTOS = Array.from({ length: 20 }, (_, i) => uuid(100 + i));
const TEXT = new TextEncoder().encode('the file as it was written');
const WEBP = new Uint8Array(1200).fill(7);

type Request = {
    url: string;
    /* The range it asked for, of this object. */
    answer: (object: Uint8Array) => void;
    stream: Pushed;
    stopped: boolean;
};
type Pushed = { push: (bytes: Uint8Array) => void; end: () => void; drop: () => void };
/* A store that answers when told to, and hears an abort as a browser's fetch would. */
let store: Request[] = [];
const asked = (url: string) => store.filter((request) => request.url === url);

beforeEach(() => {
    store = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        const signal = init.signal!;
        const [start, end] = (init.headers as { Range: string }).Range.slice('bytes='.length)
            .split('-')
            .map(Number) as [number, number];
        return new Promise<Response>((resolve, reject) => {
            const gone = () => new DOMException('Aborted', 'AbortError');
            if (signal.aborted) return reject(gone());
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    let headed = false;
                    const head = () => {
                        if (!headed) resolve(new Response(body, { status: 206 }));
                        headed = true;
                    };
                    const stream = {
                        push: (bytes: Uint8Array) => (controller.enqueue(bytes.slice()), head()),
                        end: () => controller.close(),
                        drop: () => controller.error(new TypeError('network')),
                    };
                    const request: Request = {
                        url,
                        stream,
                        stopped: false,
                        answer: (object) => (
                            stream.push(object.slice(start, end + 1)),
                            stream.end()
                        ),
                    };
                    signal.addEventListener('abort', () => {
                        request.stopped = true;
                        reject(gone());
                        try {
                            controller.error(gone());
                        } catch {
                            // It had ended.
                        }
                    });
                    // `body` is assigned once this returns; nothing is answered before that.
                    store.push(request);
                },
            });
        });
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const rows = [FOLDER, FILE, ...PHOTOS];

/* A session with a folder open, a text file and twenty photos in it, sealed as an upload seals them. */
async function opened() {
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
        hooks?: SessionHooks,
    ) =>
        session.handle(
            { id: ++id, operation, input } as Parameters<typeof session.handle>[0],
            hooks,
        ) as Promise<Extract<Awaited<ReturnType<typeof session.handle>>, object>>;
    const unlock = async () => {
        await call('restore', { deviceKey, bundle });
        await call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant });
    };
    await unlock();
    const openRows = (which: string[]) =>
        call('driveOpenNodes', {
            workspaceId: WS,
            nodes: which.map((node) => {
                const { keyEnvelope, metadataEnvelope } = nodes[rows.indexOf(node)]!;
                return {
                    id: node,
                    parentId: node === FOLDER ? WS : FOLDER,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope,
                };
            }),
        });
    const signInAgain = () =>
        // All asked at once, so that nothing asked before finds a gap between them.
        Promise.all([
            call('restore', { deviceKey, bundle }),
            call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant }),
            openRows([FOLDER, FILE, PHOTOS[0]!]),
        ]);
    const identity = await createIdentity(root, USER);
    await call('identityOpen', { userId: USER, identity });
    const meta = (name: string) => ({ name, mime: null, size: null, modified: null });
    const { nodes } = (await call('driveCreateNodes', {
        workspaceId: WS,
        nodes: [
            {
                id: FOLDER,
                kind: 'folder',
                parentId: WS,
                parentKeyEpoch: 1,
                keyEpoch: 1,
                metadata: meta('Drive'),
            },
            ...[FILE, ...PHOTOS].map((node) => ({
                id: node,
                kind: 'file' as const,
                parentId: FOLDER,
                parentKeyEpoch: 1,
                keyEpoch: 1,
                metadata: meta(node),
            })),
        ],
    })) as { nodes: { keyEnvelope: string; metadataEnvelope: string }[] };
    const folderKey = await openNodeKey(
        decode(nodes[0]!.keyEnvelope, 72),
        await openWorkspaceKey(root, USER, grant),
        { workspaceId: WS, nodeId: FOLDER, parentId: WS, parentKeyEpoch: 1, keyEpoch: 1 },
    );
    /* The folder is shared with a relative, who signs in on this device with nobody having locked it. */
    const relativeRoot = crypto.getRandomValues(new Uint8Array(32));
    const relative = await createIdentity(relativeRoot, RELATIVE);
    const relativeBundle = await rememberAccountKey(relativeRoot, deviceKey, {
        userId: RELATIVE,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    const { shareEnvelope } = (await call('driveSealShare', {
        workspaceId: WS,
        nodeId: FOLDER,
        keyEpoch: 1,
        granterUserId: USER,
        granteeUserId: RELATIVE,
        granteePublicKey: relative.encryptionPublicKey,
        granteeKemPublicKey: relative.kem!.publicKey,
        granteeKeyVersion: relative.keyVersion,
    })) as { shareEnvelope: string };
    /* `started`: the moment the device becomes theirs. */
    const relativeSignsIn = (started?: () => void) =>
        Promise.all([
            call('restore', { deviceKey, bundle: relativeBundle }, { started }),
            call('identityOpen', { userId: RELATIVE, identity: relative }),
            call('driveOpenShare', {
                workspaceId: WS,
                nodeId: FOLDER,
                keyEpoch: 1,
                granterUserId: USER,
                granterKeyVersion: identity.keyVersion,
                granterSigningPublicKey: identity.signingPublicKey,
                granterMlDsaPublicKey: identity.mlDsa!.publicKey,
                granteeUserId: RELATIVE,
                shareEnvelope,
                prevShareEnvelope: null,
                prevKeyEpoch: null,
            }),
            openRows([FILE, PHOTOS[0]!]),
        ]);
    async function sealed(nodeId: string, at: number, plaintext: Uint8Array, webp?: Uint8Array) {
        const key = await openNodeKey(decode(nodes[at]!.keyEnvelope, 72), folderKey, {
            workspaceId: WS,
            nodeId,
            parentId: FOLDER,
            parentKeyEpoch: 1,
            keyEpoch: 1,
        });
        const contentKey = generateKey();
        const nonce = generateContentNonce();
        const thumbnailBytes = webp?.length ?? 0;
        const sizes = { suite: CONTENT_SUITE, plaintextSize: plaintext.length, thumbnailBytes };
        const object = { workspaceId: WS, objectId: nodeId, ...sizes };
        const length = contentLength(CONTENT_SUITE, plaintext.length, thumbnailBytes);
        const padded = new Uint8Array(length);
        padded.set(plaintext);
        const chunks: Uint8Array[] = [];
        for (let index = 0; index < chunkCount(length); index++)
            chunks.push(
                await encryptChunk(
                    padded.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
                    contentKey,
                    nonce,
                    { ...object, index, chunkCount: chunkCount(length) },
                ),
            );
        const envelope = await sealVersion(
            { contentKey, plaintextSize: plaintext.length, thumbnailBytes },
            key,
            { workspaceId: WS, nodeId, versionId: nodeId, objectId: nodeId, suite: CONTENT_SUITE },
        );
        const trailer = webp ? await encryptThumbnail(webp, contentKey, nonce, object) : null;
        return {
            /* Where the thumbnail begins, after the last chunk. */
            thumbnailAt: chunks.reduce((sum, each) => sum + each.length, 0),
            object: Uint8Array.from([...chunks.flatMap((each) => [...each]), ...(trailer ?? [])]),
            input: {
                workspaceId: WS,
                nodeId,
                version: {
                    id: nodeId,
                    objectId: nodeId,
                    contentKeyEnvelope: encode(envelope),
                    contentSuite: CONTENT_SUITE,
                    plaintextSize: null,
                },
                contentNonce: encode(nonce),
            },
        };
    }
    const file = await sealed(FILE, 1, TEXT);
    const photo = async (which: number) =>
        sealed(PHOTOS[which]!, which + 2, new Uint8Array(10), WEBP);
    const chunk = (index = 0, hooks?: SessionHooks) =>
        call(
            'driveDownloadChunk',
            { reader: 'viewer', url: `https://store/${index}`, index },
            hooks,
        );
    /* Asked of the folder's keys: it answers only when the queue is free. */
    const folderAnswers = () =>
        call('driveDraftSlot', { userId: USER, workspaceId: WS, nodeId: FILE });
    return {
        session,
        call,
        unlock,
        signInAgain,
        relativeSignsIn,
        file,
        photo,
        sealed,
        chunk,
        folderAnswers,
    };
}

describe('a read from the store', () => {
    test('holds up nothing: with thumbnails and a chunk out, the folder answers and a file opens', async () => {
        const { call, file, photo, chunk, folderAnswers } = await opened();
        const first = await photo(0);
        const thumbnail = call('driveThumbnailFetch', { ...first.input, url: 'https://store/t' });
        await vi.waitFor(() => expect(asked('https://store/t')).toHaveLength(1));
        await folderAnswers();
        await call('driveDownloadOpen', { reader: 'viewer', ...file.input });
        const text = chunk();
        await vi.waitFor(() => expect(asked('https://store/0')).toHaveLength(1));
        await folderAnswers();
        // The later one answers first, each with its own bytes.
        store[1]!.answer(file.object);
        await expect(text).resolves.toEqual({ ok: true, plaintext: TEXT, index: 0 });
        store[0]!.answer(first.object);
        await expect(thumbnail).resolves.toEqual({ plaintext: WEBP });
    });

    test('takes at most six thumbnails at a time, and all of them come', async () => {
        const { call, photo } = await opened();
        const photos = await Promise.all(PHOTOS.map((_, which) => photo(which)));
        const thumbnails = photos.map((each, which) =>
            call('driveThumbnailFetch', { ...each.input, url: `https://store/t${which}` }),
        );
        for (let done = 0; done < photos.length; done++) {
            const out = Math.min(done + 6, photos.length);
            await vi.waitFor(() => expect(store).toHaveLength(out));
            await new Promise((resolve) => setTimeout(resolve, 5));
            expect(store).toHaveLength(out);
            store[done]!.answer(photos[done]!.object);
            await expect(thumbnails[done]).resolves.toEqual({ plaintext: WEBP });
        }
    });

    test('keeps its place until it is opened: at most three chunks of a file wait in memory', async () => {
        const { call, file, chunk } = await opened();
        await call('driveDownloadOpen', { reader: 'viewer', ...file.input });
        // The queue is busy: a chunk of an upload whose bytes have not come yet.
        await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: FILE,
            keyEpoch: 1,
            versionId: uuid(50),
            objectId: uuid(51),
            plaintextSize: 5,
            thumbnail: null,
        });
        const chunks = Array.from({ length: 5 }, () => chunk());
        await vi.waitFor(() => expect(store).toHaveLength(3));
        let release = () => {};
        const gate = new Promise<void>((resolve) => (release = resolve));
        class Slow extends Blob {
            override slice() {
                const arrayBuffer = () => gate.then(() => new ArrayBuffer(5));
                return { arrayBuffer } as unknown as Blob;
            }
        }
        const busy = call('driveUploadEncrypt', {
            objectId: uuid(51),
            file: new Slow([new Uint8Array(5)]),
            index: 0,
        });
        for (const request of store) request.answer(file.object);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(store).toHaveLength(3);
        release();
        await busy;
        await vi.waitFor(() => expect(store).toHaveLength(5));
        for (const request of store.slice(3)) request.answer(file.object);
        for (const each of chunks) await expect(each).resolves.toMatchObject({ ok: true });
    });

    test('kept alive a byte at a time is given up all the same, and lets the next one go', async () => {
        const { call, photo } = await opened();
        const first = await photo(0);
        vi.useFakeTimers();
        const kept = Array.from({ length: 7 }, (_, which) =>
            call('driveThumbnailFetch', { ...first.input, url: `https://store/t${which}` }).then(
                () => 'shown',
                (error: Error) => error.message,
            ),
        );
        await vi.waitFor(() => expect(store).toHaveLength(6));
        const slow = store.slice();
        const begun = Date.now();
        while (store.length === 6 && Date.now() - begun < 10 * 60_000) {
            for (const [at, { stream, stopped }] of slow.entries())
                if (!stopped) stream.push(first.object.subarray(at, at + 1));
            await vi.advanceTimersByTimeAsync(READ_SILENCE_MS - 5000);
        }
        expect(store).toHaveLength(7);
        expect(Date.now() - begun).toBeLessThan(3 * 60_000);
        store[6]!.answer(first.object);
        await expect(kept[6]).resolves.toBe('shown');
        for (const each of kept.slice(0, 6)) await expect(each).resolves.toContain('timed out');
    });

    test('is stopped by a lock, and leaves alone what is signed in after it', async () => {
        const { session, call, unlock, file, photo, chunk, folderAnswers } = await opened();
        const first = await photo(0);
        await call('driveDownloadOpen', { reader: 'viewer', ...file.input });
        const progress = vi.fn();
        const text = chunk(0, { progress });
        const thumbnail = call('driveThumbnailFetch', { ...first.input, url: 'https://store/t' });
        await vi.waitFor(() => expect(store).toHaveLength(2));
        session.reset();
        await expect(text).rejects.toThrow('locked');
        await expect(thumbnail).rejects.toThrow('locked');
        expect(store.map((request) => request.stopped)).toEqual([true, true]);
        // Signed in again: what the old reads leave behind takes none of the new keys with it.
        await unlock();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await expect(folderAnswers()).resolves.toBeDefined();
    });

    test('is stopped as a lock begins, before the worker goes', async () => {
        const { session, call, file, photo, chunk } = await opened();
        const first = await photo(0);
        await call('driveDownloadOpen', { reader: 'viewer', ...file.input });
        const text = chunk();
        const thumbnail = call('driveThumbnailFetch', { ...first.input, url: 'https://store/t' });
        await vi.waitFor(() => expect(store).toHaveLength(2));
        session.lockBegins();
        expect(store.map((request) => request.stopped)).toEqual([true, true]);
        await expect(text).resolves.toMatchObject({ ok: false, retryable: false });
        await expect(thumbnail).rejects.toThrow('Cancelled');
    });

    /*
     * The narrowest case: every byte is in, and the session ends in the moment before the second
     * turn is taken. Whoever is there right after (the same person, or a relative the folder is
     * shared with, whose sign-in comes without a lock) has the folder open by the time that turn
     * comes, so the keys are all there, and only the turn's own check stands between them and what
     * the ended session asked for. The moment is a few microtasks wide: the end comes after each number of them.
     */
    test.each(['a sign-out and a sign-in', 'another account with the same folder', 'a lock'])(
        'overtaken by %s between its two turns, is not opened with the keys that are there',
        async (end) => {
            const opens = vi.spyOn(sodium, 'crypto_aead_xchacha20poly1305_ietf_decrypt');
            const pictures = () =>
                opens.mock.results.filter(
                    ({ value }) => value instanceof Uint8Array && Buffer.from(value).equals(WEBP),
                ).length;
            let overtaken = 0;
            let ahead = 0;
            for (let ticks = 0; ticks < 24; ticks++) {
                const { session, call, signInAgain, relativeSignsIn, photo } = await opened();
                const first = await photo(0);
                store = [];
                // Each turn begins by reading the wrapped key, which tells here when the second has.
                let turns = 0;
                const { contentKeyEnvelope, ...rest } = first.input.version;
                const version = {
                    ...rest,
                    get contentKeyEnvelope() {
                        turns++;
                        return contentKeyEnvelope;
                    },
                };
                const read = call('driveThumbnailFetch', {
                    ...first.input,
                    version,
                    url: 'https://store/t',
                });
                const settled = read.catch(() => null);
                await vi.waitFor(() => expect(store).toHaveLength(1));
                let before = pictures();
                const firstTurn = turns;
                store[0]!.answer(first.object);
                for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
                if (turns > firstTurn) {
                    // Its second turn had begun when the end came: that one is let finish.
                    ahead++;
                    await settled;
                    continue;
                }
                if (end === 'a lock') session.lockBegins();
                else if (end === 'a sign-out and a sign-in') {
                    session.reset();
                    await signInAgain();
                } else {
                    let turnsThen = firstTurn;
                    await relativeSignsIn(() => (turnsThen = turns));
                    await settled;
                    if (turnsThen > firstTurn) {
                        // Its second turn was already in the queue, before the device was theirs.
                        ahead++;
                        continue;
                    }
                    expect(pictures(), `opened ${ticks} microtasks after`).toBe(before);
                    // The folder's key is theirs too: the same picture opens for them, asked anew.
                    const own = call('driveThumbnailFetch', {
                        ...first.input,
                        url: 'https://store/own',
                    });
                    await vi.waitFor(() => expect(asked('https://store/own')).toHaveLength(1));
                    asked('https://store/own')[0]!.answer(first.object);
                    await expect(own).resolves.toEqual({ plaintext: WEBP });
                    opens.mockClear();
                    before = 0;
                }
                await expect(read).rejects.toThrow();
                await new Promise((resolve) => setTimeout(resolve, 5));
                expect(pictures(), `the end ${ticks} microtasks after the last byte`).toBe(before);
                overtaken++;
            }
            // Both sides of the moment were reached, so the moment itself was too.
            expect(overtaken).toBeGreaterThan(0);
            expect(ahead).toBeGreaterThan(0);
        },
    );

    test('ends when its reader closes, at once, and a new reader of that name gets its own', async () => {
        const { call, file, sealed, chunk } = await opened();
        await call('driveDownloadOpen', { reader: 'viewer', ...file.input });
        const text = chunk();
        await vi.waitFor(() => expect(store).toHaveLength(1));
        await expect(call('driveDownloadClose', { reader: 'viewer' })).resolves.toEqual({
            closed: true,
        });
        await expect(text).resolves.toMatchObject({ ok: false, retryable: false });
        expect(store[0]!.stopped).toBe(true);

        // All its bytes are here, and before their turn the reader closes and opens another file.
        await call('driveDownloadOpen', { reader: 'viewer', ...file.input });
        const late = chunk();
        await vi.waitFor(() => expect(store).toHaveLength(2));
        const other = await sealed(PHOTOS[0]!, 2, new TextEncoder().encode('another file'));
        const closing = call('driveDownloadClose', { reader: 'viewer' });
        const opening = call('driveDownloadOpen', { reader: 'viewer', ...other.input });
        store[1]!.answer(file.object);
        await Promise.all([closing, opening]);
        await expect(late).rejects.toThrow('Cancelled');
    });

    test('dropped part-way, or silent for a minute, may be tried again; the page hears it is alive', async () => {
        const { call, file, chunk } = await opened();
        await call('driveDownloadOpen', { reader: 'viewer', ...file.input });
        const dropped = chunk();
        await vi.waitFor(() => expect(store).toHaveLength(1));
        store[0]!.stream.push(file.object.subarray(0, 10));
        await new Promise((resolve) => setTimeout(resolve, 5));
        store[0]!.stream.drop();
        await expect(dropped).resolves.toMatchObject({ ok: false, retryable: true });

        vi.useFakeTimers();
        const started = vi.fn();
        const silent = chunk(0, { started });
        await vi.waitFor(() => expect(store).toHaveLength(2));
        // The page locks after sixty seconds without a word: it is told three times before that.
        await vi.advanceTimersByTimeAsync(READ_HEARTBEAT_MS * 2);
        expect(started).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(READ_SILENCE_MS - READ_HEARTBEAT_MS * 2);
        await expect(silent).resolves.toMatchObject({ ok: false, status: 0, retryable: true });
        expect(store[1]!.stopped).toBe(true);
        started.mockClear();
        await vi.advanceTimersByTimeAsync(READ_HEARTBEAT_MS * 2);
        expect(started).not.toHaveBeenCalled();
    });

    test('one changed byte, and nothing is shown', async () => {
        const { call, file, photo, chunk } = await opened();
        await call('driveDownloadOpen', { reader: 'viewer', ...file.input });
        const text = chunk();
        const first = await photo(0);
        const thumbnail = call('driveThumbnailFetch', { ...first.input, url: 'https://store/t' });
        await vi.waitFor(() => expect(store).toHaveLength(2));
        const changed = (bytes: Uint8Array, at: number) =>
            bytes.map((byte, which) => (which === at ? byte ^ 1 : byte));
        store[0]!.answer(changed(file.object, 3));
        store[1]!.answer(changed(first.object, first.thumbnailAt + 3));
        await expect(text).rejects.toThrow('could not be decrypted');
        await expect(thumbnail).rejects.toBeDefined();
    });
});
