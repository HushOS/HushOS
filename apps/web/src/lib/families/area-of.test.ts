import 'fake-indexeddb/auto';
import type { NodeView } from '@hushos/drive/api';
import { createIndexedDbMirror } from '@hushos/drive/client';
import { afterEach, expect, test, vi } from 'vitest';
import type { AreaState } from '@/lib/groups/sync';
import { AREA, AREA_2, GROUP, USER, harness } from '@/lib/groups/test-harness';

/*
 * Which family folder holds the one at this address, after a reload: the page shows nothing until
 * it is known, and asking the server costs a listing of the whole folder, however long. This
 * device's copy answers first, and only for a folder whose key the family's check opened here:
 * nothing of one this person may no longer read comes from the disk.
 */
const { ctx } = vi.hoisted(() => ({ ctx: { current: null as unknown } }));
vi.mock('@/lib/groups/client', () => ({
    groupContext: () => ctx.current,
    provideRotations: () => {},
}));
const { driveApi } = await import('@/lib/drive/drive-api');
const { AREA_MIRROR_PREFIX } = await import('@/lib/groups/store');
const { areaOf, pruneAreas } = await import('./spaces');
ctx.current = harness().ctx;

const FOLDER = 'd1d1d1d1-0000-4000-8000-000000000001';
const state = (workspaceId: string, opened: boolean) =>
    ({
        workspaceId,
        name: 'Photos',
        opened: opened ? {} : null,
        view: {
            root: { id: `root-${workspaceId}` },
            rotation: null,
            changeSeq: 1,
            workspaceKeyVersion: 1,
        },
    }) as unknown as AreaState;
/* The folder in this device's copy of one of the family's folders. */
async function kept(workspaceId: string) {
    const node = { id: FOLDER, workspaceId, parentId: `root-${workspaceId}`, changeSeq: 1 };
    await createIndexedDbMirror(AREA_MIRROR_PREFIX + workspaceId).apply(
        workspaceId,
        0,
        [{ kind: 'node', changeSeq: 1, node: node as unknown as NodeView }],
        1,
    );
}

afterEach(() => {
    vi.restoreAllMocks();
    pruneAreas(GROUP, []);
});

test('the family folder whose copy on this device holds it, with no listing asked for', async () => {
    await kept(AREA_2);
    const open = vi.spyOn(driveApi, 'workspace').mockRejectedValue(new Error('asked'));
    const list = vi.spyOn(driveApi, 'children').mockRejectedValue(new Error('asked'));
    const states = [state(AREA, true), state(AREA_2, true)];
    expect(await areaOf(USER, GROUP, states, FOLDER, () => {})).toBe(AREA_2);
    expect(open).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
});

test('never a copy of a folder whose key the family’s check did not open', async () => {
    await kept(AREA_2);
    expect(await areaOf(USER, GROUP, [state(AREA_2, false)], FOLDER, () => {})).toBeNull();
});
