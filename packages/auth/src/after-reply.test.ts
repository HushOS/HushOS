import { afterEach, describe, expect, test } from 'vitest';
import { afterReply, afterReplySettled, allEnded } from './after-reply';

/*
 * The work a request leaves running after its reply. A shutdown waits on it before the database
 * pools close, and the database tests wait on it before truncating, so each case is a way that
 * wait could go wrong: ending while work still writes (a lost push, a deadlocked truncate), or
 * never ending (every deploy held for the whole shutdown limit).
 */

function deferred() {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

// The set is process-wide: a case that left work running would hold up the next one's wait.
afterEach(async () => {
    expect(await afterReplySettled(1_000)).toBe(true);
});

describe('waiting for work after a reply', () => {
    test('the wait ends only when the work does', async () => {
        const work = deferred();
        afterReply(work.promise);
        let settled = false;
        const waiting = afterReplySettled().then(() => {
            settled = true;
        });
        await tick();
        expect(settled).toBe(false);
        work.resolve();
        await waiting;
        expect(settled).toBe(true);
    });

    test('work that running work starts is waited for too', async () => {
        const inner = deferred();
        let innerEnded = false;
        afterReply(
            (async () => {
                await tick();
                // A notice that sends its push alongside, as the two-step notices do.
                afterReply(
                    inner.promise.then(() => {
                        innerEnded = true;
                    }),
                );
            })(),
        );
        const waiting = afterReplySettled();
        await tick();
        await tick();
        setTimeout(() => inner.resolve(), 20);
        await waiting;
        expect(innerEnded).toBe(true);
    });

    test('work that fails is logged once and stops counting', async () => {
        const failures: unknown[] = [];
        const failure = new Error('relay 503');
        afterReply(Promise.reject(failure), (error) => failures.push(error));
        // Within a limit far below any test timeout: failed work left in the set never ends.
        expect(await afterReplySettled(200)).toBe(true);
        expect(failures).toEqual([failure]);
    });

    test('a logger that throws does not leave the work counted', async () => {
        afterReply(Promise.reject(new Error('push failed')), () => {
            throw new Error('the logger failed too');
        });
        expect(await afterReplySettled(200)).toBe(true);
    });

    test('a limit ends the wait while work still runs, and says so', async () => {
        const stuck = deferred();
        afterReply(stuck.promise);
        const started = performance.now();
        expect(await afterReplySettled(50)).toBe(false);
        const waited = performance.now() - started;
        expect(waited).toBeGreaterThanOrEqual(45);
        expect(waited).toBeLessThan(1_000);
        stuck.resolve();
        expect(await afterReplySettled(200)).toBe(true);
    });
});

describe('a fan-out inside tracked work', () => {
    test('one part failing waits for the others before raising', async () => {
        const slow = deferred();
        let slowEnded = false;
        const failure = new Error('one recipient');
        const all = allEnded([
            Promise.reject(failure),
            slow.promise.then(() => {
                slowEnded = true;
            }),
        ]);
        let raised: unknown;
        const done = all.catch((error: unknown) => {
            raised = error;
        });
        await tick();
        // Promise.all would have rejected by now, with the other recipient still writing.
        expect(raised).toBeUndefined();
        slow.resolve();
        await done;
        expect(raised).toBe(failure);
        expect(slowEnded).toBe(true);
    });

    test('every part ending hands back each result in order', async () => {
        await expect(allEnded([Promise.resolve(1), tick().then(() => 'two')])).resolves.toEqual([
            1,
            'two',
        ]);
    });
});
