import type { AddPage } from '@hushos/drive/add-links-client';
import { DriveApiError } from '@hushos/drive/api';
import type { Rpc } from '@hushos/drive/client';
import { createReach } from '@hushos/drive/reach';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
    createSender,
    PasswordNeeded,
    sendMoreIn,
    wouldLose,
    type ReadyFile,
    type Sender,
} from './sender';
import { headline, statusLine } from './words';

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
    /* Received, and still known to the server by the id it was sent under. */
    const waits = new Set<string>();
    const open = new Map<string, { objectId: string; pieces: number }>();
    /* What each call answers instead, the first time or as long as it says so. */
    const say: {
        begin?: (size: number) => Error | undefined;
        /* How long a begin takes. */
        slow?: number;
        /* What sealing a file adds to it. */
        grows?: (name: string) => number;
        /* The server's clock against this device's. */
        clock?: number;
        complete?: () => Error | undefined;
        /* How long it takes to put a file together. */
        finishes?: number;
        /* It took it, and its answer was lost; after that the maker's device took it in. */
        lost?: 'taken' | 'waits';
        /* What came back for a file it took. */
        answers?: () => Promise<unknown>;
        title?: string;
        piece?: () => object | undefined;
    } = {};
    const log = {
        begun: [] as string[],
        received: [] as { name: string; from: string | null }[],
        cancelled: [] as string[],
        most: 0,
        reopened: 0,
        addresses: 0,
        put: 0,
        /* Each key's pieces as sent: the bytes under one key and piece must never differ. */
        sealed: new Map<string, Set<string>>(),
        asked: [] as { name: string; keepLocation: boolean }[],
    };
    const content = new Map<string, string>();
    let ids = 0;
    const pageOf = (): AddPage => {
        const sealed = new Map<string, { name: string; from: string | null; size: number }>();
        return {
            title: say.title ?? '',
            prepare: async (
                size: number,
                { name, from }: { name: string; from: string | null },
            ) => {
                const id = `drop-${++ids}`;
                sealed.set(id, { name, from, size });
                const chunkCount = Math.max(1, Math.ceil(size / 10));
                return {
                    file: {
                        id,
                        objectId: `object-${ids}:${name}`,
                        chunkCount,
                        ciphertextSize: `${size + (say.grows?.(name) ?? 0)}`,
                    },
                    box: { keyEnvelope: `key of ${id}`, body: `body of ${id}` },
                };
            },
            begin: async ({ id, objectId }: { id: string; objectId: string }) => {
                log.begun.push(id);
                if (say.slow) await new Promise((resolve) => setTimeout(resolve, say.slow));
                const error = say.begin?.(sealed.get(id)!.size);
                if (error) throw error;
                if (open.size >= 5) throw refused(429);
                open.set(id, { objectId, pieces: 0 });
                log.most = Math.max(log.most, open.size);
                return pieces();
            },
            partUrls: async () => {
                log.addresses++;
                return pieces();
            },
            complete: async ({ id }: { id: string }, box: unknown, parts: unknown[]) => {
                // Its own, each time it is asked: the server refuses another.
                expect(box).toEqual({ keyEnvelope: `key of ${id}`, body: `body of ${id}` });
                if (say.finishes) await new Promise((resolve) => setTimeout(resolve, say.finishes));
                const error = say.complete?.();
                if (error) {
                    if (error instanceof DriveApiError) open.delete(id);
                    throw error;
                }
                const { name, from, size } = sealed.get(id)!;
                if (waits.has(id)) return say.answers?.() ?? { received: true };
                if (!open.has(id)) throw refused(404, 'not-found');
                expect(parts).toHaveLength(Math.max(1, Math.ceil(size / 10)));
                open.delete(id);
                log.received.push({ name, from });
                if (say.lost) {
                    if (say.lost === 'waits') waits.add(id);
                    if (say.answers) return say.answers();
                    throw new TypeError('Failed to fetch');
                }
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
        urlExpiresAt: new Date(Date.now() + 60 * MINUTE + (say.clock ?? 0)).toISOString(),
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
            log.put++;
            const key = `${objectId}/${index}`;
            expect(log.sealed.get(key)?.size, 'one key, one text').toBe(1);
            return say.piece?.() ?? { ok: true, etag: 'etag', bytes: 10 };
        }
        return {};
    }) as unknown as Rpc;
    const choices = { from: null as string | null };
    const line = { off: false };
    const again: { fails?: Error } = {};
    const questions: number[] = [];
    const reach = createReach({
        ask: async () => {
            questions.push(Date.now());
            return !line.off;
        },
        random: () => 0.5,
    });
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
        reach,
        random: () => 0.5,
    });
    const add = (files: File[], keepLocation = false) => sender.add(files, { keepLocation });
    return { sender, add, line, log, say, open, content, choices, again, pageOf, reach, questions };
}
const file = (name: string, size = 10) => new File(['x'.repeat(size)], name);
const statuses = (sender: Sender) => sender.getState().items.map(({ status }) => status);
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000);
/* What makes a file ready is loaded with the first one, and that needs a line too. */
test('chosen without a connection, files wait for one', async () => {
    const { sender, add, log, line } = setUp();
    line.off = true;
    add([file('a.txt'), file('b.txt')]);
    await seconds(120);
    expect(statuses(sender)).toEqual(['preparing', 'preparing']);
    line.off = false;
    window.dispatchEvent(new Event('online'));
    await seconds(5);
    expect(statuses(sender)).toEqual(['sent', 'sent']);
    expect(log.received).toHaveLength(2);
});

