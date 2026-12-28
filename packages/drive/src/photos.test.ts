import 'fake-indexeddb/auto';
import { createCryptoSession } from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import {
    photoAt,
    PHOTO_OWN,
    PHOTO_SHOWN,
    PHOTO_YOURS,
    photoMarksAt,
    unpackPhotoIndex,
    type PhotoTable,
} from '@hushos/crypto/photo-index';
import { UNKNOWN_PHOTO, type PhotoDetails } from '@hushos/crypto/photo-details';
import { openPhotoIndex, sealPhotoIndex } from '@hushos/crypto/testing';
import cases from '../../../crates/hushos-core/fixtures/photo-index-cases.json';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveApiError, type ChangeFeed, type DriveApi, type NodeView } from './api';
import { createDriveClient, type Rpc } from './client';
import { createIndexedDbMirror, createMemoryMirror, type TreeMirror } from './mirror';
import { createPhotoIndex, type PhotoIndex } from './photos';

/*
 * The photo index kept in step with a real Drive client: what it draws before the tree is open, and that
 * the tree then has the last word. An index is older than the tree whenever something happened on another
 * device, so nothing it says may outlive what the feed says: a photo deleted, moved to the Trash, or in a
 * family's folder this account can no longer open. The seal is the crypto worker's own; opening rows and
 * `photo` values is stood in for, and counted.
 */

const rereads = cases.rereads as {
    name: string;
    was: Shot;
    now: Shot;
    last: Shot | null;
    waits: boolean;
    meanwhile: string | null;
    ends: number | null;
}[];
type Shot = { name: string; taken: number | null; backedUp: boolean };

const USER = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROOT = id(0);
const JUNE = Date.UTC(2024, 5, 14);
const DAY = 86_400_000;

const root = crypto.getRandomValues(new Uint8Array(32));
let sealing: ReturnType<typeof createCryptoSession>;
let messages = 0;
beforeAll(async () => {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: USER,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    sealing = createCryptoSession();
    await sealing.handle({ id: ++messages, operation: 'restore', input: { deviceKey, bundle } });
});

type Said = { name: string; mime?: string; modified?: string; photo?: Partial<PhotoDetails> };
/* The feed as the server serves it: state, not a log. */
function drive(workspaceId = WS) {
    let seq = 0;
    const rows = new Map<string, { node: NodeView; purged: boolean }>();
    const page: { refused: boolean; held: Promise<void> | null } = { refused: false, held: null };
    const api = {
        changes: async (_ws: string, since: number, limit = 200): Promise<ChangeFeed> => {
            await page.held;
            if (page.refused) throw new DriveApiError('Not found.', 'not-found', 404);
            const all = [...rows.values()]
                .filter(({ node }) => node.changeSeq! > since)
                .sort((a, b) => a.node.changeSeq! - b.node.changeSeq!);
            const some = all.slice(0, limit);
            return {
                changes: some.map(({ node, purged }) =>
                    purged
                        ? {
                              kind: 'tombstone',
                              changeSeq: node.changeSeq!,
                              nodeId: node.id,
                              parentId: node.parentId,
                          }
                        : { kind: 'node', changeSeq: node.changeSeq!, node: { ...node } },
                ),
                nextCursor: all.length > limit ? some.at(-1)!.node.changeSeq! : seq,
                hasMore: all.length > limit,
                resync: false,
                head: seq,
                droppedThrough: 0,
            };
        },
        children: async (_ws: string, folderId: string) => {
            const above: NodeView[] = [];
            for (let at = rows.get(folderId)!.node.parentId; at; at = above[0]!.parentId)
                above.unshift(rows.get(at)!.node);
            const { node } = rows.get(folderId)!;
            return { folder: node, ancestors: above, children: [], nextCursor: null };
        },
    } as unknown as DriveApi;
    function write(nodeId: string, patch: Partial<NodeView>, purged = false) {
        const previous = rows.get(nodeId)?.node;
        rows.set(nodeId, {
            purged,
            node: {
                id: nodeId,
                workspaceId,
                parentId: ROOT,
                kind: 'file',
                keyEpoch: 1,
                parentKeyEpoch: 1,
                keyEnvelope: 'key',
                prevKeyEnvelope: null,
                prevKeyEpoch: null,
                prevParentKeyEpoch: null,
                metadataVersion: 1,
                metadataEnvelope: '{}',
                currentVersion: null,
                trashedAt: null,
                createdAt: '2026-10-20T00:00:00.000Z',
                updatedAt: '2026-10-20T00:00:00.000Z',
                envelopeSuite: 1,
                metadataSigner: null,
                metadataSignature: null,
                ...previous,
                ...patch,
                changeSeq: ++seq,
            } as NodeView,
        });
    }
    const version = (nodeId: string, n: number) =>
        ({
            id: nodeId.replace('a', 'b').replace(/-0000-/, `-${String(n).padStart(4, '0')}-`),
            objectId: nodeId.replace('a', 'c'),
            contentKeyEnvelope: 'ck',
            contentSuite: 2,
            plaintextSize: null,
            createdAt: '2026-10-20T00:00:00.000Z',
        }) as NodeView['currentVersion'];
    const sealed = ({ name, mime, modified, photo }: Said) =>
        JSON.stringify({
            name,
            mime: mime ?? null,
            size: null,
            modified: modified ?? null,
            ...(photo && { attributes: { photo: JSON.stringify(photo) } }),
        });
    write(ROOT, { kind: 'folder', parentId: null, metadataEnvelope: sealed({ name: 'Drive' }) });
    return {
        api,
        page,
        folder: (n: number, parent = ROOT) =>
            write(id(n), {
                kind: 'folder',
                parentId: parent,
                metadataEnvelope: sealed({ name: `Folder ${n}` }),
            }),
        /* A folder that becomes an album, or is one no more. */
        album: (n: number, is: boolean) =>
            write(id(n), {
                metadataEnvelope: JSON.stringify({
                    name: `Folder ${n}`,
                    ...(is && { attributes: { album: '1' } }),
                }),
                metadataVersion: rows.get(id(n))!.node.metadataVersion + 1,
            }),
        file: (n: number, said: Said, parent = ROOT) =>
            write(id(n), {
                parentId: parent,
                metadataEnvelope: sealed(said),
                currentVersion: version(id(n), 1),
            }),
        details: (n: number, said: Said) =>
            write(id(n), {
                metadataEnvelope: sealed(said),
                metadataVersion: rows.get(id(n))!.node.metadataVersion + 1,
            }),
        content: (n: number, said: Said, at: number) =>
            write(id(n), {
                metadataEnvelope: sealed(said),
                metadataVersion: rows.get(id(n))!.node.metadataVersion + 1,
                currentVersion: version(id(n), at),
            }),
        /* An older version put back: the details stay. */
        version: (n: number, at: number) => write(id(n), { currentVersion: version(id(n), at) }),
        trash: (n: number) => write(id(n), { trashedAt: '2026-10-21T00:00:00.000Z' }),
        restore: (n: number) => write(id(n), { trashedAt: null }),
        move: (n: number, parentId: string) => write(id(n), { parentId }),
        purge: (n: number) => write(id(n), {}, true),
    };
}

