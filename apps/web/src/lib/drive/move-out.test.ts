import type { DriveNode } from '@hushos/drive/client';
import { beforeEach, expect, test, vi } from 'vitest';

/* What a member is told stays of a move out of a family folder, by who the server says may move what. */
const { checkMoveOut } = vi.hoisted(() => ({ checkMoveOut: vi.fn() }));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: { checkMoveOut } }));
const { staying, withTheirs } = await import('./move-out');

const item = (id: string, kind: 'file' | 'folder' = 'file') =>
    ({ id, kind, name: id, workspaceId: 'family' }) as DriveNode;
const files = (name: string, count: number) =>
    Array.from({ length: count }, (_, at) => item(`${name}-${at}`));
let inside: Record<string, DriveNode[]>;
const childrenOf = async ({ id }: DriveNode) => inside[id] ?? [];
let hers: Set<string>;
beforeEach(() => {
    inside = {};
    hers = new Set();
    checkMoveOut.mockReset().mockImplementation(async (_space: string, ids: string[]) => ({
        stays: ids.filter((id) => hers.has(id)),
    }));
});
const stays = async (nodes: DriveNode[], picked = nodes) => [
    ...(await staying(withTheirs(nodes, picked), childrenOf)),
];

test('a folder stays whole for one file deep inside it, and what was picked beside it goes', async () => {
    inside = {
        plans: [item('his-1'), item('drafts', 'folder')],
        drafts: [item('hers'), item('his-2')],
        empty: [],
    };
    hers = new Set(['hers']);
    const picked = [item('plans', 'folder'), item('his-3'), item('empty', 'folder')];
    expect(await stays(picked)).toEqual(['plans']);
});

test('a Live Photo stays with its video', async () => {
    const [photo, video, other] = [item('photo'), item('video'), item('other')];
    hers = new Set(['video']);
    expect(await stays([photo, video, other], [photo, other])).toEqual(['photo']);
});

test('the whole folder is asked about, 200 at a time, and no more once it is known to stay', async () => {
    inside = { large: files('large', 450) };
    // The last one asked about.
    hers = new Set(['large-0']);
    expect(await stays([item('large', 'folder')])).toEqual(['large']);
    const asked = checkMoveOut.mock.calls.map(([, ids]) => ids);
    expect(asked.map((ids) => ids.length)).toEqual([200, 200, 50]);
    expect(new Set(asked.flat()).size).toBe(450);

    checkMoveOut.mockClear();
    hers = new Set(files('large', 450).map(({ id }) => id));
    expect(await stays([item('large', 'folder'), item('his')])).toEqual(['large']);
    expect(checkMoveOut.mock.calls.map(([, ids]) => ids.length)).toEqual([200, 1]);
});

test('what is known to stay stays, when a later answer doesn’t come', async () => {
    inside = { plans: [item('hers'), item('his')], large: files('large', 450) };
    hers = new Set(['hers']);
    checkMoveOut.mockImplementationOnce(async (_space: string, ids: string[]) => ({
        stays: ids.filter((id) => hers.has(id)),
    }));
    checkMoveOut.mockRejectedValue(new Error('Offline.'));
    expect(await stays([item('plans', 'folder'), item('large', 'folder')])).toEqual(['plans']);
});

test('two folders listed in each other are gone through once', async () => {
    inside = { a: [item('b', 'folder')], b: [item('a', 'folder'), item('hers')] };
    hers = new Set(['hers']);
    expect(await stays([item('a', 'folder')])).toEqual(['a']);
    expect(checkMoveOut.mock.calls.map(([, ids]) => ids)).toEqual([['hers']]);
});
