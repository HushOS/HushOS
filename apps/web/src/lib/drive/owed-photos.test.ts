import type { OwedPhoto } from '@hushos/drive/transfers';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type {
    owedPhotos as owedPhotosType,
    payOwedPhotos as payOwedPhotosType,
} from './owed-photos';

/* What a file's record is still owed of a version that landed without it: kept until it is in. */

const drive = vi.hoisted(() => ({ payPhoto: vi.fn() }));
const account = vi.hoisted(() => ({ userId: 'me' as string | null, open: true, moved: false }));
/* What the folder says to a change: undefined for one that is no family's, or whose family isn't open. */
const family = vi.hoisted(() => ({ refuses: undefined as string | null | undefined }));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => drive,
    refuseChange: () => family.refuses,
}));
vi.mock('@/lib/auth/auth-view', () => ({ isLeaving: () => false }));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { store: { getState: () => ({ unlockedUserId: account.userId }) } },
}));
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: { open: () => account.open, onSignedOut: () => {} },
    sessionNow: () => () => !account.moved,
}));

const MINUTE = 60_000;
const owed = (nodeId: string, versionId = 'v1'): OwedPhoto => ({
    workspaceId: 'ws',
    nodeId,
    parentId: 'folder',
    versionId,
    photo: `of ${versionId}`,
});
let owedPhotos: typeof owedPhotosType;
let payOwedPhotos: typeof payOwedPhotosType;
/* One look at the feed, once the rest since the last is over. */
const look = async () => {
    vi.advanceTimersByTime(MINUTE);
    await payOwedPhotos();
};

beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    Object.assign(account, { userId: 'me', open: true, moved: false });
    drive.payPhoto.mockReset().mockResolvedValue('waits');
    family.refuses = undefined;
    vi.resetModules();
    ({ owedPhotos, payOwedPhotos } = await import('./owed-photos'));
});
afterEach(() => vi.useRealTimers());

test('is asked for again until it is in, by a page opened later too', async () => {
    owedPhotos.add(owed('a'));
    await look();
    expect(owedPhotos.has('a')).toBe(true);
    vi.resetModules();
    ({ owedPhotos, payOwedPhotos } = await import('./owed-photos'));
    drive.payPhoto.mockResolvedValue('paid');
    await look();
    expect(drive.payPhoto).toHaveBeenLastCalledWith(expect.objectContaining(owed('a')));
    expect(owedPhotos.has('a')).toBe(false);
    drive.payPhoto.mockClear();
    await look();
    expect(drive.payPhoto).not.toHaveBeenCalled();
});

test('for a version not there yet waits for it to land, and goes once another took its place', async () => {
    owedPhotos.add(owed('a'));
    drive.payPhoto.mockResolvedValue('other');
    await look();
    expect(owedPhotos.has('a')).toBe(true);
    vi.advanceTimersByTime(10 * MINUTE);
    await payOwedPhotos();
    expect(owedPhotos.has('a')).toBe(false);
});

const HOUR = 60 * MINUTE;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const lookAfter = async (hours: number) => {
    vi.advanceTimersByTime(hours * HOUR);
    await payOwedPhotos();
};
test('for a version the server may still publish by itself waits for a day past its end, when that job may still be behind', async () => {
    owedPhotos.add({ ...owed('a'), landsBy: inHours(2) });
    drive.payPhoto.mockResolvedValue('other');
    await lookAfter(25);
    expect(owedPhotos.has('a')).toBe(true);
    await lookAfter(2);
    expect(owedPhotos.has('a')).toBe(false);
});
test('and for longer where its upload was given more time, also while it is looked up', async () => {
    owedPhotos.add({ ...owed('a'), landsBy: inHours(2) });
    owedPhotos.add({ ...owed('b', 'v2'), landsBy: inHours(2) });
    vi.advanceTimersByTime(HOUR);
    owedPhotos.lasts('v1', inHours(24));
    drive.payPhoto.mockImplementation(async ({ versionId }: OwedPhoto) => {
        if (versionId === 'v2') owedPhotos.lasts('v2', inHours(24));
        return 'other';
    });
    await lookAfter(26);
    expect([owedPhotos.has('a'), owedPhotos.has('b')]).toEqual([true, true]);
    drive.payPhoto.mockResolvedValue('other');
    await lookAfter(49);
    expect([owedPhotos.has('a'), owedPhotos.has('b')]).toEqual([false, false]);
});
test('of a version on its way outlives a later save that came to nothing, and goes once a later one is in', async () => {
    const asked = () => drive.payPhoto.mock.calls.map(([note]) => (note as OwedPhoto).versionId);
    owedPhotos.add({ ...owed('a', 'v1'), landsBy: inHours(24) });
    owedPhotos.add({ ...owed('a', 'v2'), landsBy: inHours(24) });
    owedPhotos.drop('v2');
    await look();
    expect(asked()).toEqual(['v1']);
    for (const version of ['v2', 'v3'])
        owedPhotos.add({ ...owed('a', version), landsBy: inHours(24) });
    owedPhotos.paid(owed('a', 'v2'));
    drive.payPhoto.mockClear();
    await look();
    expect(asked()).toEqual(['v3']);
});

