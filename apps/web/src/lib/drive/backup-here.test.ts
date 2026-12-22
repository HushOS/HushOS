import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => true }));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: {} }));
vi.mock('@/lib/drive/drive', () => ({}));
vi.mock('@/lib/drive/drive-api', () => ({}));
const { soon } = await import('./backup-here');

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test('a dialog waits two seconds for the record, and a later answer is none', async () => {
    let answer!: (value: string) => void;
    const settled = vi.fn();
    void soon(new Promise<string>((resolve) => (answer = resolve))).then(settled);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(null);
    answer('late');
    await vi.runAllTimersAsync();
    expect(settled).toHaveBeenCalledTimes(1);

    await expect(soon(Promise.resolve('in time'))).resolves.toBe('in time');
    await expect(soon(Promise.reject(new Error('Offline.')))).rejects.toThrow('Offline.');
});
