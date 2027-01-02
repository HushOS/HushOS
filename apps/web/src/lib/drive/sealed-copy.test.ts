import type { DriveNode } from '@hushos/drive/client';
import { expect, test, vi } from 'vitest';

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

test('of a file in several pieces: one after the other, and its root beside its record', async () => {
    const parts = ['first ', 'second ', 'third'];
    vi.stubGlobal('fetch', async (url: string) => new Response(parts[Number(url.at(-1))]));
    const object = parts.join('');
    saved.urls = [
        {
            versionId: 'v',
            pieces: parts.map((_, at) => ({ url: `https://store/${at}`, from: '', bytes: '' })),
        },
    ];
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
            ciphertextSize: String(object.length),
        },
    } as unknown as DriveNode;
    await saveSealedCopy(node);
    const zip = Buffer.concat(saved.bytes).toString('latin1');
    expect(zip).toContain(object);
    expect(zip).toContain('"contentRoot": "the root"');
    vi.unstubAllGlobals();
});