test('of a family’s folder is asked for only of that folder, open and accepted here', async () => {
    family.refuses = null;
    owedPhotos.add(owed('a'));
    vi.advanceTimersByTime(60 * MINUTE);
    // This account's own drive answers for a family not open yet: there, the file is gone.
    drive.payPhoto.mockResolvedValue('other');
    for (const refuses of [undefined, 'Still checking this family.']) {
        family.refuses = refuses;
        await look();
    }
    expect(drive.payPhoto).not.toHaveBeenCalled();
    expect(owedPhotos.has('a')).toBe(true);
    family.refuses = null;
    drive.payPhoto.mockResolvedValue('paid');
    await look();
    expect(owedPhotos.has('a')).toBe(false);
});

test('is given up at once where the record isn’t this person’s to write, and after a month whatever the reason', async () => {
    owedPhotos.add(owed('a'));
    drive.payPhoto.mockResolvedValue('refused');
    await look();
    expect(owedPhotos.has('a')).toBe(false);
    owedPhotos.add(owed('b'));
    drive.payPhoto.mockResolvedValue('waits');
    vi.advanceTimersByTime(29 * 24 * 60 * MINUTE);
    await look();
    expect(owedPhotos.has('b')).toBe(true);
    vi.advanceTimersByTime(24 * 60 * MINUTE);
    await look();
    expect(owedPhotos.has('b')).toBe(false);
});

test('is given up where this person may no longer write, not where a manager paused them or nobody answered', async () => {
    const { DriveApiError } = await import('@hushos/drive/api');
    owedPhotos.add(owed('a'));
    for (const [error, kept] of [
        [new TypeError('Failed to fetch'), true],
        [new DriveApiError('Paused.', 'held', 403), true],
        [new DriveApiError('You can only view this.', 'forbidden', 403), false],
    ] as const) {
        drive.payPhoto.mockRejectedValue(error);
        await look();
        expect(owedPhotos.has('a')).toBe(kept);
    }
});

test('of a later save is never taken away by the answer for the one before', async () => {
    owedPhotos.add(owed('a', 'v1'));
    drive.payPhoto.mockImplementation(async () => {
        owedPhotos.add(owed('a', 'v2'));
        return 'paid';
    });
    await look();
    expect(owedPhotos.has('a')).toBe(true);
    drive.payPhoto.mockReset().mockResolvedValue('paid');
    await look();
    expect(drive.payPhoto.mock.calls).toEqual([[expect.objectContaining(owed('a', 'v2'))]]);
});

test('is another account’s business, and is never written after a sign-out', async () => {
    owedPhotos.add(owed('a'));
    account.userId = 'someone else';
    expect(owedPhotos.has('a')).toBe(false);
    await look();
    expect(drive.payPhoto).not.toHaveBeenCalled();
    Object.assign(account, { userId: 'me', open: false });
    localStorage.clear();
    expect(() => owedPhotos.add(owed('b'))).toThrow();
    expect(localStorage.length).toBe(0);
});

test('keeps the newest hundred', () => {
    for (let index = 0; index <= 100; index++) {
        vi.advanceTimersByTime(1);
        owedPhotos.add(owed(`file ${index}`, `version ${index}`));
    }
    const kept = [0, 1, 100].map((index) => owedPhotos.has(`file ${index}`));
    expect(kept).toEqual([false, true, true]);
});