/* The worker, but for the seal: a row's details are its envelope, a `photo` value its own text. */
function worker(server: { api: DriveApi }, mirror: TreeMirror, family = false, workspaceId = WS) {
    const asked: string[][] = [];
    /* What the next values asked about wait for; and files whose value can't be asked about. */
    const on: { read: (() => Promise<void> | void) | null; open: (() => Promise<void>) | null } = {
        read: null,
        open: null,
    };
    const shut = new Set<string>();
    const own = new Set<string>();
    const rpc = (async (operation: string, input: never) => {
        if (operation === 'driveOpenNodes') {
            await on.open?.();
            return {
                nodes: (input as { nodes: { metadataEnvelope: string }[] }).nodes.map((node) => ({
                    metadata: JSON.parse(node.metadataEnvelope),
                    content: { plaintextSize: 1, thumbnailBytes: 100 },
                })),
            };
        }
        if (operation === 'driveOpenPhotos') {
            const { files } = input as { files: { nodeId: string; photo: string }[] };
            asked.push(files.map(({ nodeId }) => nodeId));
            await on.read?.();
            return {
                photos: files.map(({ nodeId, photo }) =>
                    shut.has(nodeId)
                        ? null
                        : {
                              state: 'open',
                              own: own.has(nodeId),
                              details: { ...UNKNOWN_PHOTO, ...JSON.parse(photo) },
                          },
                ),
            };
        }
        return sealing.handle({ id: ++messages, operation, input } as never);
    }) as unknown as Rpc;
    const view = async () => ({ workspaceId }) as never;
    const client = createDriveClient(rpc, server.api, {
        mirror,
        ...(family && { view, confirms: () => true }),
        verify: async (_ws, nodes) =>
            nodes.map((node) => ({
                id: node.id,
                metadata: 'verified' as const,
                via: null,
                metadataRekey: null,
                versions: [],
            })),
    });
    return { client, rpc, asked, on, shut, own };
}

const open: PhotoIndex[] = [];
afterEach(() => {
    for (const index of open.splice(0)) index.stop();
});
function indexOf(
    { client, rpc }: Pick<ReturnType<typeof worker>, 'client' | 'rpc'>,
    folders: ReadonlySet<string> = new Set(),
    keepMs?: number,
) {
    const index = createPhotoIndex({
        client,
        rpc,
        userId: USER,
        workspaceId: WS,
        kindOf: (name) =>
            /\.(jpg|png|heic)$/.test(name) ? 'picture' : name.endsWith('.mov') ? 'video' : null,
        backupFolders: () => folders,
        keepMs,
    });
    open.push(index);
    return index;
}

const numbers = (table: PhotoTable, wanted = 0) =>
    Array.from({ length: table.count }, (_, slot) => slot)
        .filter((slot) => (photoMarksAt(table, slot) & wanted) === wanted)
        .map((slot) => Number(photoAt(table, slot).id.slice(-12)))
        .sort((a, b) => a - b);
const shown = (index: PhotoIndex) => numbers(index.table, PHOTO_SHOWN);
const done = (index: PhotoIndex) =>
    vi.waitFor(() => expect(index.state).toMatchObject({ settled: true, reading: 0 }), {
        interval: 5,
    });
const photo = (day: number): Said => ({
    name: `IMG_${day}.jpg`,
    photo: { kind: 'picture', taken: { state: 'local-no-offset', at: JUNE + day * DAY } },
});
/* Everything a table says, in no order: what two ways to the same tree must agree on. */
const said = ({ table }: PhotoIndex) =>
    Array.from({ length: table.count }, (_, slot) => photoAt(table, slot)).sort((a, b) =>
        a.id.localeCompare(b.id),
    );

/* A device that has opened Photos before: its mirror and index, and the drive as it goes on elsewhere. */
async function seenBefore(server: ReturnType<typeof drive>, family = false) {
    const mirror = createIndexedDbMirror(`photos-${crypto.randomUUID()}`);
    const before = worker(server, mirror, family);
    const index = indexOf(before);
    await before.client.buildCatalogue(WS);
    await index.start();
    await done(index);
    await vi.waitFor(async () => expect(await mirror.photoIndex!(WS)).not.toBeNull());
    index.stop();
    before.client.close();
    return mirror;
}

describe('the first time', () => {
    test('reads the newest first, a few at a time, and says what it has so far', async () => {
        const server = drive();
        for (let n = 1; n <= 250; n++)
            server.file(n, {
                ...photo(n),
                modified: new Date(JUNE + ((n * 7) % 250) * DAY).toISOString(),
            });
        const mirror = createMemoryMirror();
        const at = worker(server, mirror);
        const heard: { reading: number; count: number }[] = [];
        const index = indexOf(at);
        at.on.read = () =>
            void heard.push({ reading: index.state.reading, count: index.table.count });
        await at.client.buildCatalogue(WS);
        await index.start();
        await done(index);

        const newestFirst = Array.from({ length: 250 }, (_, index) => index + 1).sort(
            (a, b) => ((b * 7) % 250) - ((a * 7) % 250),
        );
        expect(at.asked.flat()).toEqual(newestFirst.map(id));
        expect(Math.max(...at.asked.map((batch) => batch.length))).toBeLessThanOrEqual(100);
        // What was read is in the table while the rest is still on its way.
        expect(heard.map(({ count }) => count)).toEqual([0, 100, 200]);
        expect(shown(index)).toHaveLength(250);
        // Kept as soon as the last is read, not some seconds later: the page may be left by then.
        await vi.waitFor(async () => {
            const kept = await openPhotoIndex(
                root,
                { userId: USER, workspaceId: WS },
                (await mirror.photoIndex!(WS))!,
            );
            expect(unpackPhotoIndex(kept!)!.count).toBe(250);
        });
    });

    test('a page left halfway goes on where it was, and reads nothing twice', async () => {
        const server = drive();
        for (let n = 1; n <= 250; n++) server.file(n, photo(n));
        const mirror = createMemoryMirror();
        const first = worker(server, mirror);
        // The reading takes long: what there is so far is kept meanwhile.
        let late = 0;
        const clock = performance.now.bind(performance);
        const slow = vi.spyOn(performance, 'now').mockImplementation(() => clock() + late);
        first.on.read = () => {
            late += 11_000;
            return first.asked.length > 2 ? new Promise(() => {}) : undefined;
        };
        const index = indexOf(first);
        await first.client.buildCatalogue(WS);
        await index.start();
        await vi.waitFor(() => expect(first.asked).toHaveLength(3));
        index.stop();
        slow.mockRestore();
        const read = first.asked.slice(0, 2).flat();

        const second = worker(server, mirror);
        const again = indexOf(second);
        await second.client.buildCatalogue(WS);
        await again.start();
        await done(again);
        expect(shown(again)).toHaveLength(250);
        expect(second.asked.flat()).toHaveLength(50);
        expect(second.asked.flat().filter((file) => read.includes(file))).toEqual([]);
    });
});

