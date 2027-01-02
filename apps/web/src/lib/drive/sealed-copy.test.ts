import type { DriveNode } from '@hushos/drive/client';
import { CHUNK_SIZE, CHUNK_TAG_BYTES } from '@hushos/crypto/drive';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/* A sealed copy has each file's object as it was stored, in one piece however the server cut it. */
const saved = vi.hoisted(() => ({ bytes: [] as Uint8Array[], urls: [] as object[] }));
vi.mock('@/lib/drive/transfers/download-sinks', () => ({
    openSink: async () => ({
        write: async (bytes: Uint8Array) => void saved.bytes.push(bytes.slice()),
        close: async () => {},
        abort: async () => {},
    }),
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({}),
    fileNow: async (node: unknown) => node,
}));
vi.mock('@/lib/drive/drive-api', () => ({
    driveApi: { downloadUrls: async () => ({ urls: saved.urls, urlExpiresAt: '' }) },
}));
const { saveSealedCopy } = await import('./sealed-copy');

const SEALED = CHUNK_SIZE + CHUNK_TAG_BYTES;
/* A file of two chunks and a bit, in a piece each. */
const parts = [SEALED, SEALED, 5000].map((length, at) => new Uint8Array(length).fill(at + 1));
const total = parts.reduce((sum, part) => sum + part.length, 0);
const pieces = parts.map(({ length }, at) => ({
    url: `https://store/${at}`,
    from: String(at * SEALED),
    bytes: String(length),
}));
const node = {
    id: 'n',
    workspaceId: 'w',
    kind: 'file',
    name: 'film.mp4',
    currentVersion: {
        id: 'v',
        objectId: 'o',
        status: 'ready',
        objectStatus: 'ready',
        contentSuite: 4,
        contentRoot: 'the root',
        chunkCount: 3,
        ciphertextSize: String(total),
    },
} as unknown as DriveNode;
beforeEach(() => {
    saved.bytes = [];
    vi.stubGlobal('fetch', async (url: string) => new Response(parts[Number(url.at(-1))]));
    saved.urls = [{ versionId: 'v', pieces }];
});
afterEach(() => void vi.unstubAllGlobals());

test('of a file in several pieces: one after the other, and its root beside its record', async () => {
    await saveSealedCopy(node);
    const zip = Buffer.concat(saved.bytes);
    expect(zip.includes(Buffer.concat(parts))).toBe(true);
    expect(zip.includes('"contentRoot": "the root"')).toBe(true);
});

test('isn’t made of pieces that don’t come to the file, or of one that came short or long', async () => {
    const [first, second, third] = pieces as [object, object, object];
    for (const wrong of [[second, first, third], [first, second], [first, first, third], []]) {
        saved.urls = [{ versionId: 'v', pieces: wrong }];
        await expect(saveSealedCopy(node)).rejects.toThrow('this app can’t read');
    }
    // A row whose own sizes don't go together: three chunks can't be in so few bytes.
    const few = { ...pieces[0], bytes: '5000' };
    saved.urls = [{ versionId: 'v', pieces: [few] }];
    const version = { ...node.currentVersion!, ciphertextSize: '5000' };
    await expect(saveSealedCopy({ ...node, currentVersion: version })).rejects.toThrow(
        'this app can’t read',
    );
    saved.urls = [{ versionId: 'v', pieces }];
    for (const length of [SEALED - 1, SEALED + 1]) {
        vi.stubGlobal(
            'fetch',
            async (url: string) =>
                new Response(url.endsWith('1') ? new Uint8Array(length) : parts[0]),
        );
        await expect(saveSealedCopy(node)).rejects.toThrow('could not be read to its end');
    }
});
