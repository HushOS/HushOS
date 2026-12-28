import type { UploadItem } from '@hushos/drive/transfers';
import { SignedOutError } from '@hushos/drive/transfers';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * How much of the files being encrypted again the tab holds at once. `hold` stands for one that is read and
 * queued: it goes on once there is room, and its bytes are held until its upload is through.
 */

const queue = vi.hoisted(() => ({
    uploads: [] as Partial<UploadItem>[],
    hear: () => {},
}));
vi.mock('@/lib/drive/transfers/transfers', () => ({
    transfers: {
        getState: () => ({ uploads: queue.uploads }),
        subscribe: (listener: () => void) => {
            queue.hear = listener;
        },
    },
}));
const { COPIES_FAILED, COPY_ROOM_BYTES, roomForCopy } = await import('./copy-room');
const MB = 1024 * 1024;
const tick = () => new Promise((resolve) => setTimeout(resolve));
const say = (id: string, change: Partial<UploadItem>) => {
    queue.uploads = queue.uploads.map((item) => (item.id === id ? { ...item, ...change } : item));
    queue.hear();
};
async function hold(id: string, size: number) {
    const room = await roomForCopy(size, () => true);
    queue.uploads = [...queue.uploads, { id, status: 'queued', needsFile: false }];
    room.heldBy(id, size);
}
beforeEach(async () => {
    // What the test before still held is gone with its uploads.
    queue.uploads = [];
    queue.hear();
    await tick();
});

test('twenty files of 60 MB: never more than fit are held, and all of them go in the end', async () => {
    const files = Array.from({ length: 20 }, (_, n) => `file-${n}`);
    let most = 0;
    const heldNow = () => queue.uploads.filter(({ status }) => status !== 'done').length * 60 * MB;
    const run = (async () => {
        for (const id of files) {
            await hold(id, 60 * MB);
            most = Math.max(most, heldNow());
        }
    })();
    for (const id of files) {
        await vi.waitFor(() => expect(queue.uploads.some((item) => item.id === id)).toBe(true));
        await tick();
        say(id, { status: 'done' });
    }
    await run;
    expect(queue.uploads).toHaveLength(20);
    expect(most).toBe(240 * MB);
    expect(most).toBeLessThanOrEqual(COPY_ROOM_BYTES);
});

test('the largest file allowed goes, alone, and so does one after a read that failed', async () => {
    const failed = await roomForCopy(200 * MB, () => true);
    let went = false;
    const largest = hold('largest', COPY_ROOM_BYTES).then(() => void (went = true));
    await tick();
    expect(went).toBe(false);
    failed.release();
    await largest;
    let next = false;
    void hold('next', 1).then(() => void (next = true));
    say('largest', { status: 'paused' });
    await tick();
    expect(next).toBe(false);
    say('largest', { status: 'cancelled' });
    await vi.waitFor(() => expect(next).toBe(true));
});

/* A failed one keeps its bytes for another try: read on, a full family's hundred videos would all be held. */
test('where only failed ones are left it says so, rather than wait for ever or read on', async () => {
    await hold('first', 200 * MB);
    const second = hold('second', 100 * MB);
    second.catch(() => {});
    say('first', { status: 'failed' });
    await expect(second).rejects.toThrow(COPIES_FAILED);
    // Its bytes gone too, there is room again.
    say('first', { needsFile: true });
    await hold('third', 100 * MB);
    expect(queue.uploads.at(-1)).toMatchObject({ id: 'third' });
});

test('one that waited through a sign-out reads nothing for whoever is signed in then', async () => {
    await hold('first', 200 * MB);
    let current = true;
    const waiting = roomForCopy(100 * MB, () => current);
    waiting.catch(() => {});
    await tick();
    current = false;
    queue.uploads = [];
    queue.hear();
    await expect(waiting).rejects.toBeInstanceOf(SignedOutError);
});

describe('a file that is another size by the time it is read', () => {
    test('a larger one waits again until that fits, and says so', async () => {
        await hold('first', 200 * MB);
        const room = await roomForCopy(10 * MB, () => true);
        expect(await room.fit(50 * MB)).toBe(false);
        let waited: boolean | null = null;
        void room.fit(100 * MB).then((did) => (waited = did));
        await tick();
        expect(waited).toBeNull();
        say('first', { status: 'done' });
        await vi.waitFor(() => expect(waited).toBe(true));
        // It counts at its new size from here on.
        let next = false;
        const after = roomForCopy(200 * MB, () => true);
        void after.then(() => (next = true));
        await tick();
        expect(next).toBe(false);
        room.release();
        (await after).release();
    });

    test('two that each need the other’s room don’t wait for ever', async () => {
        const rooms = [
            await roomForCopy(100 * MB, () => true),
            await roomForCopy(100 * MB, () => true),
        ];
        const went: number[] = [];
        rooms.forEach((room, at) => void room.fit(COPY_ROOM_BYTES).then(() => went.push(at)));
        await vi.waitFor(() => expect(went).toHaveLength(1));
        rooms[went[0]!]!.release();
        await vi.waitFor(() => expect(went).toHaveLength(2));
        rooms[went[1]!]!.release();
    });
});

/* After a reload they go on by themselves, each held in memory again, and nobody here waited for them. */
test('copies from before a reload count while they hold their bytes', async () => {
    const restored = { id: 'restored', origin: 'copy', size: 200 * MB } as const;
    const opening = { status: 'paused', needsFile: true, hasHandle: true, error: null } as const;
    let went = false;
    queue.uploads = [{ ...restored, ...opening }];
    const next = hold('next', 100 * MB).then(() => void (went = true));
    await tick();
    expect(went).toBe(false);
    say('restored', { status: 'uploading', needsFile: false });
    await tick();
    expect(went).toBe(false);
    say('restored', { status: 'done' });
    await next;
    // One that couldn't be opened, or is a file of the disk's, holds nothing.
    for (const other of [
        { ...restored, ...opening, error: 'This copy couldn’t be read just now. Try again.' },
        { ...restored, status: 'uploading', needsFile: false, origin: 'file' },
    ] as const) {
        queue.uploads = [other];
        queue.hear();
        await hold('after', 100 * MB);
    }
});

/* Between its queueing and its hold's word on it, a copy looks like two: nobody waits on that. */
test('one that was counted twice for a moment keeps nobody waiting', async () => {
    const room = await roomForCopy(100 * MB, () => true);
    const own = { id: 'own', origin: 'copy', status: 'queued', needsFile: false } as const;
    queue.uploads = [{ ...own, size: 100 * MB }];
    let went = false;
    const next = hold('next', 100 * MB).then(() => void (went = true));
    await tick();
    room.heldBy('own', 100 * MB);
    await tick();
    expect(went).toBe(true);
    await next;
});
