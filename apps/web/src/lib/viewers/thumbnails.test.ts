import type { DriveNode } from '@hushos/drive/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * A thumbnail is decrypted bytes: it lives in memory until the account locks or signs out. One
 * whose fetch was still out at that moment must not be kept once it comes back, when nothing is
 * left to drop it.
 */

const worker = vi.hoisted(() => ({ fetch: (): Promise<unknown> => Promise.resolve() }));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { rpc: () => worker.fetch() } }));
vi.mock('@/lib/drive/drive-api', () => ({
    driveApi: {
        thumbnailUrls: async (_workspace: string, ids: string[]) => ({
            urls: ids.map((versionId) => ({ versionId, url: `https://store.test/${versionId}` })),
        }),
    },
}));
// Only what a file's own preview is, for rendering one before an upload: it brings the whole Drive client.
vi.mock('@/lib/viewers/previews', () => ({ previewKind: () => 'image' }));
const { forgetThumbnails, requestThumbnail } = await import('./thumbnails');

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
