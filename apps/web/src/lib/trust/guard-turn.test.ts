import { GUARD_NOT_KEPT } from '@hushos/crypto/protocol';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { GUARD_WAIT_MS, guardTurn, pastGuard } from './guard-turn';

/* What join.test.ts can't hold still: a lock while a write waits, and a store that never answers. */

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const refused = () => Promise.reject(new Error(GUARD_NOT_KEPT));

test('a write waiting when the account locks is not sent in the next session', async () => {
    let session = 1;
    const kept = guardTurn();
    const ask = vi.fn(refused);
    const write = expect(pastGuard(ask, () => session)).rejects.toThrow(GUARD_NOT_KEPT);
    await vi.advanceTimersByTimeAsync(10);
    session = 2;
    kept();
    await write;
    expect(ask).toHaveBeenCalledTimes(1);
});

test('a store that never answers refuses the write in the end, and holds up no later one', async () => {
    const kept = guardTurn();
    const write = expect(pastGuard(refused, () => 1)).rejects.toThrow(GUARD_NOT_KEPT);
    await vi.advanceTimersByTimeAsync(GUARD_WAIT_MS);
    await write;
    kept();
    await expect(pastGuard(refused, () => 1)).rejects.toThrow(GUARD_NOT_KEPT);
});

test('any other failure is the caller’s at once, a check under way or not', async () => {
    const kept = guardTurn();
    const ask = vi.fn(() => Promise.reject(new Error('Open the containing folder first.')));
    await expect(pastGuard(ask, () => 1)).rejects.toThrow('containing folder');
    expect(ask).toHaveBeenCalledTimes(1);
    kept();
});
