import type { KeptVerdict } from '@hushos/crypto';
import { expect, test } from 'vitest';
import type { DriveApi, KeptItemView, KeptPage } from './api';
import { createKeptPass, type KeptPass } from './kept';

/*
 * A page with too much on it to be judged whole: every item on it is judged by itself (kept-cases.md,
 * rule 11), from what is there. An editor can make any number of those, and none of them has to be one
 * that can be settled, so what one look does is bounded, what it could do nothing about isn't looked at
 * again, and looks end. The rest of the pass is tested with the real crypto and server
 * (client.kept.test.ts), where such a page takes minutes to make.
 */
function drive(count: number, settles: (at: number) => boolean) {
    const ids = Array.from({ length: count }, (_, at) => `item ${at}`);
    const numbers = new Map(ids.map((id) => [id, 7]));
    let [asked, judged] = [0, 0];
    const top = { node: { id: 'top', changeSeq: 1, parentId: null }, keys: [], names: [] };
    const row = (id: string) => ({
        node: { id, changeSeq: numbers.get(id), parentId: 'top' },
        keys: [],
        names: [],
    });
    const api = {
        kept: async () => {
            asked++;
            const [items, above] = [ids.map(row), [top]] as unknown as KeptItemView[][];
            return { items, above, steps: [], cut: false, nextCursor: null };
        },
        confirmKept: async (_: string, items: { id: string }[]) => {
            for (const { id } of items) ids.splice(ids.indexOf(id), 1);
            return { results: items.map(({ id }) => ({ id, status: 'confirmed' as const })) };
        },
    } as unknown as DriveApi;
    const heavy = (id: string) => !settles(Number(id.slice(5)));
    const judge = async (_: string, { items }: KeptPage) => {
        judged++;
        // With one that takes too much to try beside others, none of them is decided.
        const whole = items.length === 1 || !items.some(({ node }) => heavy(node.id));
        return {
            names: [],
            verdicts: items.map(({ node: { id } }): KeptVerdict => {
                const of = { id, changeSeq: numbers.get(id)! };
                if (!whole) return { ...of, do: 'wait', for: 'alone' };
                return heavy(id) ? { ...of, do: 'stuck', what: 'key' } : { ...of, do: 'confirm' };
            }),
        };
    };
    const never = async () => Promise.reject(new Error('Nothing here is to be changed.'));
    const pass = createKeptPass({ api, judge, open: never, putBack: never, rename: never });
    const known = new Map<string, number>();
    /* Looks for as long as each says there is more to do, remembering what was left, as the app does. */
    const total = (passes: KeptPass[]) => passes.reduce((sum, each) => sum + each.confirmed, 0);
    async function looks() {
        [asked, judged] = [0, 0];
        const passes: KeptPass[] = [];
        for (let from: string | undefined; passes.length < 20;) {
            const done = await pass('w', { ...(from ? { from } : {}), known, changeKeys: never });
            passes.push(done);
            known.clear();
            for (const [id, stamp] of done.leftAt) known.set(id, stamp);
            if (!done.more) break;
            from = done.next;
        }
        return { passes: passes.length, confirmed: total(passes), left: ids.length, asked, judged };
    }
    return { looks, numbers };
}

test('two items that take too much to try don’t make the two hundred beside them cost a request each', async () => {
    const { looks, numbers } = drive(200, (at) => at !== 40 && at !== 199);
    const first = await looks();
    expect(first).toMatchObject({ confirmed: 198, left: 2 });
    // The page read once or twice for each look, whatever is on it.
    expect(first.asked).toBeLessThanOrEqual(6);
    // Both are known from then on: the page is read, and neither is tried again.
    expect(await looks()).toEqual({ passes: 1, confirmed: 0, left: 2, asked: 1, judged: 0 });
    // Until one of them changes; and then the other isn't tried with it.
    numbers.set('item 40', 9);
    expect(await looks()).toEqual({ passes: 1, confirmed: 0, left: 2, asked: 1, judged: 1 });
});

test('more than a look takes, none of them to be settled: each is tried once, and looks end', async () => {
    const { looks } = drive(250, () => false);
    const first = await looks();
    expect(first).toMatchObject({ confirmed: 0, left: 250 });
    expect(first.passes).toBe(3);
    // Each by itself, and the page before them, once a look.
    expect(first.judged).toBe(250 + 3);
    expect(await looks()).toMatchObject({ passes: 1, judged: 0 });
});
