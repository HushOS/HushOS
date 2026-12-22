import { GUARD_NOT_KEPT } from '@hushos/crypto/protocol';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { GUARD_LATE, GUARD_WAIT_MS, guardsKept, guardTurn, pastGuard } from './guard-turn';

/* What join.test.ts can't hold still: a lock while a write waits, and a store that never answers. */

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const refused = () => Promise.reject(new Error(GUARD_NOT_KEPT));

test('a write waiting when the account locks is not sent in the next session', async () => {
    let session = 1;
    const kept = guardTurn('family');
    const ask = vi.fn(refused);
    const write = expect(pastGuard(ask, () => session)).rejects.toThrow(GUARD_NOT_KEPT);
    await vi.advanceTimersByTimeAsync(10);
    session = 2;
    kept();
    await write;
    expect(ask).toHaveBeenCalledTimes(1);
});

test('a store that never answers refuses the write in the end, in no words for a full device, and holds up no later one', async () => {
    const kept = guardTurn('family');
    const write = expect(pastGuard(refused, () => 1)).rejects.toThrow(GUARD_LATE);
    await vi.advanceTimersByTimeAsync(GUARD_WAIT_MS);
    await write;
    kept();
    await expect(pastGuard(refused, () => 1)).rejects.toThrow(GUARD_NOT_KEPT);
});

test('any other failure is the caller’s at once, a check under way or not', async () => {
    const kept = guardTurn('family');
    const ask = vi.fn(() => Promise.reject(new Error('Open the containing folder first.')));
    await expect(pastGuard(ask, () => 1)).rejects.toThrow('containing folder');
    expect(ask).toHaveBeenCalledTimes(1);
    kept();
});

test('a call that moved its buffers to the worker is never posted again without them', async () => {
    const kept = guardTurn('family');
    const bytes = new Uint8Array([1, 2, 3]);
    const posted: number[] = [];
    const ask = () => {
        posted.push(structuredClone(bytes, { transfer: [bytes.buffer] }).byteLength);
        return refused();
    };
    const call = expect(pastGuard(ask, () => 1, { once: true })).rejects.toThrow(GUARD_NOT_KEPT);
    kept();
    await call;
    expect(posted).toEqual([3]);
});

test('another family’s store that never answers holds up neither one’s own files nor this family', async () => {
    const other = guardTurn('another');
    await guardsKept(null);
    await guardsKept('family');
    const kept = guardTurn('family');
    let stored = false;
    const write = pastGuard(
        () => (stored ? Promise.resolve('sealed') : refused()),
        () => 1,
    );
    await vi.advanceTimersByTimeAsync(10);
    stored = true;
    kept();
    await expect(write).resolves.toBe('sealed');
    other();
});