describe('a device that holds nothing yet, and a feed of many pages', () => {
    const PAGE = 500;
    /*
     * 1,611 rows. The newest: photos in a folder of the first page, in one made between the first page and
     * the last changes, and in, below and beside what is in the Trash. `late`: the last 800 beside them.
     */
    function many(late = (n: number): Said => ({ name: `${n}.txt` })) {
        const server = drive();
        server.folder(1);
        server.folder(2);
        server.folder(3, id(2));
        server.trash(2);
        server.file(4, photo(4), id(1));
        for (let n = 2_000; n < 2_800; n++) server.file(n, { name: `${n}.txt` }, id(1));
        server.folder(5, id(1));
        for (let n = 2_800; n < 3_600; n++) server.file(n, late(n), id(1));
        server.file(10, photo(10), id(1));
        server.file(11, photo(11), id(5));
        server.file(12, photo(12), id(2));
        server.file(13, photo(13), id(3));
        server.file(14, photo(14), id(1));
        server.trash(14);
        // The feed's own pages after the first, and the newest changes, answer when they are let go.
        const changes = server.api.changes.bind(server.api);
        const [pages, newest] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const since: number[] = [];
        /* What happens elsewhere once the first page is out. */
        const elsewhere: { do: (() => void) | null } = { do: null };
        const listed = vi.spyOn(server.api, 'children');
        let head = 0;
        server.api.changes = async (workspaceId, from, limit) => {
            since.push(from);
            const feed = await changes(workspaceId, from, limit);
            if (from === 0) {
                head = feed.head!;
                elsewhere.do?.();
                return feed;
            }
            if (from === head - PAGE) await newest.promise;
            else await pages.promise;
            return feed;
        };
        return { server, pages, newest, since, elsewhere, listed };
    }

    test('the newest photos are drawn meanwhile, none of the Trash, and the tree then says the rest', async () => {
        const { server, pages, newest } = many();
        server.album(5, true);
        const at = worker(server, createMemoryMirror());
        for (const n of [10, 11]) at.own.add(id(n));
        const index = indexOf(at);
        await index.start();
        const built = at.client.buildCatalogue(WS);
        newest.resolve();
        await vi.waitFor(() => expect(shown(index)).toEqual([10, 11]));
        expect(index.isEarly).toBe(true);
        // The one in an album isn't among one's own.
        expect(numbers(index.table, PHOTO_YOURS)).toEqual([10]);
        expect(index.early(id(10))).toMatchObject({
            name: 'IMG_10.jpg',
            integrity: expect.anything(),
        });
        // Drawn, and no more: nothing acts on them.
        expect(index.state.settled).toBe(false);
        expect(at.client.catalogued(id(10))).toBeNull();
        expect(at.client.rowSettled(id(10))).toBe(false);

        // Deleted on another device while the rest is on its way.
        server.purge(10);
        pages.resolve();
        await built;
        await done(index);
        expect(shown(index)).toEqual([4, 11]);
        expect(index.isEarly).toBe(false);
        expect(index.early(id(11))).toBeNull();
        // Each was read once.
        const read = at.asked.flat();
        expect(new Set(read).size).toBe(read.length);
        // And there is nothing to be early for any more.
        expect(await at.client.newestFiles(WS, () => true)).toBeNull();
    });

    test('one whose value couldn’t be asked about then is asked about at the next start', async () => {
        const { server, pages, newest } = many();
        const mirror = createIndexedDbMirror(`photos-${crypto.randomUUID()}`);
        const at = worker(server, mirror);
        at.shut.add(id(10));
        const index = indexOf(at);
        await index.start();
        const built = at.client.buildCatalogue(WS);
        newest.resolve();
        await vi.waitFor(() => expect(shown(index)).toEqual([10, 11]));
        pages.resolve();
        await built;
        await done(index);
        await vi.waitFor(async () => expect(await mirror.photoIndex!(WS)).not.toBeNull());
        index.stop();
        at.client.close();

        const next = worker(server, mirror);
        const again = indexOf(next);
        await again.start();
        await next.client.buildCatalogue(WS);
        await done(again);
        expect(next.asked.flat()).toContain(id(10));
    });

    test('they come after the tree, or not at all: the tree’s word stands', async () => {
        for (const ends of ['resolve', 'reject'] as const) {
            const { pages, newest, server, since, listed } = many();
            const at = worker(server, createMemoryMirror());
            const index = indexOf(at);
            await index.start();
            pages.resolve();
            await at.client.buildCatalogue(WS);
            await done(index);
            const before = said(index);
            const opened = vi.fn(async () => {});
            at.on.open = opened;
            const read = at.asked.length;
            newest[ends]();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(said(index)).toEqual(before);
            expect(at.client.withdrawn).toBe(false);
            // Nor is anything asked or opened for them any more.
            expect(listed).not.toHaveBeenCalled();
            expect(opened).not.toHaveBeenCalled();
            expect(at.asked).toHaveLength(read);
            expect(index.isEarly).toBe(false);
            // Asked for once, however many pages came in meanwhile.
            expect(new Set(since).size).toBe(since.length);
        }
    });

    test('the page left while they are on their way: it hears nothing more', async () => {
        const { newest, server, since, listed } = many();
        const at = worker(server, createMemoryMirror());
        const index = indexOf(at);
        await index.start();
        void at.client.buildCatalogue(WS).catch(() => {});
        await vi.waitFor(() => expect(since).toHaveLength(3));
        index.stop();
        const { revision } = index.state;
        newest.resolve();
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(index.state.revision).toBe(revision);
        expect(listed).not.toHaveBeenCalled();
        at.client.close();
    });

    test('locked while they are on their way: nothing is drawn', async () => {
        const { newest, server, since, listed } = many();
        const at = worker(server, createMemoryMirror());
        const index = indexOf(at);
        await index.start();
        void at.client.buildCatalogue(WS).catch(() => {});
        await vi.waitFor(() => expect(since).toHaveLength(3));
        at.client.close();
        // Nor does a key reach the worker, which was just emptied.
        const opened = vi.fn(async () => {});
        at.on.open = opened;
        newest.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(opened).not.toHaveBeenCalled();
        // Nor is the server asked for the folders above them.
        expect(listed).not.toHaveBeenCalled();
        expect(index.table.count).toBe(0);
        expect(index.isEarly).toBe(false);
    });

    test('locked, or the tree in, while their values are read: the next few are not asked about', async () => {
        for (const over of ['lock', 'tree'] as const) {
            const { newest, pages, server } = many(photo);
            const at = worker(server, createMemoryMirror());
            const index = indexOf(at);
            await index.start();
            const built = at.client.buildCatalogue(WS);
            let early = 0;
            at.on.read = async () => {
                if (early++) return;
                if (over === 'lock') return at.client.close();
                pages.resolve();
                await vi.waitFor(() => expect(at.client.catalogueState.phase).not.toBe('pulling'));
            };
            newest.resolve();
            await vi.waitFor(() => expect(early).toBeGreaterThan(0));
            if (over === 'tree') {
                await built;
                await done(index);
                // Each photo again, now for the tree; none but the first few twice.
                const read = at.asked.flat();
                expect(read.length - new Set(read).size).toBe(at.asked[0]!.length);
            } else {
                await new Promise((resolve) => setTimeout(resolve, 20));
                expect(at.asked).toHaveLength(1);
                expect(index.table.count).toBe(0);
            }
        }
    });

    test.each([
        ['signed out', new DriveApiError('Sign in.', 'forbidden', 401)],
        ['the drive gone', new DriveApiError('Not found.', 'not-found', 404)],
    ])(
        'refused, with %s: what the device holds goes, even once the tree is in',
        async (_why, no) => {
            for (const late of [false, true]) {
                const { newest, pages, server, since } = many();
                const mirror = createMemoryMirror();
                const at = worker(server, mirror);
                const index = indexOf(at);
                await index.start();
                const built = at.client.buildCatalogue(WS);
                await vi.waitFor(() => expect(since).toHaveLength(3));
                if (late) {
                    pages.resolve();
                    await built;
                    await done(index);
                    expect(shown(index)).toEqual([4, 10, 11]);
                }
                newest.reject(no);
                await vi.waitFor(() => expect(at.client.withdrawn).toBe(true));
                pages.resolve();
                await built;
                expect(index.table.count).toBe(0);
                await vi.waitFor(async () => expect(await mirror.cursor(WS)).toBe(0));
            }
        },
    );

    test('refused after a lock: the next session’s copy stays', async () => {
        const { newest, pages, server, since } = many();
        const at = worker(server, createMemoryMirror());
        const index = indexOf(at);
        await index.start();
        void at.client.buildCatalogue(WS).catch(() => {});
        await vi.waitFor(() => expect(since).toHaveLength(3));
        at.client.close();
        pages.resolve();
        await at.client.buildCatalogue(WS);
        newest.reject(new DriveApiError('Sign in.', 'forbidden', 401));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(at.client.withdrawn).toBe(false);
        expect(at.client.catalogued(id(4))).not.toBeNull();
    });

    test('folders moved between the two pages, each in the other by them: what is in neither is drawn', async () => {
        const { newest, server, elsewhere } = many();
        // Folder 3 leaves folder 2, which then goes into it; 3's own change is past the newest page.
        elsewhere.do = () => {
            server.move(3, ROOT);
            server.move(2, id(3));
            server.details(3, { name: 'Renamed' });
        };
        // Followed up without an end, the page would freeze: here it fails.
        let steps = 0;
        const changes = server.api.changes.bind(server.api);
        const moved: (string | null)[] = [];
        server.api.changes = async (...asked) => {
            const feed = await changes(...asked);
            for (const change of feed.changes) {
                if (change.kind !== 'node' || ![id(2), id(3)].includes(change.node.id)) continue;
                const { parentId } = change.node;
                moved.push(parentId);
                Object.defineProperty(change.node, 'parentId', {
                    enumerable: true,
                    get() {
                        if (++steps > 100_000) throw new Error('It goes round.');
                        return parentId;
                    },
                });
            }
            return feed;
        };
        const at = worker(server, createMemoryMirror());
        const index = indexOf(at);
        await index.start();
        void at.client.buildCatalogue(WS).catch(() => {});
        newest.resolve();
        await vi.waitFor(() => expect(shown(index)).toEqual([10, 11]));
        expect(moved).toEqual([id(2), ROOT, id(3)]);
        expect(steps).toBeLessThan(10_000);
        at.client.close();
    });

    test('a feed of two pages: the second is asked for once, and read as it comes', async () => {
        const server = drive();
        for (let n = 1; n <= 700; n++) server.file(n, photo(n));
        const since: number[] = [];
        const changes = server.api.changes.bind(server.api);
        server.api.changes = (workspaceId, from, limit) => {
            since.push(from);
            return changes(workspaceId, from, limit);
        };
        const at = worker(server, createMemoryMirror());
        const index = indexOf(at);
        await index.start();
        await at.client.buildCatalogue(WS);
        await done(index);
        expect(since).toEqual([0, PAGE]);
        expect(shown(index)).toHaveLength(700);
    });

    test('a feed of one page is asked for once', async () => {
        const server = drive();
        server.file(1, photo(1));
        const since: number[] = [];
        const changes = server.api.changes.bind(server.api);
        server.api.changes = (workspaceId, from, limit) => {
            since.push(from);
            return changes(workspaceId, from, limit);
        };
        const at = worker(server, createMemoryMirror());
        const index = indexOf(at);
        await index.start();
        await at.client.buildCatalogue(WS);
        await done(index);
        expect(since).toEqual([0]);
    });
});

