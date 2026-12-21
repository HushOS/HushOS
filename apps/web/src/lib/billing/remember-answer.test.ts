import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { rememberAnswer } from './remember-answer';

const after = (ms: number, value: boolean) =>
    new Promise<boolean>((resolve) => setTimeout(() => resolve(value), ms));

/* Asks under fake timers: the answer, and how long it took. */
async function ask(asked: Promise<boolean>) {
    const start = Date.now();
    let value: boolean | undefined;
    void asked.then((answer) => (value = answer));
    await vi.advanceTimersByTimeAsync(0);
    while (value === undefined) await vi.advanceTimersByTimeAsync(50);
    return { value, ms: Date.now() - start };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('rememberAnswer', () => {
    test('the first page waits for the answer', async () => {
        const answer = rememberAnswer(() => after(200, true), 1_500);
        expect(await ask(answer())).toEqual({ value: true, ms: 200 });
    });

    test('a stalled read holds the first page no longer than the deadline, and later ones not at all', async () => {
        const answer = rememberAnswer(() => after(15_000, true), 1_500);
        expect(await ask(answer())).toEqual({ value: false, ms: 1_500 });
        expect(await ask(answer())).toEqual({ value: false, ms: 0 });
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await ask(answer())).toEqual({ value: true, ms: 0 });
    });

    test('a failed read keeps the last answer, and a changed one reaches the pages after it', async () => {
        const reads = [
            () => after(100, true),
            () => Promise.reject(new Error('down')),
            () => after(100, false),
        ];
        const answer = rememberAnswer(() => reads.shift()!(), 1_500);
        expect((await ask(answer())).value).toBe(true);
        expect(await ask(answer())).toEqual({ value: true, ms: 0 });
        expect(await ask(answer())).toEqual({ value: true, ms: 0 });
        await vi.advanceTimersByTimeAsync(100);
        reads.push(() => after(100, false));
        expect(await ask(answer())).toEqual({ value: false, ms: 0 });
    });
});
