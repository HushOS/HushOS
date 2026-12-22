import type { ReplacedLook, ReplacedVerdict } from '@hushos/crypto';
import { expect, test } from 'vitest';
import type { NodeView, ReplacedPage } from './api';
import { createReplacedPass, FILE_BYTES, KEY_CHANGES, targetsOf } from './replaced';

/*
 * How much one pass takes on (client.replaced.test.ts has what it does): a family folder has any number
 * of files, and reading them all at once, or changing the keys of each by itself, would hold up
 * everybody in it.
 */
const TOP = 'top';
/* Folders by what is in them, all in the family's top one. */
function tree(folders: Record<string, string[]>) {
    const nodes = new Map<string, { parentId: string | null }>([[TOP, { parentId: null }]]);
    for (const [folder, items] of Object.entries(folders)) {
        if (!nodes.has(folder)) nodes.set(folder, { parentId: TOP });
        for (const id of items) nodes.set(id, { parentId: folder });
    }
    return nodes;
}
const due = (ids: string[], within: Record<string, string> = {}) =>
    new Map(ids.map((id) => [id, { inside: [], verdict: { id, within: within[id] ?? null } }]));
const many = (n: number, of: string) => Array.from({ length: n }, (_, at) => `${of}${at}`);

test('an item goes back with the folder above it that has no key, in that one’s change', () => {
    const nodes = tree({ plans: ['deep'], deep: ['will'] });
    const targets = targetsOf(
        due(['plans', 'deep', 'will'], { deep: 'plans', will: 'plans' }),
        nodes,
    );
    expect([...targets]).toEqual(['plans']);
    // While that folder can’t be put right, nothing in it can.
    expect([...targetsOf(due(['will'], { will: 'plans' }), nodes)]).toEqual([]);
});

test('few in many places are each changed by themselves; too many in one folder, as that folder', () => {
    const [a, b] = [many(KEY_CHANGES, 'a'), many(3, 'b')];
    const nodes = tree({ one: a, two: b });
    expect(targetsOf(due(a), nodes).size).toBe(KEY_CHANGES);
    expect([...targetsOf(due([...a, ...b]), nodes)].sort()).toEqual([...b, 'one'].sort());
});

test('the family’s top folder is never one, however many there are', () => {
    const loose = many(KEY_CHANGES + 5, 'loose');
    const targets = targetsOf(due(loose), tree({ [TOP]: loose }));
    expect([...targets].sort()).toEqual(loose.sort());
});

test('reads small files first and stops at what a pass may read, then goes on from there', async () => {
    const large = 8 * 1024 * 1024;
    const count = FILE_BYTES / large + 5;
    const sizes = new Map(many(count, 'f').map((id, at) => [id, at ? 100 * large : 10]));
    const open = new Set(sizes.keys());
    const node = (id: string) => ({ id, parentId: TOP, changeSeq: 1 }) as NodeView;
    const page = () =>
        ({
            items: [...open].map((id) => ({
                node: node(id),
                versions: [{ id, contentNonce: '' }],
            })),
            above: [{ node: { ...node(TOP), parentId: null } }],
            steps: [],
            replacedSteps: [],
            nextCursor: null,
        }) as unknown as ReplacedPage;
    const read: string[] = [];
    const pass = createReplacedPass({
        api: {
            replaced: async () => page(),
            confirmReplaced: async (_ws, items) => {
                for (const { id } of items) open.delete(id);
                return { results: items.map(({ id }) => ({ id, status: 'confirmed' as const })) };
            },
            downloadUrls: async () => ({ urls: [], urlExpiresAt: '' }),
        },
        reach: async () => '1',
        judge: async (_ws, { items }): Promise<ReplacedLook[]> =>
            items
                .map(({ node: { id } }) => ({
                    id,
                    changeSeq: 1,
                    files: [{ versionId: id, size: sizes.get(id)! }],
                }))
                .reverse(),
        settle: async (_ws, { id, changeSeq }): Promise<ReplacedVerdict> => {
            read.push(id);
            return { id, changeSeq, do: 'confirm' };
        },
    });
    const changeKeys = async () => 'refused' as const;
    const first = await pass('ws', { changeKeys });
    expect(read[0]).toBe('f0');
    expect(read.reduce((sum, id) => sum + Math.min(sizes.get(id)!, large), 0)).toBeLessThanOrEqual(
        FILE_BYTES,
    );
    expect(first).toMatchObject({ more: true, confirmed: read.length });
    expect(first.leftAt.size).toBe(0);
    const second = await pass('ws', { changeKeys, from: first.next });
    expect(second).toMatchObject({ more: false, left: 0 });
    expect(new Set(read).size).toBe(count);
});
