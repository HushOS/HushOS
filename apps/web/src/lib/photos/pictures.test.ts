// @vitest-environment node
import type { DriveNode } from '@hushos/drive/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPictures, type PictureSource } from './pictures';
import type { KeptThumbnail, ThumbnailStore } from './thumbnail-store';

/*
 * The queue behind the grid: what is on screen comes first and what was scrolled past is never asked for;
 * what this browser kept is opened from there; a lock or a family's going leaves no picture open.
 */

const node = (n: number, workspaceId = 'own') =>
    ({
        id: `file-${n}`,
        workspaceId,
        content: { thumbnailBytes: 100 },
        currentVersion: { id: `v${n}`, contentNonce: 'nonce', plaintextSize: '1000' },
    }) as unknown as DriveNode;
const nodes = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, at) => node(from + at));

let open: Set<string>;
let made = 0;
beforeEach(() => {
    open = new Set();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
        const url = `blob:${++made}`;
        open.add(url);
        return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void open.delete(url));
});
afterEach(() => vi.restoreAllMocks());

function set({ kept = [] as string[], broken = [] as string[] } = {}) {
    const waiting: (() => void)[] = [];
    const calls = { urls: [] as string[][], opened: [] as string[], wrote: [] as string[] };
    const forgot: string[] = [];
    const [paused, down] = [{ on: false }, { on: false }];
    let clock = 0;
    const source: PictureSource = {
        urls: async (_space, versionIds) => {
            calls.urls.push(versionIds);
            if (down.on) throw new Error('Offline.');
            if (paused.on) await new Promise<void>((go) => waiting.push(go));
            return { urls: versionIds.map((versionId) => ({ versionId, url: `u:${versionId}` })) };
        },
        open: async ({ version, keep, ...address }) => {
            const url = 'url' in address ? address.url : null;
            if (typeof url !== 'string' && broken.includes(version.id)) throw new Error('Damaged.');
            calls.opened.push(`${version.id} ${typeof url === 'string' ? 'server' : 'here'}`);
            return {
                plaintext: new Uint8Array(1),
                ...(keep && { sealed: new Uint8Array(2) }),
            };
        },
    };
    const store = {
        read: async (ids) =>
            new Map(ids.filter((id) => kept.includes(id)).map((id) => [id, new Uint8Array(2)])),
        writing: async () => async (rows: readonly KeptThumbnail[]) =>
            void calls.wrote.push(...rows.map(({ versionId }) => versionId)),
        forget: async (space: string) => void forgot.push(space),
    } satisfies ThumbnailStore as ThumbnailStore;
    return {
        pictures: createPictures({ source, store, now: () => clock }),
        calls,
        forgot,
        paused,
        down,
        go: () => waiting.splice(0).forEach((next) => next()),
        later: (ms: number) => void (clock += ms),
    };
}

test('a picture of a file in pieces is read in its piece', async () => {
    const pieces = [{ url: 'p', from: '0', bytes: '9' }];
    const open = vi.fn(async () => ({ plaintext: new Uint8Array(1) }));
    const urls = async (_: string, ids: string[]) => ({
        urls: ids.map((versionId) => ({ versionId, pieces })),
    });
    const store = {
        read: async () => new Map(),
        writing: async () => async () => {},
        forget: async () => {},
    };
    const some = createPictures({ source: { urls, open }, store: store as never });
    some.want(nodes(0, 1));
    await expect.poll(() => some.get('v0')).not.toBeNull();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ pieces, keep: true }));
});