/* As drive-api.ts says it of a `fetch` that threw. */
const noAnswer = () =>
    new DriveApiError('Failed to fetch', 'unavailable', 503, undefined, { unanswered: true });

test.each(['begin', 'piece', 'complete'] as const)(
    'half an hour with nobody there, the browser none the wiser, at %s: it goes on by itself',
    async (step) => {
        const { sender, add, line, log, say, questions } = setUp();
        const failing = {
            begin: () => (line.off ? noAnswer() : undefined),
            complete: () => (line.off ? new TypeError('Load failed') : undefined),
            piece: () => (line.off ? { ok: false, status: 0, retryable: true } : undefined),
        };
        let reached = false;
        const goesOut = <T>(answer: () => T) => {
            if (!reached) line.off = reached = true;
            return answer();
        };
        say[step] = () => goesOut(failing[step] as () => never);
        add([file('a.txt', 45)]);
        await seconds(30 * 60);
        expect(statuses(sender)).toEqual([
            { begin: 'preparing', piece: 'sending', complete: 'finishing' }[step],
        ]);
        const put = log.put;
        expect(put).toBeLessThanOrEqual(5);
        expect(questions.length).toBeLessThan(75);
        line.off = false;
        await seconds(60);
        expect(statuses(sender)).toEqual(['sent']);
        expect(log.received).toHaveLength(1);
        const asked = questions.length;
        await seconds(3600);
        expect(questions).toHaveLength(asked);
    },
);

test('a begin whose answer was lost, and whose time ran out in the outage, ends that try and not the link', async () => {
    const { sender, add, line, log, say } = setUp();
    let first = true;
    say.begin = () => {
        if (line.off) return noAnswer();
        if (!first) return undefined;
        // The server took it, and nothing more is heard for a day.
        line.off = true;
        return noAnswer();
    };
    add([file('a.txt'), file('b.txt')]);
    await seconds(60);
    let gone = true;
    say.begin = () => {
        if (line.off) return noAnswer();
        if (!gone) return undefined;
        gone = false;
        return refused(404, 'not-found');
    };
    first = line.off = false;
    await seconds(120);
    expect(sender.getState().pause).toBeNull();
    expect(statuses(sender)).toEqual(['sent', 'sent']);
    expect(log.received).toHaveLength(2);
});

test('a network that wants signing in to answers for the store as well (511): the file waits', async () => {
    const { sender, add, line, log, say } = setUp();
    say.piece = () => (line.off ? { ok: false, status: 511, retryable: true } : undefined);
    add([file('a.txt', 45)]);
    await vi.advanceTimersByTimeAsync(50);
    line.off = true;
    await seconds(30 * 60);
    expect(statuses(sender)).toEqual(['sending']);
    line.off = false;
    await seconds(60);
    expect(statuses(sender)).toEqual(['sent']);
    expect(log.received).toHaveLength(1);
});

test('the store alone out of reach: the file fails after its tries', async () => {
    const { sender, add, log, say } = setUp();
    say.piece = () => ({ ok: false, status: 0, retryable: true });
    add([file('a.txt')]);
    await seconds(5 * 60);
    expect(statuses(sender)).toEqual(['failed']);
    expect(log.put).toBe(8);
});

