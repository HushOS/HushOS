import { afterEach, expect, test, vi } from 'vitest';
import { createBrowserCryptoTransport, LOCK_DRAIN_MS } from './crypto-transport';

/*
 * A lock ends the worker: at once, or, when a request was asked for just before it (an editor's
 * last draft, `drainOnLock`), once that request has its answer, never later than LOCK_DRAIN_MS.
 * Nothing else outlives the lock, and nothing new is taken.
 */
type Posted = { id: number; operation: string };
function fakeWorker() {
    const posted: Posted[] = [];
    let terminated = false;
    const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as (() => void) | null,
        postMessage(message: Posted) {
            posted.push(message);
        },
        terminate() {
            terminated = true;
        },
    };
    return {
        worker,
        posted,
        terminated: () => terminated,
        answer(id: number, result: unknown) {
            worker.onmessage?.({ data: { id, result } } as MessageEvent);
        },
    };
}
afterEach(() => vi.useRealTimers());

test('a lock waits for a request asked for just before it, then ends the worker', async () => {
    const fake = fakeWorker();
    const transport = createBrowserCryptoTransport(() => fake.worker as unknown as Worker);
    const sealing = transport.request('driveDraftSlot' as never, {} as never, {
        drainOnLock: true,
    });
    const other = transport.request('driveDraftSlot' as never, {} as never);
    transport.lock();
    await expect(other).rejects.toThrow('locked');
    await expect(
        transport.request('driveDraftSlot' as never, {} as never, { drainOnLock: true }),
    ).rejects.toThrow('locked');
    expect(fake.terminated()).toBe(false);
    fake.answer(fake.posted[0]!.id, { slot: 'kept' });
    await expect(sealing).resolves.toEqual({ slot: 'kept' });
    await Promise.resolve();
    expect(fake.terminated()).toBe(true);
});

test('with nothing to finish the worker ends at once; a request that never answers ends it on time', async () => {
    const quiet = fakeWorker();
    createBrowserCryptoTransport(() => quiet.worker as unknown as Worker).lock();
    expect(quiet.terminated()).toBe(true);

    vi.useFakeTimers();
    const stuck = fakeWorker();
    const transport = createBrowserCryptoTransport(() => stuck.worker as unknown as Worker);
    const never = transport.request('driveDraftSlot' as never, {} as never, { drainOnLock: true });
    never.catch(() => {});
    transport.lock();
    await vi.advanceTimersByTimeAsync(LOCK_DRAIN_MS - 1);
    expect(stuck.terminated()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stuck.terminated()).toBe(true);
    await expect(never).rejects.toThrow('locked');
});

test('a request waiting its turn behind a slow PUT is not timed out: its clock starts when the worker begins it', async () => {
    vi.useFakeTimers();
    const fake = fakeWorker();
    const message = (data: Record<string, unknown>) =>
        fake.worker.onmessage?.({ data } as MessageEvent);
    const transport = createBrowserCryptoTransport(() => fake.worker as unknown as Worker);
    // A part's PUT on a slow line: progress every 30 s for three minutes, each resetting its own clock.
    const send = transport.request('driveUploadSend' as never, {} as never, {
        idleTimeoutMs: 120_000,
    });
    // A streamed file's next piece, queued behind it in the worker, with the ordinary 60 s.
    const append = transport.request('driveSourceAppend' as never, {} as never);
    const [sendId, appendId] = fake.posted.map((posted) => posted.id);
    for (let second = 30; second <= 180; second += 30) {
        await vi.advanceTimersByTimeAsync(30_000);
        message({ id: sendId, progress: { loaded: second } });
    }
    expect(fake.terminated()).toBe(false);
    message({ id: sendId, result: { ok: true } });
    await expect(send).resolves.toEqual({ ok: true });
    // Its turn: from here it has its own 60 s, and answering in time keeps the worker.
    message({ id: appendId, started: true });
    await vi.advanceTimersByTimeAsync(59_000);
    message({ id: appendId, result: { base: 0, end: 1 } });
    await expect(append).resolves.toEqual({ base: 0, end: 1 });
    expect(fake.terminated()).toBe(false);
    // One that has begun and goes silent past its time still locks.
    const stuck = transport.request('driveSourceAppend' as never, {} as never);
    stuck.catch(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.terminated()).toBe(true);
    await expect(stuck).rejects.toThrow('locked');
});
