import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { backoffDelay, createReach } from './reach';

/*
 * Whether HushOS answers, asked while something waits and at no other time. The clock is faked and
 * the jitter pinned; `there` is the server, and `asked` when it was asked for.
 */

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

function bench({ there = false, takes = 0, random = () => 0.5 as number } = {}) {
    const line = { there, takes };
    const asked: number[] = [];
    let out = 0;
    let most = 0;
    const reach = createReach({
        random,
        ask: async () => {
            asked.push(Date.now());
            most = Math.max(most, ++out);
            const answer = line.there;
            if (line.takes) await new Promise((resolve) => setTimeout(resolve, line.takes));
            out--;
            if (!answer) throw new TypeError('Failed to fetch');
            return true;
        },
    });
    return { line, asked, reach, most: () => most };
}
const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

test('backoff grows exponentially with full jitter and never exceeds a minute', () => {
    expect(backoffDelay(1, () => 1)).toBe(1_000);
    expect(backoffDelay(3, () => 1)).toBe(4_000);
    expect(backoffDelay(10, () => 1)).toBe(60_000);
    expect(backoffDelay(3, () => 0)).toBe(0);
    expect(backoffDelay(3, () => 0.5)).toBe(2_000);
});

describe('reach', () => {
    test('many tries that failed together ask once, and all count where HushOS is there', async () => {
        const { reach, asked } = bench({ there: true, takes: 100 });
        const waits = Array.from({ length: 8 }, () => reach.wait(() => true));
        await after(100);
        expect(await Promise.all(waits)).toEqual(Array(8).fill('answered'));
        expect(asked).toHaveLength(1);
        expect(reach.lost()).toBe(false);
        await after(3_600_000);
        expect(asked).toHaveLength(1);
    });

    test('out of reach it is asked for ever less often, and one that joins meanwhile asks nothing', async () => {
        const { reach, asked, line } = bench();
        const first = reach.wait(() => true);
        await after(0);
        expect(reach.lost()).toBe(true);
        const second = reach.wait(() => true);
        await after(3_600_000);
        const gaps = asked.slice(1).map((at, i) => at - asked[i]!);
        expect(gaps.slice(0, 8)).toEqual([500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
        line.there = true;
        await after(30_000);
        expect(await Promise.all([first, second])).toEqual(['back', 'back']);
        expect(reach.lost()).toBe(false);
        const last = asked.length;
        await after(3_600_000);
        expect(asked).toHaveLength(last);
    });

    test('nothing waits any more: nothing is asked, and it is no longer called lost', async () => {
        const { reach, asked } = bench();
        let waiting = true;
        const wait = reach.wait(() => waiting);
        await after(10_000);
        const before = asked.length;
        waiting = false;
        await after(3_600_000);
        expect(await wait).toBe('over');
        expect(asked).toHaveLength(before);
        expect(reach.lost()).toBe(false);
    });

    test('told at once that something stopped waiting, it says so at once', async () => {
        const { reach } = bench();
        const heard: boolean[] = [];
        reach.subscribe(() => heard.push(reach.lost()));
        let waiting = true;
        const wait = reach.wait(() => waiting);
        await after(200_000);
        reach.prune();
        expect(reach.lost()).toBe(true);
        waiting = false;
        reach.prune();
        expect(heard).toEqual([true, false]);
        expect(await wait).toBe('over');
    });

    test('a network that comes back has it asked at once, and once the question on its way has failed', async () => {
        const listening = new Set<() => void>();
        vi.stubGlobal('window', {
            addEventListener: (_: string, listener: () => void) => listening.add(listener),
            removeEventListener: (_: string, listener: () => void) => listening.delete(listener),
        });
        const { reach, asked, line, most } = bench({ random: () => 1 });
        const wait = reach.wait(() => true);
        await after(100_000);
        const online = () => {
            for (const listener of listening) listener();
        };
        const before = asked.length;
        line.takes = 10_000;
        online();
        await after(0);
        expect(asked).toHaveLength(before + 1);
        // A second one while that is out: not beside it, but right after.
        line.there = true;
        online();
        await after(9_999);
        expect(asked).toHaveLength(before + 1);
        await after(1);
        expect(asked).toHaveLength(before + 2);
        await after(10_000);
        expect(await wait).toBe('back');
        expect(most()).toBe(1);
        expect(listening.size).toBe(0);
    });
});