test('taken off the list, or the page closed, in an outage: HushOS is asked for no more', async () => {
    for (const how of ['remove', 'close'] as const) {
        const { sender, add, line, say, reach, questions } = setUp();
        line.off = true;
        say.begin = noAnswer;
        add([file('a.txt')]);
        await seconds(5 * 60);
        expect(reach.lost()).toBe(true);
        if (how === 'close') sender.close();
        else sender.remove(sender.getState().items[0]!.id);
        await seconds(0);
        expect(reach.lost()).toBe(false);
        const asked = questions.length;
        await seconds(3600);
        expect(questions).toHaveLength(asked);
    }
});

test('asked by what stands before the server to wait, it does', async () => {
    const { sender, add, log, say } = setUp();
    const at: number[] = [];
    say.begin = () => {
        at.push(Date.now());
        return at.length === 1
            ? new DriveApiError('Slow down.', 'unavailable', 429, undefined, {
                  retryAfterMs: 90_000,
              })
            : undefined;
    };
    add([file('a.txt')]);
    await seconds(120);
    expect(statuses(sender)).toEqual(['sent']);
    expect(at[1]! - at[0]!).toBe(90_000);
    expect(log.received).toHaveLength(1);
});

const once = (error: Error) => {
    let left = 1;
    return () => (left-- > 0 ? error : undefined);
};

test('twelve files go five at a time, and the server never has to refuse one', async () => {
    const { sender, add, log } = setUp();
    add(Array.from({ length: 12 }, (_, at) => file(`${at}.txt`, 25)));
    await seconds(10);
    expect(new Set(statuses(sender))).toEqual(new Set(['sent']));
    expect(log.received).toHaveLength(12);
    expect(log.most).toBe(5);
    expect(log.begun).toHaveLength(12);
});

test('told to wait 40 minutes, it asks for nothing until then and goes on by itself', async () => {
    const { sender, add, log, say } = setUp();
    say.begin = () =>
        Date.now() < START + 40 * MINUTE
            ? refused(429, 'conflict', {
                  retryInSeconds: (START + 40 * MINUTE - Date.now()) / 1000,
              })
            : undefined;
    add([file('a.txt'), file('b.txt')]);
    await seconds(1);
    const { pause } = sender.getState();
    expect(pause).toEqual({ why: 'later', until: START + 40 * MINUTE });
    expect(statuses(sender)).toEqual(['waiting', 'waiting']);
    expect(wouldLose(sender.getState())).toBe(true);
    const asked = log.begun.length;
    // One chosen meanwhile waits like the others.
    add([file('c.txt')]);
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
    const { sender, add, log, say } = setUp();
    say.begin = () => (Date.now() < START + 5 * MINUTE ? refused(429) : undefined);
    add([file('a.txt')]);
    await seconds(4 * 60);
    expect(sender.getState().pause).toBeNull();
    expect(log.begun.length).toBeLessThan(20);
    await seconds(3 * 60);
    expect(statuses(sender)).toEqual(['sent']);
});

test('no room for one file: smaller ones still go, larger ones aren’t asked for, all stay chosen', async () => {
    const { sender, add, log, say } = setUp();
    let room = 50;
    say.begin = (size) => (size > room ? refused(402, 'over-quota') : undefined);
    add([file('big', 100)]);
    await seconds(1);
    const asked = log.begun.length;
    add([file('bigger', 200), file('small', 10)]);
    await seconds(2);
    expect(statuses(sender)).toEqual(['full', 'full', 'sent']);
    expect(log.begun).toHaveLength(asked + 1);
    room = 1000;
    sender.tryFull();
    await seconds(5);
    expect(statuses(sender)).toEqual(['sent', 'sent', 'sent']);
});

test('a visit the server ended is opened again once for all its files, and they go on', async () => {
    const { sender, add, log, say } = setUp();
    say.begin = () => (log.reopened ? undefined : refused(403, 'forbidden'));
    add([file('a.txt'), file('b.txt'), file('c.txt')]);
    await seconds(3);
    expect(log.reopened).toBe(1);
    expect(statuses(sender)).toEqual(['sent', 'sent', 'sent']);
});

