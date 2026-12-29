import type { DriveNode } from '@hushos/drive/client';
import { RECORD_UNSURE } from '@hushos/drive/trust';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, expect, test, vi } from 'vitest';
import type * as drive from '@/lib/drive/drive';

/*
 * A tool started while who wrote its sources can't be checked says so and makes nothing: no save
 * run (so no record to clean up), and no worker reading a byte. Trying again is a click; a result
 * signed without the check would keep its warning, or a mark it didn't earn, for good.
 */
const started = vi.hoisted(() => ({
    runs: vi.fn(),
    workers: vi.fn(),
    lines: [] as string[],
    /* What the check says of every source; it can't run while there is nothing. */
    said: null as object | null,
}));
vi.mock('@/lib/drive/runs/save-runs', () => ({
    startSaveRun: started.runs,
    RunStopped: class extends Error {},
    SaveRefused: class extends Error {},
}));
vi.mock('@/lib/tools/run', () => ({
    startToolRun: started.workers,
    ToolCancelled: class extends Error {},
}));
vi.mock('@/lib/drive/runs/tool-run-rows', () => ({
    toolRunRows: {
        add: () => ({
            update: (patch: { line?: string }) => patch.line && started.lines.push(patch.line),
        }),
    },
}));
vi.mock('@/lib/viewers/pdf-assets', () => ({ pdfAssetFiles: async () => ({}) }));
vi.mock('@/components/drive/dialogs/storage-full-dialog', () => ({ openStorageFull: vi.fn() }));
vi.mock('@/lib/drive/drive', async (original) => ({
    ...(await original<typeof drive>()),
    nodeSize: () => 1000,
    clientFor: () => ({
        checkNow: async (nodes: DriveNode[]) => {
            if (!started.said) throw new Error(RECORD_UNSURE);
            return new Map(nodes.map(({ id }) => [id, started.said]));
        },
    }),
    folderQueryOptions: (id: string) => ({
        queryKey: ['folder', id],
        queryFn: async () => ({ folder, ancestors: [], children: [image] }),
    }),
}));

const folder = { id: 'f1', kind: 'folder', name: 'Work', workspaceId: 'w1' } as DriveNode;
const file = (name: string) =>
    ({
        id: name,
        kind: 'file',
        name,
        parentId: 'f1',
        workspaceId: 'w1',
        metadata: { mime: null, size: 1000, modified: null },
        currentVersion: { id: 'v1', objectStatus: 'present', plaintextSize: 1000 },
        updatedAt: '2026-12-01T00:00:00.000Z',
        metadataSignature: 'A'.repeat(102),
        integrity: { metadata: 'verified', version: 'verified' },
    }) as unknown as DriveNode;
const image = file('photo.jpg');
const [pdf, zip] = [file('report.pdf'), file('photos.zip')];
const queries = new QueryClient();
const beside = { folder, folderName: 'Work' };

beforeEach(() => {
    vi.clearAllMocks();
    started.lines = [];
    started.said = null;
});

const tools: [string, () => Promise<unknown>][] = [
    [
        'convert',
        async () =>
            (await import('@/lib/images/convert')).convertImages(queries, {
                ...beside,
                images: [image],
                format: 'png',
                longest: null,
                strip: false,
            }),
    ],
    [
        'images to PDF',
        async () =>
            (await import('@/lib/images-pdf/make')).makeImagesPdf(queries, {
                ...beside,
                name: 'photo.pdf',
                images: [image],
                size: 'fit',
                margin: false,
            } as never),
    ],
    [
        'edit pages',
        async () =>
            (await import('@/lib/pdf-tools/make')).savePdfPages(queries, {
                ...beside,
                sources: [pdf!],
                kind: 'files',
                outputs: [
                    { name: 'a.pdf', pages: [{ source: 0, page: 0, rotate: 0 }], thumbnail: null },
                ],
                sourcePages: [1],
            }),
    ],
    [
        'compress',
        async () => {
            // One file: no folder is listed.
            const pages = () => {
                throw new Error('listed');
            };
            const { walkSelection } = await import('@/lib/compress/selection');
            return (await import('@/lib/compress/make')).compressSelection(queries, {
                ...beside,
                name: 'photo.zip',
                walked: await walkSelection([image], pages),
            });
        },
    ],
    [
        'extract',
        async () =>
            (await import('@/lib/extract/make')).extractArchive(queries, {
                archive: zip!,
                folder,
                password: null,
            }),
    ],
    [
        'remove details',
        async () =>
            (await import('@/lib/images/clean-copy'))
                .cleanForSharing(queries, {
                    node: image,
                    mode: 'copy',
                    signal: new AbortController().signal,
                    startedFrom: 'v1',
                } as never)
                .catch((error: Error) => started.lines.push(error.message)),
    ],
];
test.each(tools)('%s makes nothing while its sources can’t be checked', async (_name, run) => {
    // Nor where it ran and couldn’t tell who wrote one signed in version 2.
    for (const said of [null, { metadata: 'untold', version: 'verified' }]) {
        started.said = said;
        started.lines = [];
        await run();
        expect(started.lines.at(-1)).toBe(RECORD_UNSURE);
        expect(started.runs).not.toHaveBeenCalled();
        expect(started.workers).not.toHaveBeenCalled();
    }
});
