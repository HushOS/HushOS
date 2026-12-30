import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { log } from '@hushos/logging';
import { Unanswered } from './part-check';
import { watchPartCheck, type Asks } from './part-check-watch';

/* When the store is asked, what stands until it answers, and what the operator is told. */
type Found = Awaited<ReturnType<Asks['tryForms']>>;
const said = {
    info: vi.spyOn(log, 'info'),
    warn: vi.spyOn(log, 'warn'),
    error: vi.spyOn(log, 'error'),
};
let answer: Found | 'never' | Promise<Found>;
let asked: number;
let may: boolean | null;
let watch: ReturnType<typeof watchPartCheck>;
const watching = (set: Asks['set'] = 'auto') =>
    (watch = watchPartCheck({
        set,
        tryForms: async () => {
            asked++;
            return answer === 'never' ? new Promise(() => {}) : answer;
        },
        browsersMaySend: async () => may,
    }));
const after = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

beforeEach(() => {
    vi.useFakeTimers();
    for (const spy of Object.values(said)) spy.mockReset();
    [answer, asked, may] = ['sha256-checksum', 0, true];
});
afterEach(() => {
    watch.stop();
    vi.useRealTimers();
});

test('asked as the server starts, and once a day; what is found then is what goes', async () => {
    watching().start();
    await after(0);
    expect(await watch.now()).toBe('sha256-checksum');
    expect(asked).toBe(1);
    await after(24 * 3600 - 1);
    expect(asked).toBe(1);
    answer = 'none';
    await after(1);
    expect(await watch.now()).toBe('off');
    expect(asked).toBe(2);
    expect(said.warn).toHaveBeenCalledTimes(1);
});

test('without an answer it is asked again sooner and then less often, and never taken for off', async () => {
    answer = new Unanswered('status-503', 'off');
    watching().start();
    await after(0);
    for (const [at, wait] of [5, 15, 60, 300, 300].entries()) {
        await after(wait - 1);
        expect(asked).toBe(at + 1);
        await after(1);
        expect(asked).toBe(at + 2);
    }
    expect(watch.known()).toBeNull();
    expect(await watch.now()).toBeNull();
    answer = 'md5';
    expect(await watch.now()).toBe('md5');
});

test('once found it stands while the store gives no answer', async () => {
    watching().start();
    await after(0);
    answer = new Unanswered('status-503', 'off');
    await after(24 * 3600);
    expect(asked).toBe(2);
    expect(await watch.now()).toBe('sha256-checksum');
    // It answers again, and a day later doesn't: soon asked again, as the first time.
    answer = 'sha256-checksum';
    await after(5);
    expect(asked).toBe(3);
    answer = new Unanswered('status-503', 'off');
    await after(24 * 3600 + 5);
    expect(asked).toBe(5);
});

test('many requests before the first answer wait for one try together, and not for long', async () => {
    answer = 'never';
    watching();
    const waiting = Promise.all([watch.now(), watch.now(), watch.now()]);
    await after(5);
    expect(await waiting).toEqual([null, null, null]);
    expect(asked).toBe(1);
});

describe('what the operator is told', () => {
    test.each<[Asks['set'], Found, keyof typeof said]>([
        ['auto', 'md5', 'info'],
        ['auto', 'none', 'warn'],
        ['md5', 'none', 'error'],
    ])('%s is set, %s found: %s', async (set, found, level) => {
        answer = found;
        watching(set).start();
        await after(0);
        expect(Object.entries(said).filter(([, spy]) => spy.mock.calls.length)).toEqual([
            [level, expect.anything()],
        ]);
        expect(watch.known()).toBe(found === 'none' ? 'off' : found);
    });

    test('off: nothing is asked, and it is said at every start', async () => {
        watching('off').start();
        await after(48 * 3600);
        expect(asked).toBe(0);
        expect(said.warn).toHaveBeenCalledTimes(1);
        expect(await watch.now()).toBe('off');
    });

    test('that browsers may not send the header, but not that nobody could be asked', async () => {
        may = null;
        watching().start();
        await after(0);
        expect(said.warn).not.toHaveBeenCalled();
        may = false;
        await after(24 * 3600);
        expect(said.warn).toHaveBeenCalledTimes(1);
    });
});

test('why there was no answer is in the log', async () => {
    answer = new Unanswered('status-503', 'md5');
    watching().start();
    await after(0);
    expect(said.warn).toHaveBeenCalledWith(
        expect.objectContaining({
            form: 'md5',
            failure: expect.objectContaining({ code: 'status-503' }),
        }),
    );
});

test('stopped while the store is asked: nothing is said, and it asks no more', async () => {
    let end!: (found: Found) => void;
    answer = new Promise((done) => (end = done));
    watching().start();
    await after(0);
    watch.stop();
    end(new Unanswered('unreached', 'off'));
    await after(3600);
    expect(asked).toBe(1);
    expect(said.warn).not.toHaveBeenCalled();
});

test('stopped, it asks no more', async () => {
    answer = new Unanswered('status-503', 'off');
    watching().start();
    await after(0);
    watch.stop();
    await after(3600);
    expect(asked).toBe(1);
});