test('a new password is waited for with everything chosen, and then all of it goes', async () => {
    const { sender, add, say, again, pageOf } = setUp();
    again.fails = new PasswordNeeded();
    say.complete = () => refused(403, 'forbidden');
    add([file('a.txt'), file('b.txt')]);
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
    const { sender, add, log, say } = setUp();
    say.complete = () => refused(403, 'forbidden');
    add([file('a.txt')]);
    await seconds(60);
    expect(log.reopened).toBeLessThan(5);
    expect(sender.getState().pause).toEqual({ why: 'gone' });
});

test('a link that ended takes nothing more, and what it has stays said', async () => {
    const { sender, add, log, say } = setUp();
    add([file('a.txt')]);
    await seconds(1);
    say.begin = () => refused(404, 'not-found');
    add([file('b.txt'), file('c.txt')]);
    await seconds(1);
    const asked = log.begun.length;
    await seconds(600);
    expect(log.begun).toHaveLength(asked);
    expect(sender.getState().pause).toEqual({ why: 'gone' });
    expect(statuses(sender)).toEqual(['sent', 'waiting', 'waiting']);
    // Nothing on it can be saved by staying.
    expect(wouldLose(sender.getState())).toBe(false);
});

test('begun with the answer lost, and refused when asked again days later, it goes under new ids', async () => {
    const answers = [new TypeError('Failed to fetch'), refused(409)];
    const { sender, say, log, add } = setUp();
    say.begin = () => answers.shift();
    add([file('a.jpg', 20)]);
    await seconds(60);
    expect(log.begun).toEqual(['drop-1', 'drop-1', 'drop-2']);
    expect(log.received).toEqual([{ name: 'a.jpg', from: null }]);
    expect(statuses(sender)).toEqual(['sent']);
});

test('one that arrived in part goes again whole, under a new key', async () => {
    const { sender, add, log, say } = setUp();
    say.complete = once(refused(409, 'invalid'));
    add([file('a.txt', 25)]);
    await seconds(3);
    expect(statuses(sender)).toEqual(['sent']);
    expect(new Set(log.begun).size).toBe(2);
});

test('one that never arrives whole fails, gives up its place and can be tried again', async () => {
    const { sender, add, log, say, open } = setUp();
    say.complete = () => refused(409, 'invalid');
    add([file('a.txt')]);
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
    const { sender, add, log, say, content } = setUp();
    say.piece = () => {
        if (content.has('a.txt')) return undefined;
        content.set('a.txt', 'changed');
        return { ok: false, status: 500, retryable: true, message: '' };
    };
    add([file('a.txt')]);
    await seconds(10);
    expect(statuses(sender)).toEqual(['sent']);
    // The key it began with sealed what was there first; the changed file has one of its own.
    const sent = [...log.sealed.values()].at(-1)!;
    expect([...sent]).toEqual(['changed']);
    expect(new Set(log.begun).size).toBe(2);
});

test('an answer lost at the end is asked for again, not sent again', async () => {
    const { sender, add, log, say } = setUp();
    say.complete = once(new TypeError('Failed to fetch'));
    add([file('a.txt')]);
    await seconds(5);
    expect(statuses(sender)).toEqual(['sent']);
    expect(log.begun).toHaveLength(1);
});