describe('an index older than the tree', () => {
    async function older(family = false) {
        const server = drive();
        server.folder(50);
        server.folder(51, id(50));
        for (const n of [1, 2, 3, 4]) server.file(n, photo(n));
        server.file(5, photo(5), id(51));
        return { server, mirror: await seenBefore(server, family) };
    }

    test('is drawn before a single row is open, and nothing of it is read again', async () => {
        const { server, mirror } = await older();
        const now = worker(server, mirror);
        now.on.open = () => new Promise(() => {});
        void now.client.buildCatalogue(WS);
        const index = indexOf(now);
        await index.start();
        expect(shown(index)).toEqual([1, 2, 3, 4, 5]);
        expect(index.state.settled).toBe(false);

        const after = worker(server, mirror);
        const settled = indexOf(after);
        await after.client.buildCatalogue(WS);
        await settled.start();
        await done(settled);
        expect(after.asked).toEqual([]);
        expect(said(settled)).toEqual(said(index));
    });

    test('brings back nothing deleted, in the Trash, or below a folder that is, on another device', async () => {
        const { server, mirror } = await older();
        server.trash(1);
        server.purge(2);
        server.trash(50);
        const now = worker(server, mirror);
        const index = indexOf(now);
        void now.client.buildCatalogue(WS);
        await index.start();
        // Drawn for a moment, as it was; the feed then has its say.
        await done(index);
        expect(numbers(index.table)).toEqual([3, 4]);
        // Nor is it in what is kept for the next time.
        await vi.waitFor(async () => {
            const later = indexOf(worker(server, mirror));
            await later.start();
            expect(numbers(later.table)).toEqual([3, 4]);
        });
    });

    test('and with the page open, a photo goes as the feed says so, and comes back when it does', async () => {
        const { server, mirror } = await older();
        const now = worker(server, mirror);
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        server.trash(3);
        server.trash(51);
        await now.client.catchUp();
        await vi.waitFor(() => expect(numbers(index.table)).toEqual([1, 2, 4]));
        server.restore(3);
        await now.client.catchUp();
        await vi.waitFor(() => expect(numbers(index.table)).toEqual([1, 2, 3, 4]));
    });

    test('a photo in the Trash, or in a folder there, goes before the rest of the tree is open', async () => {
        const { server, mirror } = await older();
        server.trash(4);
        server.trash(50);
        const now = worker(server, mirror);
        let rows = 0;
        const index = indexOf(now);
        // The feed's change is opened with the first rows; every later batch waits for ever.
        now.on.open = () => (++rows > 2 ? new Promise(() => {}) : Promise.resolve());
        for (let n = 1000; n < 2200; n++) server.file(n, { name: `${n}.txt` });
        void now.client.buildCatalogue(WS);
        await index.start();
        await vi.waitFor(() => expect(now.client.catalogued(id(50))?.trashedAt).not.toBeNull());
        await vi.waitFor(() => expect(numbers(index.table)).toEqual([1, 2, 3]), {
            timeout: 4_000,
        });
        expect(now.client.catalogueState.phase).toBe('opening');
    });

    test('one that goes while it is being read never appears; one that changes is read as it is now', async () => {
        const { server, mirror } = await older();
        const now = worker(server, mirror);
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        server.file(6, photo(6));
        server.file(7, photo(7), id(51));
        server.file(8, photo(8));
        let answer: (() => void) | null = null;
        now.on.read = () => new Promise<void>((resolve) => (answer = resolve));
        await now.client.catchUp();
        await vi.waitFor(() => expect(answer).not.toBeNull());
        const seen = new Set<number>();
        index.subscribe(() => numbers(index.table).forEach((n) => seen.add(n)));
        now.on.read = null;
        server.trash(6);
        server.trash(50);
        server.details(8, photo(80));
        await now.client.catchUp();
        answer!();
        await done(index);
        await vi.waitFor(() => expect(numbers(index.table)).toEqual([1, 2, 3, 4, 8]));
        expect([...seen]).not.toContain(6);
        expect([...seen]).not.toContain(7);
        const last = said(index).at(-1)!;
        await vi.waitFor(() => expect(said(index).at(-1)!.taken.at).toBe(JUNE + 80 * DAY));
        expect(last.id).toBe(id(8));
    });

    test('a page left while a photo is read stays empty, and starts again from what was kept', async () => {
        const { server, mirror } = await older();
        const now = worker(server, mirror);
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        server.file(6, photo(6));
        let answer: (() => void) | null = null;
        now.on.read = () => new Promise<void>((resolve) => (answer = resolve));
        await now.client.catchUp();
        await vi.waitFor(() => expect(answer).not.toBeNull());
        index.stop();
        answer!();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(index.table.count).toBe(0);
        now.on.read = null;
        await index.start();
        await done(index);
        expect(numbers(index.table)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    test('a family’s folder closed while the page is open leaves nothing: on it, or on this device', async () => {
        const { server, mirror } = await older(true);
        const now = worker(server, mirror, true);
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        // A new photo is being read as the family closes its folder.
        server.file(6, photo(6));
        let answer!: () => void;
        now.on.read = () => new Promise<void>((resolve) => (answer = resolve));
        await now.client.catchUp();
        await vi.waitFor(() => expect(answer).toBeDefined());
        server.page.refused = true;
        await now.client.catchUp().catch(() => {});
        expect(index.table.count).toBe(0);
        expect(index.state.settled).toBe(false);
        answer();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(index.table.count).toBe(0);
        await vi.waitFor(async () => expect(await mirror.photoIndex!(WS)).toBeNull());
        const later = indexOf(worker(server, mirror, true));
        await later.start();
        expect(later.table.count).toBe(0);
    });

    test('a family’s index waits for its check where the folder does', async () => {
        const { server, mirror } = await older(true);
        // A pull that broke off after its first page: the folder isn't drawn from the device either.
        const cursor = await mirror.cursor(WS);
        await mirror.apply(WS, cursor, [], cursor);
        const index = indexOf(worker(server, mirror, true));
        await index.start();
        expect(index.table.count).toBe(0);
        const own = indexOf(worker(server, mirror));
        await own.start();
        expect(own.table.count).toBe(5);
    });

    test('a lock takes it off the page and leaves the sealed one; what was on its way changes nothing', async () => {
        const { server, mirror } = await older();
        const now = worker(server, mirror);
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        server.file(6, photo(6));
        let answer!: () => void;
        now.on.read = () => new Promise<void>((resolve) => (answer = resolve));
        await now.client.catchUp();
        await vi.waitFor(() => expect(answer).toBeDefined());
        now.client.close();
        expect(index.table.count).toBe(0);
        answer();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(index.table.count).toBe(0);
        expect(await mirror.photoIndex!(WS)).not.toBeNull();
        // Unlocked: from what was kept, and only the photo that wasn't is read.
        now.on.read = null;
        now.asked.length = 0;
        await now.client.buildCatalogue(WS);
        await done(index);
        expect(numbers(index.table)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(now.asked).toEqual([[id(6)]]);
    });
});

describe('an index that is no use here is built again', () => {
    const place = { userId: USER, workspaceId: WS };
    const other = crypto.getRandomValues(new Uint8Array(32));
    test.each([
        [
            'damaged',
            async (sealed: Uint8Array) => {
                sealed[sealed.length - 1]! ^= 1;
                return sealed;
            },
        ],
        [
            'made with earlier account keys, which the web knows none of',
            async (sealed: Uint8Array) => {
                const body = (await openPhotoIndex(root, place, sealed))!;
                body[8] = 2;
                return sealPhotoIndex(root, place, body);
            },
        ],
        [
            'sealed under another account key',
            async (sealed: Uint8Array) =>
                sealPhotoIndex(other, place, (await openPhotoIndex(root, place, sealed))!),
        ],
    ])('%s', async (_, change) => {
        const server = drive();
        server.file(1, photo(1));
        const mirror = await seenBefore(server);
        const useless = await change((await mirror.photoIndex!(WS))!.slice());
        await mirror.keepPhotoIndex!(WS, useless, await mirror.database());
        const now = worker(server, mirror);
        const index = indexOf(now);
        await index.start();
        expect(index.table.count).toBe(0);
        const rebuilt = indexOf(now);
        await now.client.buildCatalogue(WS);
        await rebuilt.start();
        await done(rebuilt);
        expect(shown(rebuilt)).toEqual([1]);
    });
});

/* Fails if a photo stands in Yours twice, there and as its copy in an album; or if one is gone from it once
 * its folder is an album no more, or it was moved out. */
test('one’s own photo in an album is the family’s alone, for as long as it is right in it', async () => {
    const server = drive();
    server.folder(7);
    server.folder(8, id(7));
    for (const [n, parent] of [
        [1, ROOT],
        [2, id(7)],
        [3, id(8)],
    ] as const)
        server.file(n, photo(n), parent);
    server.album(7, true);
    const now = worker(server, createMemoryMirror());
    for (const n of [1, 2, 3]) now.own.add(id(n));
    const index = indexOf(now);
    const yours = () => numbers(index.table, PHOTO_YOURS).sort((a, b) => a - b);
    await now.client.buildCatalogue(WS);
    await index.start();
    await done(index);
    expect(yours()).toEqual([1, 3]);
    expect(numbers(index.table, PHOTO_SHOWN).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    server.album(7, false);
    server.album(8, true);
    await now.client.catchUp();
    await vi.waitFor(() => expect(yours()).toEqual([1, 2]));
    server.move(3, ROOT);
    await now.client.catchUp();
    await vi.waitFor(() => expect(yours()).toEqual([1, 2, 3]));
});

describe('what is read again', () => {
    test('a file with a new version or new details, and no other', async () => {
        const server = drive();
        for (const n of [1, 2, 3, 4]) server.file(n, photo(n));
        const mirror = await seenBefore(server);
        server.details(1, { ...photo(20), name: 'renamed.jpg' });
        server.content(2, photo(30), 2);
        server.move(3, ROOT);
        server.version(4, 3);
        const now = worker(server, mirror);
        now.own.add(id(2));
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        expect(now.asked.flat().sort()).toEqual([id(1), id(2), id(4)]);
        const entries = said(index);
        expect(entries.map(({ taken }) => (taken.at - JUNE) / DAY)).toEqual([20, 30, 3, 4]);
        expect(entries.map(({ marks }) => (marks & PHOTO_OWN) !== 0)).toEqual([
            false,
            true,
            false,
            false,
        ]);
        expect(entries[3]!.versionId).toContain('-0003-');
    });

    test('one whose key wasn’t there: drawn at its file’s day, and asked about at the next start, not before', async () => {
        const server = drive();
        server.file(1, { ...photo(1), modified: new Date(JUNE + 9 * DAY).toISOString() });
        const mirror = createMemoryMirror();
        const first = worker(server, mirror);
        first.shut.add(id(1));
        const index = indexOf(first);
        await first.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        expect(said(index)[0]!.taken).toEqual({ state: 'unknown', at: JUNE + 9 * DAY });
        server.file(2, { name: 'notes.txt' });
        await first.client.catchUp();
        await vi.waitFor(async () => expect(await mirror.photoIndex!(WS)).not.toBeNull());
        expect(first.asked).toHaveLength(1);

        const next = worker(server, mirror);
        const again = indexOf(next);
        await next.client.buildCatalogue(WS);
        await again.start();
        await done(again);
        expect(said(again)[0]!.taken).toEqual({ state: 'local-no-offset', at: JUNE + DAY });
    });

    test('an undated photo stands at its file’s own day, and a move doesn’t change it', async () => {
        const server = drive();
        server.folder(50);
        server.file(1, { name: 'old.jpg', modified: new Date(JUNE).toISOString() });
        const now = worker(server, createMemoryMirror());
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        expect(said(index)[0]!.taken).toEqual({ state: 'unknown', at: JUNE });
        const { revision } = index.state;
        server.move(1, id(50));
        await now.client.catchUp();
        await done(index);
        // The walk that took the move in, and not the last one before it.
        expect(index.state.revision).toBeGreaterThan(revision);
        expect(now.client.catalogued(id(1))?.parentId).toBe(id(50));
        expect(said(index)[0]!.taken).toEqual({ state: 'unknown', at: JUNE });
    });
});

describe('a run is its own', () => {
    test('a walk left over from before a stop does nothing to the run after it', async () => {
        const server = drive();
        for (const n of [1, 2]) server.file(n, photo(n));
        const mirror = await seenBefore(server);
        server.file(3, photo(3));
        const now = worker(server, mirror);
        await now.client.buildCatalogue(WS);
        const index = indexOf(now);
        // What was kept comes late the second time: the walk due since the first start is first.
        let late: Promise<void> = Promise.resolve();
        const slow = createPhotoIndex({
            client: Object.create(now.client, {
                keptPhotoIndex: {
                    value: async (space: string) => {
                        const kept = await now.client.keptPhotoIndex(space);
                        await late;
                        return kept;
                    },
                },
            }) as typeof now.client,
            rpc: now.rpc,
            userId: USER,
            workspaceId: WS,
            kindOf: () => 'picture',
        });
        open.push(slow);
        await slow.start();
        slow.refresh();
        slow.stop();
        late = new Promise((resolve) => setTimeout(resolve, 60));
        await slow.start();
        await done(slow);
        await index.start();
        await done(index);
        expect(numbers(slow.table)).toEqual([1, 2, 3]);
        expect(said(slow)).toEqual(said(index));
    });

    test.each(['after a lock', 'at once'])(
        'another account’s drive on the same client shows nothing here, %s',
        async (when) => {
            const OTHER = '33333333-3333-4333-8333-333333333333';
            const mine = drive();
            mine.file(1, photo(1));
            const theirs = drive(OTHER);
            theirs.file(2, photo(2));
            let current = mine;
            const api = {
                changes: (...asked: Parameters<DriveApi['changes']>) =>
                    current.api.changes(...asked),
            } as unknown as DriveApi;
            const now = worker({ api }, createMemoryMirror());
            const index = indexOf(now);
            await now.client.buildCatalogue(WS);
            await index.start();
            await done(index);
            if (when === 'after a lock') now.client.close();
            current = theirs;
            const seen = new Set<number>();
            index.subscribe(() => numbers(index.table).forEach((n) => seen.add(n)));
            await now.client.buildCatalogue(OTHER);
            expect(now.client.catalogued(id(2))).not.toBeNull();
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(index.table.count).toBe(0);
            expect(index.state).toMatchObject({ settled: false, reading: 0 });
            // Nor on a page opened now, or asked to look again.
            const later = indexOf(now);
            await later.start();
            later.refresh();
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(later.table.count).toBe(0);
            // And back: from the tree, with only one's own.
            now.client.close();
            current = mine;
            await now.client.buildCatalogue(WS);
            await done(index);
            expect(numbers(index.table)).toEqual([1]);
            expect([...seen]).toEqual([1]);
        },
    );

    /* The phones' core is held to the same cases (photo-index-cases.md, rule 2). */
    test.each(rereads)('$name', async ({ was, now, waits, meanwhile, last, ends }) => {
        const server = drive();
        const folders = new Set([id(9)]);
        server.folder(9);
        const file = (given: typeof was): Said => ({
            name: given.name,
            photo: {
                kind: 'picture',
                taken: given.taken === null ? { state: 'none' } : { state: 'utc', at: given.taken },
            },
        });
        server.file(1, file(was), was.backedUp ? id(9) : ROOT);
        const at = worker(server, createMemoryMirror());
        const index = indexOf(at, folders);
        await at.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        const stands = () =>
            said(index)
                .filter(({ marks }) => marks & PHOTO_SHOWN)
                .map(({ taken }) => taken.at)[0] ?? null;
        const before = stands();
        expect(before !== null).toBe(waits);

        const answers: (() => void)[] = [];
        at.on.read = () => new Promise<void>((resolve) => void answers.push(resolve));
        if (was.backedUp !== now.backedUp) server.move(1, ROOT);
        server.details(1, file(now));
        await at.client.catchUp();
        await vi.waitFor(() => expect(answers).toHaveLength(1));
        expect(stands()).toBe(before);
        if (meanwhile === 'gone') server.trash(1);
        if (meanwhile === 'again') server.details(1, file(last!));
        const heard: (number | null)[] = [];
        index.subscribe(() => heard.push(stands()));
        await at.client.catchUp();
        at.on.read = null;
        answers[0]!();
        await done(index);
        expect(stands()).toBe(ends);
        // Never what came too late.
        if (meanwhile) expect(heard).not.toContain(now.taken);
    });

    test('a changed photo isn’t settled until it’s read, and what was asked of its old version is dropped', async () => {
        const server = drive();
        for (const n of [1, 2]) server.file(n, photo(n));
        const now = worker(server, createMemoryMirror());
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        const told: { settled: boolean; days: number[] }[] = [];
        index.subscribe(() =>
            told.push({
                settled: index.state.settled,
                days: said(index).map(({ taken }) => (taken.at - JUNE) / DAY),
            }),
        );
        const answers: (() => void)[] = [];
        now.on.read = () => new Promise<void>((resolve) => void answers.push(resolve));
        server.details(1, photo(10));
        await now.client.catchUp();
        expect(index.state.settled).toBe(false);
        await vi.waitFor(() => expect(answers).toHaveLength(1));
        expect(index.state).toMatchObject({ settled: false, reading: 1 });
        // Changed again before the first answer: that says what the photo no longer is.
        server.details(1, photo(20));
        await now.client.catchUp();
        answers[0]!();
        await vi.waitFor(() => expect(answers).toHaveLength(2));
        expect(index.state.settled).toBe(false);
        answers[1]!();
        await done(index);
        expect(told.at(-1)).toEqual({ settled: true, days: [20, 2] });
        expect(told.flatMap(({ days }) => days)).not.toContain(10);
        expect(told.filter(({ settled, days }) => settled && days[0] !== 20)).toEqual([]);
    });
});

describe('the kept copy is a help, never a condition', () => {
    beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
    afterEach(() => void vi.restoreAllMocks());

    test('one that can’t be kept holds up nothing, and is tried again until it is', async () => {
        const server = drive();
        // One with no value of its own is in the table, and to be kept, before the others are read.
        server.file(1, { name: 'old.jpg', modified: new Date(JUNE).toISOString() });
        for (let n = 2; n <= 150; n++) server.file(n, photo(n));
        const mirror = createMemoryMirror();
        let full = 3;
        const keepPhotoIndex = vi.fn<NonNullable<TreeMirror['keepPhotoIndex']>>(async (...kept) => {
            if (full-- > 0) throw new DOMException('No room.', 'QuotaExceededError');
            await mirror.keepPhotoIndex!(...kept);
        });
        const now = worker(server, { ...mirror, keepPhotoIndex });
        const index = indexOf(now, new Set(), 20);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        expect(index.table.count).toBe(150);
        // Nothing changes any more: what is unsaved is saved all the same.
        await vi.waitFor(async () => expect(await mirror.photoIndex!(WS)).not.toBeNull());
        expect(keepPhotoIndex).toHaveBeenCalledTimes(4);
        const later = indexOf(worker(server, mirror));
        await later.start();
        expect(later.table.count).toBe(150);
    });

    test('one that never can isn’t tried for ever', async () => {
        const server = drive();
        server.file(1, photo(1));
        const keepPhotoIndex = vi.fn<NonNullable<TreeMirror['keepPhotoIndex']>>(async () => {
            throw new DOMException('No room.', 'QuotaExceededError');
        });
        const now = worker(server, { ...createMemoryMirror(), keepPhotoIndex });
        const index = indexOf(now, new Set(), 2);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        await vi.waitFor(() => expect(keepPhotoIndex).toHaveBeenCalledTimes(5));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(keepPhotoIndex).toHaveBeenCalledTimes(5);
        server.file(2, photo(2));
        await now.client.catchUp();
        await vi.waitFor(() => expect(numbers(index.table)).toEqual([1, 2]));
    });

    test('one that can’t be read costs the reading, and no photo', async () => {
        const server = drive();
        for (const n of [1, 2]) server.file(n, photo(n));
        const mirror = createMemoryMirror();
        const now = worker(server, {
            ...mirror,
            photoIndex: async () => {
                throw new DOMException('The connection was lost.', 'UnknownError');
            },
        });
        const index = indexOf(now);
        await now.client.buildCatalogue(WS);
        await index.start();
        await done(index);
        expect(numbers(index.table)).toEqual([1, 2]);
    });
});

test('photos that come in one by one are kept together, the last of them too', async () => {
    const server = drive();
    server.file(1, photo(1));
    const mirror = createMemoryMirror();
    const keepPhotoIndex = vi.fn<NonNullable<TreeMirror['keepPhotoIndex']>>((...kept) =>
        mirror.keepPhotoIndex!(...kept),
    );
    const now = worker(server, { ...mirror, keepPhotoIndex });
    const index = createPhotoIndex({
        client: now.client,
        rpc: now.rpc,
        userId: USER,
        workspaceId: WS,
        kindOf: () => 'picture',
        keepMs: 2_500,
    });
    open.push(index);
    await now.client.buildCatalogue(WS);
    await index.start();
    for (let n = 2; n <= 6; n++) {
        server.file(n, photo(n));
        await now.client.catchUp();
        await vi.waitFor(() => expect(index.table.count).toBe(n));
    }
    expect(keepPhotoIndex).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(keepPhotoIndex).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    const later = indexOf(worker(server, mirror));
    await later.start();
    expect(shown(later)).toEqual([1, 2, 3, 4, 5, 6]);
});

test('a drawing is shown while its folder is one a phone backs up to, and nothing is read for that', async () => {
    const server = drive();
    server.folder(50);
    server.folder(51, id(50));
    server.file(1, { name: 'screenshot.png' }, id(51));
    server.file(2, photo(2));
    // Without a day of its own as well, and read for the first time once the page is open.
    server.file(3, { name: 'drawing.png', photo: { taken: { state: 'none' } } }, id(51));
    const folders = new Set<string>();
    const now = worker(server, createMemoryMirror());
    const index = indexOf(now, folders);
    await now.client.buildCatalogue(WS);
    await index.start();
    await done(index);
    expect(shown(index)).toEqual([2]);
    folders.add(id(50));
    index.refresh();
    await vi.waitFor(() => expect(shown(index)).toEqual([1, 2, 3]));
    server.file(4, { name: 'other.png', photo: { taken: { state: 'none' } } }, id(51));
    await now.client.catchUp();
    await vi.waitFor(() => expect(shown(index)).toEqual([1, 2, 3, 4]));
    folders.clear();
    index.refresh();
    await vi.waitFor(() => expect(shown(index)).toEqual([2]));
    expect(now.asked.flat().sort()).toEqual([id(2), id(3), id(4)]);
});

/* The same throws every time, for each use its own: how far one has got hangs on nothing else. */
const dice = (seed: number) => (below: number) => {
    seed = (seed * 48_271) % 0x7fffffff;
    return seed % below;
};

test('whatever happens in the drive, and however it is heard, the index says what a new one would', async () => {
    const server = drive();
    for (const n of [90, 91, 92]) server.folder(n, n === 92 ? id(91) : ROOT);
    const folders = [ROOT, id(90), id(91), id(92)];
    const pair = (n: number) => String(n).padStart(32, '1');
    const some = (n: number, random: ReturnType<typeof dice>): Said => {
        const kind = random(5);
        const state = (['live-still', 'live-video', 'raw', 'raw-jpeg'] as const)[random(4)]!;
        const details = {
            taken: { state: 'local-no-offset', at: JUNE + random(9_999) * DAY } as const,
            ...(random(2) && { pair: { state, id: pair(random(3)) } }),
        };
        return kind === 0
            ? { name: `${n}.png` }
            : kind === 1
              ? { name: `${n}.txt` }
              : {
                    name: `${n}.${state === 'live-video' ? 'mov' : 'jpg'}`,
                    ...(kind > 2 && { photo: details }),
                };
    };
    const there = new Set<number>();
    function change(seed: number) {
        const random = dice(seed);
        for (let step = random(6); step >= 0; step--) {
            const n = 1 + random(40);
            const what = there.has(n) ? 1 + random(8) : 0;
            if (what === 0) {
                server.file(n, some(n, random), folders[random(4)]);
                there.add(n);
            } else if (what === 1) server.details(n, some(n, random));
            else if (what === 2) server.content(n, some(n, random), seed);
            else if (what === 3) server.trash(n);
            else if (what === 4) server.restore(n);
            else if (what === 5) server.move(n, folders[random(4)]!);
            else if (what === 6) server.trash(90 + random(2));
            else server.restore(90 + random(2));
        }
    }
    // A device that can keep the index only now and then, and now and then can't read it.
    const device = createIndexedDbMirror(`photos-${crypto.randomUUID()}`);
    const luck = dice(11);
    const fails = (one: number) => {
        if (!luck(one)) throw new DOMException('No room.', 'QuotaExceededError');
    };
    const mirror: TreeMirror = {
        ...device,
        keepPhotoIndex: async (...kept) => {
            fails(2);
            await device.keepPhotoIndex!(...kept);
        },
        photoIndex: async (...asked) => {
            fails(4);
            return device.photoIndex!(...asked);
        },
    };
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let now = worker(server, mirror);
    let index = indexOf(now, new Set(), 5);
    await now.client.buildCatalogue(WS);
    await index.start();
    const random = dice(7);
    const happened = { meanwhile: 0, restarted: 0, opened: 0 };
    for (let round = 0; round < 40; round++) {
        change(100 + round);
        // In every other round more happens while the first values of it are read.
        const { client, on } = now;
        on.read = random(2)
            ? null
            : async () => {
                  on.read = null;
                  happened.meanwhile++;
                  change(200 + round);
                  await client.catchUp();
              };
        const how = random(4);
        if (how > 1) await client.catchUp();
        else if (how === 1) {
            // Left and come back to, with whatever was under way.
            happened.restarted++;
            await client.catchUp();
            index.stop();
            await index.start();
        } else {
            // The app is opened again, on whatever was kept.
            happened.opened++;
            index.stop();
            client.close();
            now = worker(server, mirror);
            index = indexOf(now, new Set(), 5);
            void now.client.buildCatalogue(WS);
            await index.start();
        }
        await done(index);
        const fresh = worker(server, createMemoryMirror());
        const anew = indexOf(fresh);
        await fresh.client.buildCatalogue(WS);
        await anew.start();
        await done(anew);
        // A change made as the app was closed may not have been pulled yet.
        await vi.waitFor(() => expect(said(index), `round ${round}`).toEqual(said(anew)), {
            interval: 5,
        });
        anew.stop();
    }
    expect(Math.min(...Object.values(happened))).toBeGreaterThan(3);
    expect(warned).toHaveBeenCalled();
    warned.mockRestore();
}, 60_000);
