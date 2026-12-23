import type { AddPage } from '@hushos/drive/add-links-client';
import { DriveApiError } from '@hushos/drive/api';
import type { Rpc } from '@hushos/drive/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
    createSender,
    PasswordNeeded,
    sendMoreIn,
    wouldLose,
    type ReadyFile,
    type Sender,
} from './sender';

/*
 * What the page does with each answer of the server, against a server that keeps to its own rules:
 * five files open at once, an id begun once, every piece there before a file is whole.
 */

const refused = (status: number, code: DriveApiError['code'] = 'conflict', data?: unknown) =>
    new DriveApiError(`${status}`, code, status, data);
const START = Date.parse('2026-12-23T10:00:00.000Z');
const MINUTE = 60_000;
beforeEach(() => void vi.useFakeTimers({ now: START }));
afterEach(() => void vi.useRealTimers());

function setUp() {
    const open = new Map<string, { objectId: string; pieces: number }>();
    /* What each call answers instead, the first time or as long as it says so. */
    const say: {
        begin?: (size: number) => Error | undefined;
        complete?: () => Error | undefined;
        piece?: () => object | undefined;
    } = {};
    const log = {
        begun: [] as string[],
        received: [] as { name: string; from: string | null }[],
        cancelled: [] as string[],
        most: 0,
        reopened: 0,
        /* Each key's pieces as sent: the bytes under one key and piece must never differ. */
        sealed: new Map<string, Set<string>>(),
        asked: [] as { name: string; keepLocation: boolean }[],
    };
    const content = new Map<string, string>();
    let ids = 0;
    const pageOf = (): AddPage => {
        const sealed = new Map<string, { name: string; from: string | null; size: number }>();
        return {
            title: '',
            prepare: async (
                size: number,
                { name, from }: { name: string; from: string | null },
            ) => {
                const id = `drop-${++ids}`;
                sealed.set(id, { name, from, size });
                const chunkCount = Math.max(1, Math.ceil(size / 10));
                return {
                    id,
                    objectId: `object-${ids}:${name}`,
                    chunkCount,
                    ciphertextSize: `${size}`,
                };
            },
            begin: async ({ id, objectId }: { id: string; objectId: string }) => {
                log.begun.push(id);
                const error = say.begin?.(sealed.get(id)!.size);
                if (error) throw error;
                if (open.size >= 5) throw refused(429);
                open.set(id, { objectId, pieces: 0 });
                log.most = Math.max(log.most, open.size);
                return pieces();
            },
            partUrls: async () => pieces(),
            complete: async (id: string, parts: unknown[]) => {
                const error = say.complete?.();
                if (error) {
                    if (error instanceof DriveApiError) open.delete(id);
                    throw error;
                }
                const { name, from, size } = sealed.get(id)!;
                if (!open.has(id)) throw refused(404, 'not-found');
                expect(parts).toHaveLength(Math.max(1, Math.ceil(size / 10)));
                open.delete(id);
                log.received.push({ name, from });
                return { received: true };
            },
            cancel: async (id: string) => {
                log.cancelled.push(id);
                open.delete(id);
                return { cancelled: true };
            },
            report: async () => ({ report: { id: '' }, duplicate: false }),
        } as unknown as AddPage;
    };
    const pieces = () => ({
        parts: Array.from({ length: 64 }, (_, at) => ({
            partNumber: at + 1,
            length: 10,
            url: `https://store/${at + 1}`,
        })),
        urlExpiresAt: new Date(Date.now() + 60 * MINUTE).toISOString(),
    });
    const rpc = (async (
        operation: string,
        { objectId, index }: { objectId: string; index: number },
    ) => {
        if (operation === 'driveUploadEncrypt') {
            const digest = content.get(objectId.split(':')[1]!) ?? 'as chosen';
            const key = `${objectId}/${index}`;
            log.sealed.set(key, (log.sealed.get(key) ?? new Set()).add(digest));
            return { digest };
        }
        if (operation === 'driveUploadSend') {
            await new Promise((resolve) => setTimeout(resolve, 100));
            const key = `${objectId}/${index}`;
            expect(log.sealed.get(key)?.size, 'one key, one text').toBe(1);
            return say.piece?.() ?? { ok: true, etag: 'etag', bytes: 10 };
        }
        return {};
    }) as unknown as Rpc;
    const choices = { from: null as string | null, keepLocation: false };
    const line = { off: false };
    const again: { fails?: Error } = {};
    const sender = createSender({
        page: pageOf(),
        rpc,
        ready: async (file, { keepLocation }): Promise<ReadyFile | null> => {
            if (line.off) throw new TypeError('Failed to fetch dynamically imported module');
            log.asked.push({ name: file.name, keepLocation });
            if (file.name.endsWith('.mov') && !keepLocation) return null;
            return {
                name: file.name,
                mime: null,
                modified: null,
                size: file.size,
                bytes: file,
                thumbnail: null,
            };
        },
        reopen: async () => {
            log.reopened++;
            if (again.fails) throw again.fails;
            return pageOf();
        },
        from: () => choices.from,
        keepLocation: () => choices.keepLocation,
        offline: () => line.off,
        random: () => 0.5,
    });
    return { sender, line, log, say, open, content, choices, again, pageOf };
}
const file = (name: string, size = 10) => new File(['x'.repeat(size)], name);
const statuses = (sender: Sender) => sender.getState().items.map(({ status }) => status);
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000);
/* What makes a file ready is loaded with the first one, and that needs a line too. */
test('chosen without a connection, files wait for one', async () => {
    const { sender, log, line } = setUp();
    line.off = true;
    sender.add([file('a.txt'), file('b.txt')]);
    await seconds(120);
    expect(statuses(sender)).toEqual(['preparing', 'preparing']);
    line.off = false;
    window.dispatchEvent(new Event('online'));
    await seconds(5);
    expect(statuses(sender)).toEqual(['sent', 'sent']);
    expect(log.received).toHaveLength(2);
});

