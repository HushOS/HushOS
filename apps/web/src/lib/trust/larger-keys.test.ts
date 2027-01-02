import { afterEach, expect, test, vi } from 'vitest';
import { largerKeys } from './larger-keys';

/* A sign-in and a new account wait for this answer, so one that never comes must not hold them up. */
const get = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock('@/lib/platform/api-client', () => ({
    anonymousApiClient: () => ({ drive: { capabilities: { get } } }),
}));
afterEach(() => vi.useRealTimers());

test('a server that doesn’t answer in five seconds is a no', async () => {
    vi.useFakeTimers();
    get.mockReturnValue(new Promise(() => {}));
    const answer = vi.fn();
    void largerKeys().then(answer);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toHaveBeenCalledExactlyOnceWith(false);
});

test.each([
    ['says so', async () => ({ data: { identityV3: true } }), true],
    ['says nothing of it', async () => ({ data: { protocolVersion: 1 } }), false],
    ['refuses to say', async () => ({ data: null, error: { status: 503 } }), false],
    ['can’t be reached', async () => Promise.reject(new TypeError('offline')), false],
])('the larger keys are taken only where the server says so: it %s', async (_, reply, taken) => {
    get.mockImplementation(reply);
    expect(await largerKeys()).toBe(taken);
});
