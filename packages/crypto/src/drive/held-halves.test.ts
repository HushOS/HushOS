import { expect, test } from 'vitest';
import { createHeldHalves } from './held-halves';

const bytes = (...values: number[]) => new Uint8Array(values);

test('what held is known by the statement and the key together', async () => {
    const held = createHeldHalves();
    const name = await held.named(bytes(1, 2), bytes(3));
    held.add(name);
    expect(held.has(await held.named(bytes(1, 2), bytes(3)))).toBe(true);
    for (const [message, key] of [
        [bytes(1, 2), bytes(4)],
        [bytes(1), bytes(2, 3)],
        [bytes(3), bytes(1, 2)],
        [bytes(1, 2, 3), bytes()],
    ] as const)
        expect(held.has(await held.named(message, key))).toBe(false);
});

test('a name is of the bytes as they were given, whatever becomes of them meanwhile', async () => {
    const held = createHeldHalves();
    const [message, key] = [bytes(1, 2), bytes(3)];
    const asking = held.named(message, key);
    for (const given of [message, key]) given.fill(9);
    expect(await asking).toBe(await held.named(bytes(1, 2), bytes(3)));
});

test('a full memory lets go of what was longest not asked about', () => {
    const held = createHeldHalves(2);
    for (const name of ['a', 'b', 'a', 'c']) held.add(name);
    expect(['a', 'b', 'c'].map(held.has)).toEqual([false, true, true]);
    held.has('b');
    held.add('d');
    expect(['b', 'c', 'd'].map(held.has)).toEqual([true, false, true]);
});