const once = (error: Error) => {
    let left = 1;
    return () => (left-- > 0 ? error : undefined);
};

test('twelve files go five at a time, and the server never has to refuse one', async () => {
    const { sender, log } = setUp();
    sender.add(Array.from({ length: 12 }, (_, at) => file(`${at}.txt`, 25)));
    await seconds(10);
    expect(new Set(statuses(sender))).toEqual(new Set(['sent']));
    expect(log.received).toHaveLength(12);
    expect(log.most).toBe(5);
    expect(log.begun).toHaveLength(12);
});

test('told to wait 40 minutes, it asks for nothing until then and goes on by itself', async () => {
    const { sender, log, say } = setUp();
    say.begin = () =>
        Date.now() < START + 40 * MINUTE
            ? refused(429, 'conflict', {
                  retryInSeconds: (START + 40 * MINUTE - Date.now()) / 1000,
              })
            : undefined;
    sender.add([file('a.txt'), file('b.txt')]);
    await seconds(1);
    const { pause } = sender.getState();
    expect(pause).toEqual({ why: 'later', until: START + 40 * MINUTE });
    expect(statuses(sender)).toEqual(['waiting', 'waiting']);
    expect(wouldLose(sender.getState())).toBe(true);
    const asked = log.begun.length;
    // One chosen meanwhile waits like the others.
    sender.add([file('c.txt')]);
    await seconds(39 * 60);
    expect(log.begun).toHaveLength(asked);
    await seconds(65);
    expect(statuses(sender)).toEqual(['sent', 'sent', 'sent']);
});

test('the minutes left are rounded up, and never none', () => {
    expect(sendMoreIn(START + 40 * MINUTE, START)).toBe('You can send more in 40 minutes.');
    expect(sendMoreIn(START + 40 * MINUTE, START + 38.5 * MINUTE)).toBe(
        'You can send more in 2 minutes.',
    );
    expect(sendMoreIn(START, START + MINUTE)).toBe('You can send more in 1 minute.');
});

