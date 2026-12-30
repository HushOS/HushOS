import type { DriveNode } from '@hushos/drive/client';
import {
    RECORD_UNSURE,
    RecordUntold,
    sourcesSignatureForms,
    type ResultSource,
} from '@hushos/drive/trust';
import { beforeEach, expect, test, vi } from 'vitest';

/* What a tool's result is signed by: each source as it checks now, in its own workspace. */
const world = vi.hoisted(() => ({
    now: {} as Record<string, unknown>,
    asked: [] as { workspaceId: string; ids: string[] }[],
    /* What each check was given to wait by, and what is in each folder. */
    waits: [] as ({ left: number } | undefined)[],
    inside: {} as Record<string, unknown[]>,
    /* What the look ahead throws, by drive. */
    ahead: {} as Record<string, Error>,
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: (workspaceId: string) => ({
        checkNow: async (nodes: DriveNode[], wait?: { left: number }) => {
            world.waits.push(wait);
            world.asked.push({ workspaceId, ids: nodes.map(({ id }) => id) });
            if (!world.now) throw new Error(RECORD_UNSURE);
            // In its own order: an answer goes by id.
            return new Map([...nodes].reverse().map(({ id }) => [id, world.now[id]]));
        },
        checkAhead: async (nodes: DriveNode[], wait?: { left: number }) => {
            world.asked.push({ workspaceId, ids: nodes.map(({ id }) => id) });
            world.waits.push(wait);
            if (world.ahead[workspaceId]) throw world.ahead[workspaceId];
            return {
                wait,
                children: async ({ id }: DriveNode) => world.inside[`${workspaceId}/${id}`],
            };
        },
    }),
}));
const { checkedAhead, checkedNodes, checkedSources } = await import('./checked');

const VERIFIED = { metadata: 'verified', version: 'verified' } as const;
const node = (id: string, workspaceId = 'mine', kind = 'file') =>
    ({ id, workspaceId, kind, name: id, integrity: VERIFIED }) as unknown as DriveNode;
beforeEach(() => {
    world.now = {};
    world.asked = [];
    world.waits = [];
    world.inside = {};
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

test('one signed in version 2 that can’t be told makes nothing; in version 1 it is re-sealed', async () => {
    const longer = 'A'.repeat(102);
    const [name, content] = [
        { ...node('b', 'family'), metadataSignature: longer },
        { ...node('b', 'family'), currentVersion: { signature: longer } },
    ] as unknown as DriveNode[];
    for (const verdict of ['unchecked', 'newer-app', 'untold'] as const)
        for (const [last, said] of [
            [name!, { metadata: verdict, version: 'verified' }],
            [content!, { metadata: 'verified', version: verdict }],
        ] as const) {
            world.now = { a: VERIFIED, b: said };
            await expect(checkedNodes([node('a'), last])).rejects.toThrow(RECORD_UNSURE);
            // The same verdicts of a record in version 1, which goes on as ever.
            const [, now] = await checkedNodes([node('a'), node('b', 'family')]);
            expect(now!.integrity).toEqual(said);
        }
    // What is known of a version 2 record is no reason to refuse it.
    world.now = { a: VERIFIED, b: { metadata: 'bad-signature', version: 'verified' } };
    await expect(checkedNodes([node('a'), name!])).resolves.toHaveLength(2);
});

test('as many as a zip may hold are all checked, some at a time', async () => {
    const many = Array.from({ length: 1201 }, (_, i) => node(`n${i}`));
    world.now = Object.fromEntries(many.map(({ id }) => [id, VERIFIED]));
    const checked = await checkedNodes(many);
    expect(checked.map(({ id }) => id)).toEqual(many.map(({ id }) => id));
    expect(checked.every(({ integrity }) => integrity === VERIFIED)).toBe(true);
    expect(world.asked.map(({ ids }) => ids.length)).toEqual([500, 500, 201]);
    // They share a wait, and the next act has its own.
    expect(new Set(world.waits).size).toBe(1);
    await checkedNodes([node('n1'), node('n2')]);
    expect(new Set(world.waits).size).toBe(2);
});

test('what is made again is checked by the drive it is in, all of it by one wait', async () => {
    const [mine, theirs] = [node('trip', 'mine', 'folder'), node('trip', 'family', 'folder')];
    world.inside = { 'mine/trip': ['my photo'], 'family/trip': ['their photo'] };
    const ahead = await checkedAhead([mine, theirs, node('a')]);
    expect(world.asked).toEqual([
        { workspaceId: 'mine', ids: ['trip', 'a'] },
        { workspaceId: 'family', ids: ['trip'] },
    ]);
    expect(world.waits.every((wait) => wait === ahead.wait)).toBe(true);
    expect(await ahead.children(mine)).toEqual(['my photo']);
    expect(await ahead.children(theirs)).toEqual(['their photo']);
});

test('one that can’t be told refuses it only once all were asked about, and a missing half at once', async () => {
    const longer = 'A'.repeat(102);
    const all = Array.from({ length: 1201 }, (_, i) => ({
        ...node(`n${i}`),
        metadataSignature: longer,
    })) as unknown as DriveNode[];
    world.now = Object.fromEntries(all.map(({ id }) => [id, VERIFIED]));
    world.now.n0 = { metadata: 'unchecked', version: 'verified' };
    await expect(checkedNodes(all)).rejects.toThrow(RECORD_UNSURE);
    expect(world.asked.map(({ ids }) => ids.length)).toEqual([500, 500, 201]);

    const [mine, theirs] = [node('trip', 'mine', 'folder'), node('trip', 'family', 'folder')];
    for (const [error, drives] of [
        [new RecordUntold(), ['mine', 'family']],
        [new Error(RECORD_UNSURE), ['mine']],
    ] as const) {
        world.asked.length = 0;
        world.ahead = { mine: error };
        await expect(checkedAhead([mine, theirs])).rejects.toThrow(RECORD_UNSURE);
        expect(world.asked.map(({ workspaceId }) => workspaceId)).toEqual(drives);
    }
    world.ahead = {};
});
