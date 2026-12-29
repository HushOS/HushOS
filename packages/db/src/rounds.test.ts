import { afterAll, beforeEach, expect, test } from 'vitest';
import { closeDatabase, resetDatabase } from '../test/helpers';
import { db } from './client';
import { goRound } from './rounds';
import { driveRounds } from './schema';

/* A round over all drives that a run rarely gets through: every drive has its turn, whatever the others take. */
beforeEach(resetDatabase);
afterAll(closeDatabase);

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const ten = Array.from({ length: 10 }, (_, index) => index + 1);
const stored = async () => (await db.select().from(driveRounds)).map((row) => row.after);

/* A run over drives `all` in pages of three, that may give `turns` of them their turn, and who had one. */
async function run(all: number[], turns = Infinity, turn: (n: number) => void = () => {}) {
    const had: number[] = [];
    await goRound(
        'a test',
        () => had.length >= turns,
        async (from, upTo) =>
            all
                .filter((n) => id(n) > from && id(n) <= upTo)
                .slice(0, 3)
                .map((n) => ({
                    id: id(n),
                    turn: async () => {
                        had.push(n);
                        turn(n);
                    },
                })),
    );
    return had;
}

test('a run goes on after the last that had its turn, comes round to the first, and gives nobody two', async () => {
    expect(await run(ten, 4)).toEqual([1, 2, 3, 4]);
    expect(await run(ten, 4)).toEqual([5, 6, 7, 8]);
    expect(await run(ten, 4)).toEqual([9, 10, 1, 2]);
    // With time enough: from where the last stopped, and round to there.
    expect(await run(ten)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 1, 2]);
});

test('one that takes all of a run’s time has had its turn', async () => {
    for (const n of [1, 2, 3]) expect(await run([1, 2, 3], 1)).toEqual([n]);
    expect(await run([1, 2, 3], 1)).toEqual([1]);
});

test('one that fails ends the run and not the next one', async () => {
    const fails = (n: number) => {
        if (n === 5) throw new Error('This one can’t be read.');
    };
    await expect(run(ten, Infinity, fails)).rejects.toThrow('can’t be read');
    expect((await run(ten, 2, fails))[0]).toBe(6);
});

test('a run that gets round at once writes nothing, and neither does one with no time at all', async () => {
    expect(await run([1, 2, 3])).toEqual([1, 2, 3]);
    expect(await run([])).toEqual([]);
    expect(await run(ten, 0)).toEqual([]);
    expect(await stored()).toEqual([]);
});

test('a run says how far it is as it goes: one that is killed leaves the next only what it hadn’t come to', async () => {
    const at: string[][] = [];
    await goRound(
        'a test',
        () => false,
        async (from, upTo) => {
            const some = ten.filter((n) => id(n) > from && id(n) <= upTo).slice(0, 3);
            return some.map((n) => ({
                id: id(n),
                turn: async () => {
                    if (n === 8) at.push(await stored());
                },
            }));
        },
    );
    expect(at).toEqual([[id(6)]]);
});

test('drives that went meanwhile, the one it stopped at too, are no matter', async () => {
    await run(ten, 4);
    expect(await run([2, 7])).toEqual([7, 2]);
});