test('too many at once is asked again for as long as it takes, and more slowly each time', async () => {
    const { sender, log, say } = setUp();
    say.begin = () => (Date.now() < START + 5 * MINUTE ? refused(429) : undefined);
    sender.add([file('a.txt')]);
    await seconds(4 * 60);
    expect(sender.getState().pause).toBeNull();
    expect(log.begun.length).toBeLessThan(20);
    await seconds(3 * 60);
    expect(statuses(sender)).toEqual(['sent']);
});

test('no room for one file: smaller ones still go, larger ones aren’t asked for, all stay chosen', async () => {
    const { sender, log, say } = setUp();
    let room = 50;
    say.begin = (size) => (size > room ? refused(402, 'over-quota') : undefined);
    sender.add([file('big', 100)]);
    await seconds(1);
    const asked = log.begun.length;
    sender.add([file('bigger', 200), file('small', 10)]);
    await seconds(2);
    expect(statuses(sender)).toEqual(['full', 'full', 'sent']);
    expect(log.begun).toHaveLength(asked + 1);
    room = 1000;
    sender.tryFull();
    await seconds(5);
    expect(statuses(sender)).toEqual(['sent', 'sent', 'sent']);
});

test('a visit the server ended is opened again once for all its files, and they go on', async () => {
    const { sender, log, say } = setUp();
    say.begin = () => (log.reopened ? undefined : refused(403, 'forbidden'));
    sender.add([file('a.txt'), file('b.txt'), file('c.txt')]);
    await seconds(3);
    expect(log.reopened).toBe(1);
    expect(statuses(sender)).toEqual(['sent', 'sent', 'sent']);
});

test('a new password is waited for with everything chosen, and then all of it goes', async () => {
    const { sender, say, again, pageOf } = setUp();
    again.fails = new PasswordNeeded();
    say.complete = () => refused(403, 'forbidden');
    sender.add([file('a.txt'), file('b.txt')]);
    await seconds(2);
    expect(sender.getState().pause).toEqual({ why: 'password' });
    expect(statuses(sender)).toEqual(['waiting', 'waiting']);
    say.complete = undefined;
    sender.resume(pageOf());
    await seconds(2);
    expect(sender.getState().pause).toBeNull();
    expect(statuses(sender)).toEqual(['sent', 'sent']);
});

test('a link that keeps ending its visits isn’t opened for ever', async () => {
    const { sender, log, say } = setUp();
    say.complete = () => refused(403, 'forbidden');
    sender.add([file('a.txt')]);
    await seconds(60);
    expect(log.reopened).toBeLessThan(5);
    expect(sender.getState().pause).toEqual({ why: 'gone' });
});

test('a link that ended takes nothing more, and what it has stays said', async () => {
    const { sender, log, say } = setUp();
    sender.add([file('a.txt')]);
    await seconds(1);
    say.begin = () => refused(404, 'not-found');
    sender.add([file('b.txt'), file('c.txt')]);
    await seconds(1);
    const asked = log.begun.length;
    await seconds(600);
    expect(log.begun).toHaveLength(asked);
    expect(sender.getState().pause).toEqual({ why: 'gone' });
    expect(statuses(sender)).toEqual(['sent', 'waiting', 'waiting']);
    // Nothing on it can be saved by staying.
    expect(wouldLose(sender.getState())).toBe(false);
});

test('one that arrived in part goes again whole, under a new key', async () => {
    const { sender, log, say } = setUp();
    say.complete = once(refused(409, 'invalid'));
    sender.add([file('a.txt', 25)]);
    await seconds(3);
    expect(statuses(sender)).toEqual(['sent']);
    expect(new Set(log.begun).size).toBe(2);
});

test('one that never arrives whole fails, gives up its place and can be tried again', async () => {
    const { sender, log, say, open } = setUp();
    say.complete = () => refused(409, 'invalid');
    sender.add([file('a.txt')]);
    await seconds(30);
    expect(sender.getState().items[0]).toMatchObject({ status: 'failed' });
    expect(open.size).toBe(0);
    say.complete = undefined;
    sender.retry(sender.getState().items[0]!.id);
    await seconds(3);
    expect(statuses(sender)).toEqual(['sent']);
    expect(log.received).toHaveLength(1);
});

