import type { KeptVerdict } from '@hushos/crypto';
import { expect, test } from 'vitest';
import type { DriveApi, KeptItemView, KeptPage } from './api';
import { createKeptPass, type KeptPass } from './kept';

/*
 * A page with too much on it to be judged whole: every item on it is asked for by itself
 * (kept-cases.md, rule 11). An editor can make any number of those, and none of them has to be one
 * that can be settled, so what one look asks for is bounded, and looks end. The rest of the pass is
 * tested with the real crypto and server (client.kept.test.ts), where such a page takes minutes to make.
 */
const ITEMS = 250;

function drive(settles: (id: string) => boolean) {
    const ids = Array.from({ length: ITEMS }, (_, at) => `item ${at}`);
    let asked = 0;
    const row = (id: string) => ({ node: { id, changeSeq: 7 }, keys: [], names: [] });
    const api = {
        kept: async (_: string, { item }: { item?: string }) => {
            asked++;
            const items = (item ? [item] : ids).map(row) as unknown as KeptItemView[];
            return { items, above: [], steps: [], cut: false, nextCursor: null };
        },
        confirmKept: async (_: string, items: { id: string }[]) => {
            for (const { id } of items) ids.splice(ids.indexOf(id), 1);
            return { results: items.map(({ id }) => ({ id, status: 'confirmed' as const })) };
        },
    } as unknown as DriveApi;
    const judge = async (_: string, { items }: KeptPage) => ({
        names: [],
        verdicts: items.map(({ node: { id } }): KeptVerdict => {
            const of = { id, changeSeq: 7 };
            if (items.length > 1) return { ...of, do: 'wait', for: 'alone' };
            return settles(id) ? { ...of, do: 'confirm' } : { ...of, do: 'stuck', what: 'key' };
        }),
    });
    const never = async () => Promise.reject(new Error('Nothing here is to be changed.'));
    const pass = createKeptPass({
        api,
        judge,
        open: never,
        folder: never,
        putBack: never,
        rename: never,
    });
    /* Looks for as long as each says there is more to do, as the app does. */
    async function looks() {
        const passes: KeptPass[] = [];
        for (let from: string | undefined; passes.length < 20;) {
            const done = await pass('w', { ...(from ? { from } : {}), changeKeys: never });
            passes.push(done);
            if (!done.more) break;
            from = done.next;
        }
        return passes;
    }
    return { looks, left: () => ids.length, asked: () => asked };
}

test('more to ask for one by one than a look takes: looks go on until all are settled', async () => {
    const { looks, left, asked } = drive(() => true);
    const passes = await looks();
    expect(passes.map(({ confirmed }) => confirmed)).toEqual([100, 100, 50]);
    expect([left(), asked()]).toEqual([0, ITEMS + 3]);
});

test('and none of them to be settled: one look, and no more of them asked for', async () => {
    const { looks, left, asked } = drive(() => false);
    const passes = await looks();
    expect(passes).toHaveLength(1);
    // Something is left, so the browser remembers that it can do nothing, until the drive changes.
    expect(passes[0]!.left).toBeGreaterThan(0);
    expect([left(), asked()]).toEqual([ITEMS, 101]);
});