describe('the pictures of what is on screen', () => {
    test('a fast scroll drops what it passed: only what is asked for already and the last screen come', async () => {
        const { pictures, calls, paused, go } = set();
        paused.on = true;
        for (let screen = 0; screen < 40; screen++)
            pictures.want(nodes(screen * 40, screen * 40 + 40));
        await expect.poll(() => calls.urls.length).toBe(2);
        paused.on = false;
        go();
        await expect.poll(() => pictures.get('v1599')).not.toBeNull();
        const asked = calls.urls.flat();
        expect(asked).toHaveLength(80);
        expect(asked).not.toContain('v800');
        for (let last = 1560; last < 1600; last++) expect(pictures.get(`v${last}`)).not.toBeNull();
    });

    /* A list that closes after another view asked, as a dialog does once it has faded, takes nothing from it. */
    test('letting go ends what was asked for, but not what somebody else wants by then', async () => {
        const { pictures, calls } = set();
        pictures.want(nodes(0, 100))();
        await expect.poll(() => pictures.get('v47')).not.toBeNull();
        await new Promise((resolve) => setTimeout(resolve, 20));
        // Only what was on its way already.
        expect(calls.urls.flat()).toHaveLength(48);
        const letGo = pictures.want(nodes(200, 210));
        pictures.want(nodes(300, 400));
        letGo();
        await expect.poll(() => pictures.get('v399')).not.toBeNull();
    });

    test('one this browser kept is opened from there; the rest is fetched, and kept', async () => {
        const { pictures, calls } = set({ kept: ['v0', 'v1'], broken: ['v1'] });
        const drawn = vi.fn();
        pictures.subscribe('v2', drawn);
        pictures.want(nodes(0, 3));
        await expect.poll(() => calls.wrote.length).toBe(2);
        // v1 was damaged on the disk: fetched again, and written over.
        expect(calls.urls).toEqual([['v1', 'v2']]);
        expect(calls.opened.sort()).toEqual(['v0 here', 'v1 server', 'v2 server']);
        expect(calls.wrote.sort()).toEqual(['v1', 'v2']);
        expect(drawn).toHaveBeenCalledTimes(1);
    });

    test('while hundreds fly by, what is kept is shown and nothing fetched; the rest as the page rests', async () => {
        vi.useFakeTimers();
        const { pictures, calls } = set({ kept: ['v1'] });
        pictures.want(nodes(0, 3), { kept: true });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(calls.opened).toEqual(['v1 here']);
        expect(calls.urls).toEqual([]);
        pictures.want(nodes(0, 3));
        await vi.advanceTimersByTimeAsync(0);
        expect(calls.urls).toEqual([['v0', 'v2']]);
        expect(pictures.get('v2')).not.toBeNull();
        vi.useRealTimers();
    });

    test('what flew by isn’t fetched after it, when the page rests on others before it was looked for', async () => {
        const { pictures, calls } = set();
        pictures.want(nodes(0, 3), { kept: true });
        pictures.want(nodes(2, 5));
        await vi.waitFor(() => expect(pictures.get('v2')).not.toBeNull());
        expect(calls.urls.flat().sort()).toEqual(['v2', 'v3', 'v4']);
    });

    test('the page left, nothing more is fetched, and what failed isn’t tried again', async () => {
        vi.useFakeTimers();
        try {
            const { pictures, calls, down, later } = set();
            down.on = true;
            pictures.want(nodes(0, 30));
            await vi.advanceTimersByTimeAsync(0);
            const before = calls.urls.length;
            expect(before).toBeGreaterThan(0);
            pictures.want([]);
            down.on = false;
            later(3_600_000);
            await vi.advanceTimersByTimeAsync(3_600_000);
            expect(calls.urls).toHaveLength(before);
        } finally {
            vi.useRealTimers();
        }
    });

    test('nothing is asked for twice, on screen or not', async () => {
        const { pictures, calls } = set();
        pictures.want(nodes(0, 5));
        pictures.want(nodes(0, 5));
        await expect.poll(() => pictures.get('v4')).not.toBeNull();
        pictures.want(nodes(0, 5));
        await Promise.resolve();
        expect(calls.urls.flat()).toHaveLength(5);
    });

    test('a file without a thumbnail, or without a version, is never asked for', async () => {
        const { pictures, calls } = set();
        const bare = { ...node(1), content: { thumbnailBytes: 0 } } as unknown as DriveNode;
        pictures.want([bare, { ...node(2), currentVersion: null }, node(3)]);
        await expect.poll(() => pictures.get('v3')).not.toBeNull();
        expect(calls.urls).toEqual([['v3']]);
    });

    test('while the server can’t be reached it is not asked again and again, only after a while', async () => {
        const { pictures, calls, down, later } = set();
        down.on = true;
        pictures.want(nodes(0, 3));
        await expect.poll(() => calls.urls.length).toBe(1);
        await new Promise((next) => setTimeout(next));
        down.on = false;
        pictures.want(nodes(0, 3));
        later(9_999);
        pictures.want(nodes(0, 3));
        expect(calls.urls).toHaveLength(1);
        later(1);
        pictures.want(nodes(0, 3));
        await expect.poll(() => pictures.get('v2')).not.toBeNull();
        expect(calls.urls).toHaveLength(2);
    });

    test('one that failed comes by itself on a page that stands still, asked for less and less often', async () => {
        vi.useFakeTimers();
        try {
            const { pictures, calls, down, later } = set();
            const pass = async (ms: number) => {
                later(ms);
                await vi.advanceTimersByTimeAsync(ms);
            };
            down.on = true;
            pictures.want(nodes(0, 3));
            await pass(0);
            expect(calls.urls).toHaveLength(1);
            await pass(10_000);
            expect(calls.urls).toHaveLength(2);
            await pass(19_999);
            expect(calls.urls).toHaveLength(2);
            down.on = false;
            await pass(1);
            expect(pictures.get('v2')).not.toBeNull();
            expect(calls.urls).toHaveLength(3);
            // Nothing is left to ask for: not of what is off the screen, nor after a lock.
            await pass(600_000);
            expect(calls.urls).toHaveLength(3);
            down.on = true;
            pictures.want(nodes(3, 6));
            await pass(0);
            pictures.want(nodes(0, 3));
            await pass(600_000);
            pictures.want(nodes(6, 9));
            await pass(0);
            pictures.forget();
            await pass(600_000);
            expect(calls.urls).toHaveLength(5);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a lock closes every picture, and shows none that was on its way', async () => {
        const { pictures, calls, paused, go } = set();
        pictures.want(nodes(0, 3));
        await expect.poll(() => open.size).toBe(3);
        paused.on = true;
        pictures.want(nodes(3, 6));
        await expect.poll(() => calls.urls.length).toBe(2);
        const told = vi.fn();
        pictures.subscribe('v0', told);
        pictures.forget();
        expect(open.size).toBe(0);
        expect(pictures.get('v0')).toBeNull();
        expect(told).toHaveBeenCalled();
        go();
        await new Promise((next) => setTimeout(next));
        expect(open.size).toBe(0);
        // Unlocked again, the same ones come.
        paused.on = false;
        pictures.want(nodes(3, 6));
        await expect.poll(() => open.size).toBe(3);
    });

    test('a family that is let go of takes its own pictures, open and kept, and no other', async () => {
        const { pictures, forgot, calls, paused, go } = set();
        pictures.want([node(1), node(2, 'family')]);
        await expect.poll(() => open.size).toBe(2);
        paused.on = true;
        pictures.want([node(3, 'family')]);
        await expect.poll(() => calls.urls.length).toBe(3);
        pictures.forget('family');
        go();
        await new Promise((next) => setTimeout(next));
        expect(pictures.get('v1')).not.toBeNull();
        expect([pictures.get('v2'), pictures.get('v3')]).toEqual([null, null]);
        expect(calls.wrote).not.toContain('v3');
        expect(forgot).toEqual(['family']);
    });

    test('scrolled through, the pictures held stay bounded, those on screen among them', async () => {
        const { pictures } = set();
        for (let screen = 0; screen < 30; screen++) {
            pictures.want(nodes(screen * 48, screen * 48 + 48));
            const last = () => pictures.get(`v${screen * 48 + 47}`);
            await expect.poll(last, { interval: 1 }).not.toBeNull();
        }
        expect(open.size).toBeLessThanOrEqual(1000);
        expect(pictures.get('v0')).toBeNull();
        expect(pictures.get('v1439')).not.toBeNull();
    });
});
