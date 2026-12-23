import type { DriveNode } from '@hushos/drive/client';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, expect, test, vi } from 'vitest';
import type * as drive from '@/lib/drive/drive';

/*
 * What a conversion signs its results with. The page can't tell which source a worker's bytes came
 * from, so a result may be signed only by sources its worker could read: a batch of a verified and
 * an unverified image must never save the unverified one's pixels under the verified one's mark.
 * The save run and the workers are stand-ins: each worker records the sources it was given and
 * hands back what its input asks for.
 */

const run = vi.hoisted(() => ({
    file: vi.fn(async (_result: { name: string; sources: { node: { id: string } }[] }) => ({})),
    cancel: vi.fn(async () => ({ message: 'Cancelled.', cleanup: 'deleted' })),
}));
vi.mock('@/lib/drive/runs/save-runs', () => ({
    startSaveRun: async () => run,
    RunStopped: class extends Error {},
    SaveRefused: class extends Error {},
}));
vi.mock('@hushos/drive/save-runs', () => ({ endRun: async () => true }));
vi.mock('@/components/drive/dialogs/storage-full-dialog', () => ({ openStorageFull: vi.fn() }));
/* Each source as it checks now, which is what a result is signed by, not what its row said. */
const NOW = vi.hoisted(() => ({ metadata: 'verified', version: 'retired-key' }));
const clientFor = vi.hoisted(() => () => ({
    checkNow: async (nodes: { id: string }[]) => new Map(nodes.map(({ id }) => [id, NOW])),
}));
vi.mock('@/lib/drive/drive', async (original) => ({
    ...(await original<typeof drive>()),
    nodeSize: () => 1000,
    clientFor,
}));
vi.mock('./vips-module', () => ({ vipsModule: async () => ({}) }));
const rows = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('@/lib/drive/runs/tool-run-rows', () => ({
    toolRunRows: {
        add: () => ({
            update: (patch: { line?: string }) => patch.line && rows.lines.push(patch.line),
        }),
    },
}));
// A source stands for its node, so a worker's sources say which images it could read.
vi.mock('@/lib/tools/sources', () => ({ driveSource: (node: { id: string }) => node.id }));
const workers = vi.hoisted(() => [] as { sources: string[]; names: string[] }[]);
vi.mock('@/lib/tools/run', () => ({
    ToolCancelled: class extends Error {},
    startToolRun: (options: {
        input: { names: string[] };
        sources: string[];
        onOutput: (output: unknown) => void;
    }) => {
        workers.push({ sources: options.sources, names: options.input.names });
        const result = Promise.resolve().then(() => {
            for (const name of options.input.names) {
                options.onOutput({
                    name: '\u0000thumbnail',
                    mime: 'image/webp',
                    bytes: new ArrayBuffer(0),
                    size: 0,
                    release: () => {},
                });
                options.onOutput({
                    name: name.replace(/\.jpg$/, '.png'),
                    mime: 'image/png',
                    bytes: new ArrayBuffer(4),
                    size: 4,
                    release: () => {},
                });
            }
            return {
                images: options.input.names.map(() => ({ width: 1, height: 1, resized: false })),
            };
        });
        return {
            result,
            cancel: () => {},
            getState: () => ({ status: 'running', done: 0, total: null }),
            subscribe: () => () => {},
        };
    },
}));

const folder = { id: 'f1', kind: 'folder', workspaceId: 'w1' } as unknown as DriveNode;
const image = (id: string) =>
    ({
        id,
        kind: 'file',
        name: `${id}.jpg`,
        parentId: 'f1',
        workspaceId: 'w1',
    }) as unknown as DriveNode;

beforeEach(() => {
    run.file.mockClear();
    rows.lines.length = 0;
    workers.length = 0;
});

test('each converted image is signed only by images its worker could read', async () => {
    const { convertImages } = await import('./convert');
    await convertImages(new QueryClient(), {
        folder,
        folderName: 'Photos',
        images: [image('verified'), image('unverified')],
        format: 'png',
        longest: null,
        strip: false,
    });
    expect(rows.lines.at(-1)).toBe('Saved in Photos');
    expect(run.file).toHaveBeenCalledTimes(2);
    for (const [call] of run.file.mock.calls) {
        const worker = workers.find((each) =>
            each.names.some((name) => name.replace(/\.jpg$/, '.png') === call.name),
        )!;
        // Signed by every source its worker was given: none of them can be left off.
        expect(call.sources.map((source) => source.node.id).sort()).toEqual(
            [...worker.sources].sort(),
        );
    }
    // And the verified image's result keeps its own mark: its worker never saw the other.
    const verified = run.file.mock.calls.find(([call]) => call.name === 'verified.png')![0];
    expect(verified.sources).toMatchObject([{ node: { id: 'verified', integrity: NOW } }]);
});
