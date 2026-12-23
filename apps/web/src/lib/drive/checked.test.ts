import type { DriveNode } from '@hushos/drive/client';
import { RECORD_UNSURE, sourcesSignatureForms, type ResultSource } from '@hushos/drive/trust';
import { beforeEach, expect, test, vi } from 'vitest';

/* What a tool's result is signed by: each source as it checks now, in its own workspace. */
const world = vi.hoisted(() => ({
    now: {} as Record<string, unknown>,
    asked: [] as { workspaceId: string; ids: string[] }[],
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: (workspaceId: string) => ({
        checkNow: async (nodes: DriveNode[]) => {
            world.asked.push({ workspaceId, ids: nodes.map(({ id }) => id) });
            if (!world.now) throw new Error(RECORD_UNSURE);
            // In its own order: an answer goes by id.
            return new Map([...nodes].reverse().map(({ id }) => [id, world.now[id]]));
        },
    }),
}));
const { checkedNodes, checkedSources } = await import('./checked');

const VERIFIED = { metadata: 'verified', version: 'verified' } as const;
const node = (id: string, workspaceId = 'mine', kind = 'file') =>
    ({ id, workspaceId, kind, name: id, integrity: VERIFIED }) as unknown as DriveNode;
beforeEach(() => {
    world.now = {};
    world.asked = [];
});

test('each source counts as it checks now, not as it was listed', async () => {
    world.now = { a: VERIFIED, b: { metadata: 'verified', version: 'retired-key' } };
    const [a, b] = await checkedNodes([node('a'), node('b', 'family')]);
    expect([a!.id, a!.integrity]).toEqual(['a', VERIFIED]);
    expect([b!.id, b!.integrity]).toEqual(['b', world.now.b]);
    expect(world.asked).toEqual([
        { workspaceId: 'mine', ids: ['a'] },
        { workspaceId: 'family', ids: ['b'] },
    ]);
});

test('a zip is signed by the file deep inside it that no longer verifies', async () => {
    const [top, inner, deep] = [
        node('top', 'mine', 'folder'),
        node('inner', 'mine', 'folder'),
        node('deep'),
    ];
    const sources: ResultSource[] = [
        {
            node: top,
            source: 'drive',
            within: [{ node: inner, source: 'drive', within: [{ node: deep, source: 'drive' }] }],
        },
    ];
    world.now = { top: VERIFIED, inner: VERIFIED, deep: VERIFIED };
    const nodes = [top, inner, deep];
    expect(sourcesSignatureForms(await checkedSources(sources, nodes)).version).toBe('ordinary');
    world.now.deep = { metadata: 'verified', version: 'unknown-signer' };
    expect(sourcesSignatureForms(await checkedSources(sources, nodes)).version).toBe('resealed');
});

test('one the check has no answer for, or was never asked about, makes nothing', async () => {
    world.now = { a: VERIFIED };
    await expect(checkedNodes([node('a'), node('gone')])).rejects.toThrow(RECORD_UNSURE);
    const a = node('a');
    await expect(
        checkedSources(
            [
                { node: a, source: 'drive' },
                { node: node('a'), source: 'drive' },
            ],
            [a],
        ),
    ).rejects.toThrow('missing');
});

test('as many as a zip may hold are all checked, some at a time', async () => {
    const many = Array.from({ length: 1201 }, (_, i) => node(`n${i}`));
    world.now = Object.fromEntries(many.map(({ id }) => [id, VERIFIED]));
    const checked = await checkedNodes(many);
    expect(checked.map(({ id }) => id)).toEqual(many.map(({ id }) => id));
    expect(checked.every(({ integrity }) => integrity === VERIFIED)).toBe(true);
    expect(world.asked.map(({ ids }) => ids.length)).toEqual([500, 500, 201]);
});
