import { DriveApiError } from '@hushos/drive/api';
import { onceRoom } from '@hushos/drive/making-room';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const said = vi.hoisted(() => [] as { title: string }[]);
vi.mock('@/components/ui/toast', () => ({ toast: { add: (one: never) => said.push(one) } }));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => true }));
vi.mock('@/lib/account/device-data', () => ({ onSignedOutElsewhere: () => {} }));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { subscribe: () => {} } } }));
vi.mock('@/lib/drive/transfers/transfers', () => ({ transfers: {} }));
const { copyRun } = await import('./copy-run');
const { toolRunRows } = await import('./tool-run-rows');

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test('a copy says that the drive makes room, and stopping it ends that wait: nothing more is sent', async () => {
    let sent = 0;
    const full = new DriveApiError('Busy', 'unavailable', 503, { retryInSeconds: 600 });
    const copy = copyRun('Copying 2 items', async (went, _still, room) => {
        went(1);
        return onceRoom(room, new AbortController().signal, async () => {
            sent++;
            throw full;
        });
    });
    await vi.advanceTimersByTimeAsync(300);
    const [row] = toolRunRows.getState();
    expect(row!.line).toBe('Making room');
    toolRunRows.cancel(row!.id);
    expect(await copy).toBeNull();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toBe(1);
    expect(said).toMatchObject([{ title: 'Stopped after 1 item' }]);
    expect(toolRunRows.getState()).toEqual([]);
});
