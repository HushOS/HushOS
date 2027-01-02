import type { DriveNode } from '@hushos/drive/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * A thumbnail is decrypted bytes: it lives in memory until the account locks or signs out. One
 * whose fetch was still out at that moment must not be kept once it comes back, when nothing is
 * left to drop it.
 */

const worker = vi.hoisted(() => ({
    fetch: (_input?: unknown): Promise<unknown> => Promise.resolve(),
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { rpc: (_operation: string, input: unknown) => worker.fetch(input) },
}));
vi.mock('@/lib/drive/drive-api', () => ({
    driveApi: {
        thumbnailUrls: async (_workspace: string, ids: string[]) => ({
            urls: ids.map((versionId) =>
                versionId.startsWith('cut')
                    ? {
                          versionId,
                          pieces: [
                              { url: `https://store.test/${versionId}`, from: '0', bytes: '9' },
                          ],
                      }
                    : { versionId, url: `https://store.test/${versionId}` },
            ),
        }),
    },
}));
// Only what a file's own preview is, for rendering one before an upload: it brings the whole Drive client.
vi.mock('@/lib/viewers/previews', () => ({ previewKind: () => 'image' }));
const { forgetThumbnails, requestThumbnail, thumbnailBytes } = await import('./thumbnails');

const photo = (version: string, workspaceId = 'ws', contentKeyEnvelope = 'sealed') =>
    ({
        id: `node-${version}`,
        workspaceId,
        kind: 'file',
        currentVersion: { id: version, contentNonce: 'n', contentKeyEnvelope },
        content: { plaintextSize: 10, thumbnailBytes: 5 },
    }) as unknown as DriveNode;

/* The decoded pictures held: every blob URL made and not yet let go of. */
const pictures = new Set<string>();
beforeEach(() => {
    let made = 0;
    URL.createObjectURL = () => {
        pictures.add(`blob:${++made}`);
        return `blob:${made}`;
    };
    URL.revokeObjectURL = (url) => void pictures.delete(url);
});
afterEach(() => pictures.clear());

/* Asks for a picture whose decryption is held in the worker; `land` lets it come back. */
async function onItsWay(version: string, workspaceId?: string) {
    let land!: (result: unknown) => void;
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    const answer = new Promise((resolve) => (land = resolve));
    worker.fetch = () => {
        asked();
        return answer;
    };
    requestThumbnail(photo(version, workspaceId));
    await reached;
    return async () => {
        land({ plaintext: new Uint8Array([1, 2, 3]) });
        // The batch that asked ends before the next one's answer is in.
        await onceKept(`${version}-after`);
    };
}

/* Another picture asked for and kept, start to end. */
async function onceKept(version: string) {
    worker.fetch = async () => ({ plaintext: new Uint8Array([4]) });
    const before = pictures.size;
    requestThumbnail(photo(version));
    await vi.waitFor(() => expect(pictures.size).toBeGreaterThan(before));
}

test('a picture that comes back after a lock or a sign-out is not kept', async () => {
    const land = await onItsWay('v1');
    forgetThumbnails();
    await land();
    // Only the one asked for since.
    expect(pictures.size).toBe(1);
    forgetThumbnails();
    expect(pictures.size).toBe(0);
});

test('a family folder’s picture that comes back once the folder was let go of is not kept, and one’s own on its way then is', async () => {
    const theirs = await onItsWay('family-photo', 'family');
    forgetThumbnails('family');
    await theirs();
    expect(pictures.size).toBe(1);
    const own = await onItsWay('own-photo', 'own');
    forgetThumbnails('family');
    await own();
    // The two asked for since, and the one that was one's own.
    expect(pictures.size).toBe(3);
    // Nor does one folder's forget take a picture already kept for another.
    forgetThumbnails('family');
    expect(pictures.size).toBe(3);
    forgetThumbnails();
    expect(pictures.size).toBe(0);
});

test('a picture that didn’t open is asked for again only once its row brings another key', async () => {
    let asked = 0;
    worker.fetch = async () => {
        asked++;
        throw new Error('Sealed under the key from before.');
    };
    requestThumbnail(photo('behind'));
    await vi.waitFor(() => expect(asked).toBe(1));
    await onceKept('another');
    // Every draw of the row asks: the key it failed with isn't tried again, though it would open now.
    requestThumbnail(photo('behind'));
    await onceKept('one-more');
    expect(pictures.size).toBe(2);
    requestThumbnail(photo('behind', 'ws', 'sealed again'));
    await vi.waitFor(() => expect(pictures.size).toBe(3));
    forgetThumbnails();
});

/* Fails if a row that moves on by one photo fetches the whole of it again, or a picture nobody shows is held. */
test('a picture on its way isn’t asked for again, unless its row brings another key: then only that one is kept', async () => {
    const answers: ((opened: boolean) => void)[] = [];
    worker.fetch = () =>
        new Promise((resolve, reject) =>
            answers.push((opened) =>
                opened ? resolve({ plaintext: new Uint8Array([1]) }) : reject(new Error('Behind.')),
            ),
        );
    const batchAsked = () => new Promise((resolve) => setTimeout(resolve, 60));
    for (const version of ['slow-1', 'slow-2']) requestThumbnail(photo(version));
    await batchAsked();
    for (const version of ['slow-1', 'slow-2', 'slow-3']) requestThumbnail(photo(version));
    await batchAsked();
    expect(answers).toHaveLength(3);
    requestThumbnail(photo('slow-1', 'ws', 'sealed again'));
    await batchAsked();
    expect(answers).toHaveLength(4);
    // The new key's opens, and the old one's comes to nothing after it.
    answers[3]!(true);
    await vi.waitFor(() => expect(pictures.size).toBe(1));
    for (const answer of answers.slice(0, 3)) answer(true);
    await vi.waitFor(() => expect(pictures.size).toBe(3));
    await batchAsked();
    expect(pictures.size).toBe(3);
    // Here now, and asked for no more.
    requestThumbnail(photo('slow-2'));
    await batchAsked();
    expect(answers).toHaveLength(4);
    forgetThumbnails();
    expect(pictures.size).toBe(0);
});

/* Fails if a picture let go of on its way is never asked for again, or comes twice. */
test('a picture that was on its way at a lock is asked for afresh, and held once', async () => {
    const land = await onItsWay('again');
    forgetThumbnails();
    let asked = 0;
    worker.fetch = async () => {
        asked++;
        return { plaintext: new Uint8Array([2]) };
    };
    requestThumbnail(photo('again'));
    await vi.waitFor(() => expect(pictures.size).toBe(1));
    expect(asked).toBe(1);
    await land();
    // With the one asked for since.
    expect(pictures.size).toBe(2);
    forgetThumbnails();
    expect(pictures.size).toBe(0);
});

test('a file’s picture is read where the server says the file is, in pieces or not', async () => {
    const asked: unknown[] = [];
    worker.fetch = async (input) => {
        asked.push(input);
        return { plaintext: new Uint8Array([4]) };
    };
    const pieces = [{ url: 'https://store.test/cut-1', from: '0', bytes: '9' }];
    requestThumbnail(photo('cut-1'));
    await vi.waitFor(() => expect(pictures.size).toBe(1));
    expect(await thumbnailBytes(photo('cut-1'))).toEqual(new Uint8Array([4]));
    expect(await thumbnailBytes(photo('whole-1'))).toEqual(new Uint8Array([4]));
    expect(asked).toEqual([
        expect.objectContaining({ pieces }),
        expect.objectContaining({ pieces }),
        expect.objectContaining({ url: 'https://store.test/whole-1' }),
    ]);
});
