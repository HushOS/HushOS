import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveApiError, type DriveApi } from './api';
import { createMemoryJournal } from './journal';
import { MAKING_ROOM } from './making-room';
import type { MemoryFile } from './transfers';
import { CHUNK, fakeFile, fakeStash, harness, node, settle } from './transfers.harness';

/*
 * An upload into a drive that has no room until earlier versions are cleared (making-room.ts): it waits for as long
 * as that takes, in nobody's way, and only the person ends it.
 */

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const MINUTE = 60_000;
const WORDS = 'Making room. Try again in a few minutes.';
const refusal503 = (data?: unknown) => new DriveApiError(WORDS, 'unavailable', 503, data);
const full = () => refusal503({ retryInSeconds: 60 });
const root = node('root', null);

function bench(options: Parameters<typeof harness>[0] = {}) {
    const h = harness({ random: () => 0.5, ...options });
    const drive = {
        /* What a begin is refused with; null lets it in. */
        refuses: full as () => Error | null,
        /* Each request, whole. */
        asked: [] as string[],
    };
    const api = h.api as unknown as DriveApi;
    const begin = api.beginUpload.bind(api);
    api.beginUpload = async (ws, input) => {
        drive.asked.push(JSON.stringify(input));
        const refused = drive.refuses();
        if (refused) throw refused;
        return begin(ws, input);
    };
    return {
        ...h,
        drive,
        add: () => h.manager.enqueue([{ file: fakeFile(2 * CHUNK), parent: root }])[0]!,
    };
}

describe('an upload whose drive is making room', () => {
    test('waits longer than any refusal has tries, asks for the same every minute, and goes by itself', async () => {
        const b = bench();
        const id = b.add();
        await settle(45 * MINUTE);
        expect(b.item(id)).toMatchObject({
            status: 'preparing',
            waitingFor: MAKING_ROOM,
            error: null,
        });
        expect(b.drive.asked.length).toBeGreaterThan(40);
        expect(b.drive.asked.length).toBeLessThan(47);
        expect(new Set(b.drive.asked).size).toBe(1);
        b.drive.refuses = () => null;
        await settle(2 * MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'done', waitingFor: null, error: null });
        expect(b.server.completed).toHaveLength(1);
    });

    test('Cancel ends it at once, and it is not asked for again', async () => {
        const b = bench();
        const id = b.add();
        await settle(5_000);
        const asked = b.drive.asked.length;
        await b.manager.cancel(id);
        await settle(0);
        expect(b.item(id)?.status ?? 'cancelled').toBe('cancelled');
        b.drive.refuses = () => null;
        await settle(10 * MINUTE);
        expect(b.drive.asked).toHaveLength(asked);
        expect(b.server.completed).toEqual([]);
        expect(b.journal.entries.size + b.journal.queued.size).toBe(0);
    });

    test.each([
        ['the storage is full', new DriveApiError('No room.', 'over-quota', 402), 1, 'over-quota'],
        // All the tries the bench gives.
        ['the same 503 with no word of when to ask again', refusal503(), 3, 'unavailable'],
    ])('%s: that still ends it, also after a wait', async (_what, refusal, tries, code) => {
        const b = bench();
        const id = b.add();
        await settle(5 * MINUTE + 1_000);
        const before = b.drive.asked.length;
        b.drive.refuses = () => refusal;
        await settle(20 * MINUTE);
        expect(b.item(id)).toMatchObject({
            status: 'failed',
            error: refusal.message,
            errorCode: code,
            waitingFor: null,
        });
        expect(b.drive.asked.length - before).toBe(tries);
    });

    test('an editor’s save doesn’t wait: it says so at once, and not as an outage', async () => {
        const file = {
            ...node('n-1'),
            kind: 'file' as const,
            currentVersion: { id: 'v1' } as never,
        };
        const b = bench({ openNodes: async () => ({ parent: root, replaces: file }) });
        const [id] = b.manager.enqueue([
            {
                file: fakeFile(CHUNK),
                parent: root,
                replaces: file,
                produced: { startedFrom: 'v1', editSession: { id: 's', amends: null } },
            },
        ]);
        await settle(1_000);
        expect(b.item(id!)).toMatchObject({ status: 'failed', error: WORDS, errorCode: null });
        expect(b.drive.asked).toHaveLength(1);
    });

    test('a copy whose tab is reloaded meanwhile is taken up again, and lands once', async () => {
        const stash = fakeStash();
        const journal = createMemoryJournal();
        const bytes = new Uint8Array(CHUNK);
        stash.bytes.set('copy-1', bytes);
        const file: MemoryFile = {
            kind: 'memory',
            name: 'copy.bin',
            size: CHUNK,
            type: '',
            lastModified: 0,
            parts: [bytes.slice()],
        };
        const first = bench({ stash, journal });
        first.manager.enqueue([{ file, parent: root, origin: 'copy', stash: 'copy-1' }]);
        await settle(5 * MINUTE);
        expect(first.state().uploads[0]!.waitingFor).toBe(MAKING_ROOM);
        first.manager.invalidate();
        const second = bench({ stash, journal, uploadsFrom: 10 });
        await second.manager.restore();
        await settle(2 * MINUTE);
        expect(second.state().uploads).toMatchObject([
            { name: 'copy.bin', waitingFor: MAKING_ROOM },
        ]);
        second.drive.refuses = () => null;
        await settle(2 * MINUTE);
        expect(second.state().uploads).toMatchObject([{ name: 'copy.bin', status: 'done' }]);
        expect([first, second].flatMap((each) => each.server.completed)).toHaveLength(1);
    });
});