test('a file that changes while it is sent never has two texts under one key', async () => {
    const { sender, log, say, content } = setUp();
    say.piece = () => {
        if (content.has('a.txt')) return undefined;
        content.set('a.txt', 'changed');
        return { ok: false, status: 500, retryable: true, message: '' };
    };
    sender.add([file('a.txt')]);
    await seconds(10);
    expect(statuses(sender)).toEqual(['sent']);
    // The key it began with sealed what was there first; the changed file has one of its own.
    const sent = [...log.sealed.values()].at(-1)!;
    expect([...sent]).toEqual(['changed']);
    expect(new Set(log.begun).size).toBe(2);
});

test('an answer lost at the end is asked for again, not sent again', async () => {
    const { sender, log, say } = setUp();
    say.complete = once(new TypeError('Failed to fetch'));
    sender.add([file('a.txt')]);
    await seconds(5);
    expect(statuses(sender)).toEqual(['sent']);
    expect(log.begun).toHaveLength(1);
});

test('one taken off the list stops, lets go of its place and lets the next go', async () => {
    const { sender, log, open } = setUp();
    sender.add([...Array.from({ length: 5 }, (_, at) => file(`${at}`, 10_000)), file('next')]);
    await vi.advanceTimersByTimeAsync(50);
    expect(statuses(sender).at(-1)).toBe('waiting');
    const [first] = sender.getState().items;
    sender.remove(first!.id);
    await seconds(1);
    expect(sender.getState().items.map(({ name }) => name)).not.toContain('0');
    expect(log.cancelled).toHaveLength(1);
    expect(open.size + log.received.length).toBe(5);
    await seconds(1);
    expect(log.received.map(({ name }) => name)).toEqual(['next']);
});

test('one whose location stays is never sent before the person says so', async () => {
    const { sender, log } = setUp();
    sender.add([file('a.jpg'), file('b.mov'), file('c.mov')]);
    await seconds(2);
    expect(statuses(sender)).toEqual(['sent', 'held', 'held']);
    expect(log.received.map(({ name }) => name)).toEqual(['a.jpg']);
    expect(wouldLose(sender.getState())).toBe(true);
    sender.remove(sender.getState().items[2]!.id);
    sender.sendHeld();
    await seconds(2);
    expect(log.received.map(({ name }) => name)).toEqual(['a.jpg', 'b.mov']);
    expect(log.asked.at(-1)).toEqual({ name: 'b.mov', keepLocation: true });
});

test('a name goes with what is sent from then on, and with nothing before', async () => {
    const { sender, log, choices } = setUp();
    sender.add([file('a')]);
    await seconds(1);
    choices.from = 'Erik';
    sender.add([file('b')]);
    await seconds(1);
    expect(log.received).toEqual([
        { name: 'a', from: null },
        { name: 'b', from: 'Erik' },
    ]);
});

/* What the server says of a begin asked for again, when what the first one began isn't this or has ended. */
test.each([
    [404, 'not-found'],
    [409, 'conflict'],
] as const)(
    'a begin whose answer was lost, then answered %i, starts the file fresh',
    async (status, code) => {
        const { sender, log, say } = setUp();
        const answers = [new TypeError('Failed to fetch'), refused(status, code)];
        say.begin = () => answers.shift();
        sender.add([file('a.txt')]);
        await seconds(20);
        expect(sender.getState().pause).toBeNull();
        expect(statuses(sender)).toEqual(['sent']);
        const [lost, again, fresh] = log.begun;
        expect(log.begun).toHaveLength(3);
        expect(again).toBe(lost);
        expect(fresh).not.toBe(lost);
    },
);

test('told to wait, then asked again after the link ended, it says so', async () => {
    const { sender, say } = setUp();
    const answers = [refused(429, 'conflict', { retryInSeconds: 60 })];
    say.begin = () => answers.shift() ?? refused(404, 'not-found');
    sender.add([file('a.txt')]);
    await seconds(90);
    expect(sender.getState().pause).toEqual({ why: 'gone' });
});
