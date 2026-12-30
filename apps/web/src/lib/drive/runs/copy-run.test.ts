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

test('a copy that is stopped is off the list at once, whatever it waits for, and counts no more', async () => {
    let goOn = () => {};
    let went = 0;
    const copy = copyRun('Copying “Plans”', async (say) => {
        say(1);
        await new Promise<void>((done) => (goOn = done));
        say(2);
        went++;
    });
    await vi.advanceTimersByTimeAsync(300);
    toolRunRows.cancel(toolRunRows.getState()[0]!.id);
    expect(await copy).toBeNull();
    expect(toolRunRows.getState()).toEqual([]);
    goOn();
    await vi.advanceTimersByTimeAsync(0);
    expect(went).toBe(0);
    expect(said.splice(0)).toMatchObject([{ title: 'Stopped after 1 item' }]);
});

test('a copy says that the drive makes room, and stopping it ends that wait: nothing more is sent', async () => {
    let sent = 0;
    const full = new DriveApiError('Busy', 'unavailable', 503, { retryInSeconds: 600 });
    const copy = copyRun('Copying 2 items', async (went, room) => {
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
