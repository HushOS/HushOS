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

const photo = (version: string) =>
    ({
        id: `node-${version}`,
        workspaceId: 'ws',
        kind: 'file',
        currentVersion: { id: version, contentNonce: 'n' },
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
async function onItsWay(version: string) {
    let land!: (result: unknown) => void;
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    const answer = new Promise((resolve) => (land = resolve));
    worker.fetch = () => {
        asked();
        return answer;
    };
    requestThumbnail(photo(version));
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