test('one taken off the list stops, lets go of its place and lets the next go', async () => {
    const { sender, add, log, open } = setUp();
    add([...Array.from({ length: 5 }, (_, at) => file(`${at}`, 10_000)), file('next')]);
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

test('taken off while the server makes its place, none of it is sent and the place goes back', async () => {
    const { sender, add, log, say, open } = setUp();
    say.slow = 500;
    add([file('a.txt', 40)]);
    await vi.advanceTimersByTimeAsync(100);
    expect(log.begun).toHaveLength(1);
    sender.remove(sender.getState().items[0]!.id);
    await seconds(3);
    expect(log.put).toBe(0);
    expect(log.cancelled).toEqual(log.begun);
    expect(open.size).toBe(0);
});

test('its end taken and the answer lost, it is asked again and sent once', async () => {
    const { sender, add, log, say } = setUp();
    say.lost = 'waits';
    add([file('a.txt')]);
    await seconds(10);
    expect(statuses(sender)).toEqual(['sent']);
    expect(log.received).toHaveLength(1);
});

test('one that may have arrived isn’t sent again before the person says so', async () => {
    const { sender, add, log, say } = setUp();
    say.lost = 'taken';
    add([file('a.txt')]);
    await seconds(60);
    expect(statuses(sender)).toEqual(['unsure']);
    expect(log.begun).toHaveLength(1);
    expect(wouldLose(sender.getState())).toBe(false);
    say.lost = undefined;
    sender.retry(sender.getState().items[0]!.id);
    await seconds(3);
    expect(statuses(sender)).toEqual(['sent']);
    expect(log.received).toHaveLength(2);
});

test.each([
    ['a line that dropped', new TypeError('Failed to fetch')],
    ['a server in front of ours that gave up', refused(502)],
])('nor, after %s, one whose visit ended before it could be asked again', async (_, lost) => {
    const { sender, add, log, say } = setUp();
    const answers = [lost, refused(403, 'forbidden')];
    say.complete = () => answers.shift();
    add([file('a.txt')]);
    await seconds(60);
    expect(statuses(sender)).toEqual(['unsure']);
    expect(log.begun).toHaveLength(1);
});

/* It took it, and what came back isn't its answer. */
test.each([
    ['cut short', () => Promise.reject(new SyntaxError('Unexpected end of JSON input'))],
    ['a page of the network’s own', () => Promise.resolve('<html>Sign in</html>')],
])('an end whose answer is %s is asked again, and never sent twice', async (_, unread) => {
    const { sender, add, log, say } = setUp();
    say.lost = 'waits';
    say.answers = unread;
    add([file('a.txt')]);
    await seconds(300);
    // Every answer the same: it may be there, and only the person sends it again.
    expect(statuses(sender)).toEqual(['unsure']);
    expect(log.begun).toHaveLength(1);
    say.answers = undefined;
    add([file('b.txt')]);
    await seconds(10);
    expect(statuses(sender)).toEqual(['unsure', 'sent']);
});
test('one read at last says it was sent', async () => {
    const { sender, add, log, say } = setUp();
    let asked = 0;
    say.lost = 'waits';
    say.answers = () =>
        ++asked < 3
            ? Promise.reject(new SyntaxError('Unexpected end of JSON input'))
            : Promise.resolve({ received: true });
    add([file('a.txt')]);
    await seconds(60);
    expect(statuses(sender)).toEqual(['sent']);
    expect(log.received).toHaveLength(1);
});

/* A 409 in no words of the server's: what stands before it said that, and the end may have come through. */
test.each([
    ['at once', []],
    ['after a lost answer', [new TypeError('Failed to fetch')]],
])('nor one a proxy refuses, %s', async (_, before) => {
    const { sender, add, log, say } = setUp();
    const answers = [...before, refused(409, 'unavailable')];
    say.complete = () => answers.shift();
    add([file('a.txt')]);
    await seconds(60);
    expect(statuses(sender)).toEqual(['unsure']);
    expect(log.begun).toHaveLength(1);
});

/* The server refused the file itself, so the lost answer wasn't a yes. */
test('but one the server says didn’t arrive whole goes again by itself', async () => {
    const { sender, add, log, say } = setUp();
    const answers = [new TypeError('Failed to fetch'), refused(409, 'invalid')];
    say.complete = () => answers.shift();
    add([file('a.txt')]);
    await seconds(60);
    expect(statuses(sender)).toEqual(['sent']);
    expect(new Set(log.begun).size).toBe(2);
});

test('a link that ended stops what is on its way as well', async () => {
    const { sender, add, log, say } = setUp();
    add([file('large', 10_000)]);
    await seconds(1);
    say.begin = () => refused(404, 'not-found');
    add([file('b.txt')]);
    await seconds(1);
    expect(sender.getState().pause).toEqual({ why: 'gone' });
    expect(statuses(sender)).toEqual(['waiting', 'waiting']);
    const { put } = log;
    await seconds(60);
    expect(log.put).toBe(put);
    expect(log.cancelled).toHaveLength(1);
});

/* The server has all of it and is putting it together: whether it took it is still to come. */
test.each([
    ['sent', undefined],
    ['unsure', new SyntaxError('Unexpected end of JSON input')],
])('a link that ended while one was finishing: it says so until it is %s', async (end, error) => {
    const { sender, add, say } = setUp();
    say.finishes = 5_000;
    add([file('a.txt')]);
    await seconds(1);
    say.begin = () => refused(404, 'not-found');
    add([file('b.txt')]);
    await seconds(1);
    const state = sender.getState();
    expect(state.pause).toEqual({ why: 'gone' });
    expect(state.items.map((item) => statusLine(item, true))).toEqual([
        'Finishing',
        'Not sent · 10 B',
    ]);
    expect(headline(state, false)).toBe('Sending, 0 of 2 sent');
    expect(wouldLose(state)).toBe(true);
    say.finishes = undefined;
    say.complete = () => error;
    await seconds(300);
    expect(statuses(sender)).toEqual([end, 'waiting']);
    expect(wouldLose(sender.getState())).toBe(false);
});

test('room is counted by what is stored, not by the file that was chosen', async () => {
    const { sender, add, log, say } = setUp();
    // As a HEIC that is a larger JPEG by the time it goes.
    say.grows = (name) => (name === 'photo' ? 200 : 0);
    say.begin = () => (log.begun.length === 1 ? refused(402, 'over-quota') : undefined);
    add([file('photo', 10)]);
    await seconds(1);
    add([file('larger than the photo was', 100), file('larger than it is', 300)]);
    await seconds(3);
    expect(statuses(sender)).toEqual(['full', 'sent', 'full']);
    expect(log.begun).toHaveLength(2);
});

test.each([-3, 3])(
    'on a device whose clock is %i hours off, addresses are used as they come',
    async (hours) => {
        const { sender, add, log, say } = setUp();
        say.clock = hours * 60 * MINUTE;
        add([file('a.txt', 200)]);
        await seconds(5);
        expect(statuses(sender)).toEqual(['sent']);
        expect(log.addresses).toBe(0);
    },
);

/* A phone that slept: this device saw the hour go by. */
test('addresses that ran out are asked for again, and those that never come aren’t for ever', async () => {
    const { sender, add, log, say, pageOf } = setUp();
    let off = true;
    say.piece = () => (off ? { ok: false, status: 500, retryable: true, message: '' } : undefined);
    add([file('a.txt')]);
    await vi.advanceTimersByTimeAsync(150);
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    off = false;
    await seconds(10);
    expect(statuses(sender)).toEqual(['sent']);
    expect(log.addresses).toBe(1);

    const none = { ...pageOf(), begin: async () => ({ parts: [], urlExpiresAt: '' }) };
    let asked = 0;
    const partUrls = async () => (asked++, { parts: [], urlExpiresAt: '' });
    sender.resume({ ...none, partUrls } as unknown as AddPage);
    add([file('b.txt')]);
    await seconds(10);
    expect(statuses(sender)).toEqual(['sent', 'failed']);
    expect(asked).toBeLessThan(10);
});

test('the title is the one of the page as it is open now', async () => {
    const { sender, say, pageOf } = setUp();
    say.title = 'Photos of Saturday';
    sender.resume(pageOf());
    expect(sender.getState().title).toBe('Photos of Saturday');
    expect(sender.page().title).toBe('Photos of Saturday');
});

/* Six chosen with it off, the sixth still waiting for its turn as the switch goes back. */
test('each file keeps the choice about its location it was chosen with', async () => {
    const { add, log } = setUp();
    add(Array.from({ length: 6 }, (_, at) => file(`${at}.jpg`, 200)));
    await vi.advanceTimersByTimeAsync(50);
    expect(log.asked).toHaveLength(5);
    add([file('6.jpg')], true);
    await seconds(10);
    const kept = log.asked.filter(({ keepLocation }) => keepLocation);
    expect(kept.map(({ name }) => name)).toEqual(['6.jpg']);
    expect(log.asked).toHaveLength(7);
});

test('one whose location stays is never sent before the person says so', async () => {
    const { sender, add, log } = setUp();
    add([file('a.jpg'), file('b.mov'), file('c.mov')]);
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
    const { add, log, choices } = setUp();
    add([file('a')]);
    await seconds(1);
    choices.from = 'Erik';
    add([file('b')]);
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
        const { sender, add, log, say } = setUp();
        const answers = [new TypeError('Failed to fetch'), refused(status, code)];
        say.begin = () => answers.shift();
        add([file('a.txt')]);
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
    const { sender, add, say } = setUp();
    const answers = [refused(429, 'conflict', { retryInSeconds: 60 })];
    say.begin = () => answers.shift() ?? refused(404, 'not-found');
    add([file('a.txt')]);
    await seconds(90);
    expect(sender.getState().pause).toEqual({ why: 'gone' });
});
