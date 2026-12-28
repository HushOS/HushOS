import { beforeEach, describe, expect, test, vi } from 'vitest';
import { COPIES_FAILED, COPY_ROOM_BYTES, createCopyRoom } from './copy-room';
import { SignedOutError } from './transfers';

/*
 * How much of the files being encrypted again the tab holds at once. `hold` stands for one that is read and
 * queued: it goes on once there is room, and its bytes are held until its upload is through.
 */

type Copy = { id: string; status: 'moving' | 'paused' | 'failed' | 'gone'; size: number };
let queue: Copy[] = [];
function createRoom() {
    return createCopyRoom({
        limit: COPY_ROOM_BYTES,
        held() {
            const held = { moving: 0, paused: 0, failed: 0 };
            for (const { status, size } of queue) if (status !== 'gone') held[status] += size;
            return held;
        },
        ended: () => new SignedOutError(),
    });
}
let { look, take, roomForCopy } = createRoom();
const MB = 1024 * 1024;
const tick = () => new Promise((resolve) => setTimeout(resolve));
const say = (id: string, status: Copy['status']) => {
    queue = queue.map((copy) => (copy.id === id ? { ...copy, status } : copy));
    look();
};
async function hold(id: string, size: number) {
    const room = await roomForCopy(size, () => true);
    queue = [...queue, { id, status: 'moving', size }];
    room.release();
}
beforeEach(() => {
    queue = [];
    ({ look, take, roomForCopy } = createRoom());
});

test('twenty files of 60 MB: never more than fit are held, and all of them go in the end', async () => {
    const files = Array.from({ length: 20 }, (_, n) => `file-${n}`);
    let most = 0;
    const heldNow = () => queue.filter(({ status }) => status !== 'gone').length * 60 * MB;
    const run = (async () => {
        for (const id of files) {
            await hold(id, 60 * MB);
            most = Math.max(most, heldNow());
        }
    })();
    for (const id of files) {
        await vi.waitFor(() => expect(queue.some((item) => item.id === id)).toBe(true));
        await tick();
        say(id, 'gone');
    }
    await run;
    expect(queue).toHaveLength(20);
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
    say('largest', 'paused');
    await tick();
    expect(next).toBe(false);
    say('largest', 'gone');
    await vi.waitFor(() => expect(next).toBe(true));
});

/* A failed one keeps its bytes for another try: read on, a full family's hundred videos would all be held. */
test('where only failed ones are left it says so, rather than wait for ever or read on', async () => {
    await hold('first', 200 * MB);
    const second = hold('second', 100 * MB);
    second.catch(() => {});
    say('first', 'failed');
    await expect(second).rejects.toThrow(COPIES_FAILED);
    // Its bytes gone too, there is room again.
    say('first', 'gone');
    await hold('third', 100 * MB);
    expect(queue.at(-1)).toMatchObject({ id: 'third' });
});

test('one that waited through a sign-out reads nothing for whoever is signed in then', async () => {
    await hold('first', 200 * MB);
    let current = true;
    const waiting = roomForCopy(100 * MB, () => current);
    waiting.catch(() => {});
    await tick();
    current = false;
    queue = [];
    look();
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
        say('first', 'gone');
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

describe('one that is taken up again, in the same line', () => {
    const waiting = (size: number) => {
        const it = { here: true, said: [] as boolean[], in: false, left: false };
        void take({
            size,
            still: () => it.here,
            waits: (stuck) => void it.said.push(stuck),
        }).then((held) => {
            if (held) it.in = true;
            else it.left = true;
        });
        return it;
    };

    test('goes before whoever came after it, small as they are', async () => {
        await hold('first', 200 * MB);
        const large = waiting(200 * MB);
        const small = waiting(10 * MB);
        await tick();
        expect([large.in, small.in]).toEqual([false, false]);
        expect(large.said.at(-1)).toBe(false);
        say('first', 'gone');
        await tick();
        expect([large.in, small.in]).toEqual([true, true]);
    });

    test('that only the person can make room for holds up nobody, and says so, until they do', async () => {
        await hold('first', 200 * MB);
        say('first', 'paused');
        const large = waiting(200 * MB);
        const small = waiting(10 * MB);
        await tick();
        expect([large.in, small.in]).toEqual([false, true]);
        expect(large.said.at(-1)).toBe(true);
        say('first', 'moving');
        expect(large.said.at(-1)).toBe(false);
        const next = waiting(10 * MB);
        await tick();
        expect(next.in).toBe(false);
    });

    test('that isn’t waited for any more leaves the line, and lets the next one by', async () => {
        await hold('first', 200 * MB);
        const large = waiting(200 * MB);
        const small = waiting(10 * MB);
        large.here = false;
        look();
        await tick();
        expect(large).toMatchObject({ in: false, left: true });
        expect(small.in).toBe(true);
    });
});

test('one that turns out smaller keeps its place, and the rest of it is free', async () => {
    await hold('first', 100 * MB);
    const room = await roomForCopy(100 * MB, () => true);
    let next = false;
    void hold('next', 150 * MB).then(() => (next = true));
    await tick();
    let waited: boolean | null = null;
    void room.fit(80 * MB).then((did) => (waited = did));
    await tick();
    expect([waited, next]).toEqual([false, false]);
    expect(await room.fit(6 * MB)).toBe(false);
    await vi.waitFor(() => expect(next).toBe(true));
});

test('one larger than all of the room goes, by itself', async () => {
    await hold('first', 1);
    let went = false;
    void hold('huge', COPY_ROOM_BYTES + 1).then(() => (went = true));
    await tick();
    expect(went).toBe(false);
    say('first', 'gone');
    await vi.waitFor(() => expect(went).toBe(true), { timeout: 2_000 });
});
