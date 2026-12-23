// @vitest-environment node
import {
    emptyPhotoTable,
    PHOTO_OWN,
    PHOTO_SHOWN,
    putPhoto,
    type PhotoTable,
} from '@hushos/crypto/photo-index';
import type { DriveClient, DriveNode } from '@hushos/drive/client';
import type { PhotoIndex } from '@hushos/drive/photos';
import { describe, expect, test, vi } from 'vitest';
import { createPhotoSpaces, photosOf } from './timeline';

/*
 * Whose photos the page shows, and which of them may be opened: the index is what this device kept, so a
 * photo may be drawn that is gone; the server's word decides whether anything opens. A family's folder that
 * closes takes its photos off the page at once.
 */

const id = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const JUNE = Date.UTC(2024, 5, 14);
const DAY = 86_400_000;
/* `half`: which half of a pair it is, by the pair's number. */
const table = (...photos: [n: number, marks: number, half?: [string, number]][]): PhotoTable => {
    const made = emptyPhotoTable();
    for (const [slot, [n, marks, half]] of photos.entries())
        putPhoto(made, slot, {
            id: id(n),
            versionId: id(n + 500),
            detailsVersion: 1,
            kind: 'picture',
            marks,
            taken: { state: 'local', at: JUNE - n * DAY, offsetMinutes: 0 },
            place: { state: 'unknown' },
            lengthMs: null,
            pair: half
                ? { state: half[0], id: String(half[1]).padStart(32, '0') }
                : { state: 'unknown' },
        } as Parameters<typeof putPhoto>[2]);
    return made;
};
/* A drive whose rows and whose server's word can be changed. */
function drive() {
    const rows = new Map<string, DriveNode>();
    const settled = new Set<string>();
    const above = { trashedAt: null as string | null };
    const listeners = new Set<() => void>();
    /* What the client says of its whole tree. */
    const says = (phase: string) => {
        Object.assign(client, { catalogueState: { phase } });
        for (const listener of listeners) listener();
    };
    const file = (n: number, version = n + 500) => {
        rows.set(id(n), {
            id: id(n),
            trashedAt: null,
            openError: null,
            currentVersion: { id: id(version) },
        } as unknown as DriveNode);
        settled.add(id(n));
    };
    const client = {
        catalogued: (at: string) => rows.get(at) ?? null,
        rowSettled: (at: string) => settled.has(at),
        ancestorsOf: () => [above],
        catalogueState: { phase: 'opening' },
        subscribeCatalogue: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        buildCatalogue: vi.fn(async () => {}),
    } as unknown as DriveClient;
    return { client, rows, settled, above, file, says, listeners };
}
function indexOver(photos: PhotoTable) {
    const listeners = new Set<() => void>();
    const index = {
        table: photos,
        state: { revision: 0, settled: false, reading: 0 },
        /* What the index hears of the tree, told as it tells it. */
        say(state: { settled: boolean; reading: number }) {
            index.state = { ...state, revision: index.state.revision + 1 };
            for (const listener of listeners) listener();
        },
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        start: vi.fn(async () => {}),
        stop: vi.fn(),
        refresh: vi.fn(),
    };
    return { index: index as unknown as PhotoIndex, spies: index };
}
type Entries = {
    workspaceId: string;
    groupId: string;
    family: string | null;
    client: DriveClient;
    searchable: boolean;
}[];

function page(own: PhotoTable, family: PhotoTable) {
    const [mine, theirs] = [drive(), drive()];
    const indexes = { own: indexOver(own), house: indexOver(family) };
    const families: { now: Entries } = {
        now: [
            {
                workspaceId: 'house',
                groupId: 'lee',
                family: 'The Lees',
                client: theirs.client,
                searchable: true,
            },
        ],
    };
    let changed = () => {};
    const spaces = createPhotoSpaces({
        own: { workspaceId: 'own', client: mine.client },
        families: () => families.now,
        onFamilies: (listener) => {
            changed = listener;
            return () => {};
        },
        openIndex: (_client, workspaceId) => indexes[workspaceId as 'own' | 'house'].index,
    });
    const stop = spaces.start();
    const shown = (group: string | null) => {
        const photos = photosOf(spaces.spaces(), group);
        return Array.from({ length: photos.count }, (_, photo) => photos.at(photo).id);
    };
    return { spaces, stop, shown, mine, theirs, families, indexes, changed: () => changed() };
}

const readOf = (at: ReturnType<typeof page>, group: string | null) =>
    photosOf(at.spaces.spaces(), group).read?.map(({ read }) => read);

describe('whose photos', () => {
    test('yours: your own, and of the family’s only what your phone put there; the family’s: all of its own', () => {
        const { shown } = page(
            table([1, PHOTO_SHOWN], [3, PHOTO_SHOWN], [9, 0]),
            table([2, PHOTO_SHOWN | PHOTO_OWN], [4, PHOTO_SHOWN], [8, PHOTO_OWN]),
        );
        expect(shown(null)).toEqual([id(1), id(2), id(3)]);
        expect(shown('lee')).toEqual([id(2), id(4)]);
    });

    test('a family folder not accepted by its last check shows nothing; one that closes goes at once', () => {
        const at = page(table([1, PHOTO_SHOWN]), table([2, PHOTO_SHOWN | PHOTO_OWN]));
        const told = vi.fn();
        at.spaces.subscribe(told);
        at.families.now = at.families.now.map((entry) => ({ ...entry, searchable: false }));
        at.changed();
        expect(told).toHaveBeenCalled();
        expect(at.shown(null)).toEqual([id(1)]);
        expect(at.shown('lee')).toEqual([]);
        // What is open from it is told so, and nothing of one's own is.
        const holds = (group: string | null, space: string) =>
            photosOf(at.spaces.spaces(), group).holds(space);
        expect([holds('lee', 'house'), holds(null, 'own')]).toEqual([false, true]);
        expect(at.indexes.house.spies.stop).toHaveBeenCalled();
        // Accepted again: back.
        at.families.now = at.families.now.map((entry) => ({ ...entry, searchable: true }));
        at.changed();
        expect(at.shown('lee')).toEqual([id(2)]);
        expect(holds('lee', 'house')).toBe(true);
    });

    test('the page left, every index stops', () => {
        const at = page(table([1, PHOTO_SHOWN]), table([2, PHOTO_SHOWN]));
        at.stop();
        for (const { spies } of Object.values(at.indexes)) expect(spies.stop).toHaveBeenCalled();
        expect([at.mine.listeners.size, at.theirs.listeners.size]).toEqual([0, 0]);
        expect(at.spaces.spaces()).toEqual([]);
    });

    test('nobody is told there are no photos before all of them were looked at; a change then takes nothing back', () => {
        const at = page(table(), table());
        const whole = () => readOf(at, null)!.every((read) => read === 'whole');
        const { own, house } = at.indexes;
        own.spies.say({ settled: true, reading: 0 });
        expect(whole()).toBe(false);
        house.spies.say({ settled: true, reading: 7 });
        expect(whole()).toBe(false);
        house.spies.say({ settled: true, reading: 0 });
        expect(whole()).toBe(true);
        house.spies.say({ settled: false, reading: 0 });
        expect(whole()).toBe(true);
    });

    test('before it began, and as it begins, nothing says that there are none', () => {
        const { client } = drive();
        const spaces = createPhotoSpaces({
            own: { workspaceId: 'own', client },
            families: () => [],
            onFamilies: () => () => {},
            openIndex: () => indexOver(table()).index,
        });
        for (const group of [null, 'lee']) expect(photosOf(spaces.spaces(), group).read).toBeNull();
        const told = vi.fn();
        spaces.subscribe(told);
        spaces.start();
        expect(told).toHaveBeenCalled();
        expect(photosOf(spaces.spaces(), null).read).toEqual([{ family: false, read: 'pending' }]);
    });

    test('a drive that couldn’t be opened is told from an empty one, asked again, and forgotten once it opens', () => {
        const at = page(table(), table());
        const read = (group: string | null) => readOf(at, group);
        at.indexes.own.spies.say({ settled: true, reading: 0 });
        const told = vi.fn();
        at.spaces.subscribe(told);
        at.theirs.says('failed');
        expect(told).toHaveBeenCalledTimes(1);
        expect([read(null), read('lee')]).toEqual([['whole', 'failed'], ['failed']]);
        at.spaces.retry();
        expect(at.theirs.client.buildCatalogue).toHaveBeenCalledWith('house');
        expect(at.mine.client.buildCatalogue).not.toHaveBeenCalled();
        at.theirs.says('opening');
        expect(read('lee')).toEqual(['pending']);
        at.indexes.house.spies.say({ settled: true, reading: 0 });
        // Read once: a later pull that fails doesn't make it unknown.
        at.theirs.says('failed');
        expect(read('lee')).toEqual(['whole']);
    });

    test('a folder nothing has begun to open is told from one that is opening', () => {
        const at = page(table(), table());
        at.theirs.says('idle');
        expect(readOf(at, 'lee')).toEqual(['idle']);
        at.theirs.says('pulling');
        expect(readOf(at, 'lee')).toEqual(['pending']);
    });

    test('a family’s photo knows whose it is by its own folder', () => {
        const at = page(table([1, PHOTO_SHOWN]), table([2, PHOTO_SHOWN | PHOTO_OWN]));
        const photos = photosOf(at.spaces.spaces(), null);
        const said = [photos.at(0), photos.at(1)].map(({ groupId, family }) => [groupId, family]);
        expect(said).toEqual([
            [null, null],
            ['lee', 'The Lees'],
        ]);
    });

    test('where the phones back up, once known, is asked of every index', () => {
        const at = page(table([1, PHOTO_SHOWN]), table([2, PHOTO_SHOWN]));
        const folders = new Set(['camera']);
        at.spaces.backsUpTo(folders);
        at.spaces.backsUpTo(folders);
        for (const { spies } of Object.values(at.indexes))
            expect(spies.refresh).toHaveBeenCalledTimes(1);
    });
});

describe('a photo the index still has', () => {
    const only = () => page(table([1, PHOTO_SHOWN]), table());
    const photos = (at: ReturnType<typeof only>) => photosOf(at.spaces.spaces(), null);

    test('opens once its row is here and the server has said so', () => {
        const at = only();
        expect(photos(at).settled(0)).toBeNull();
        at.mine.file(1);
        at.mine.settled.clear();
        expect(photos(at).row(0)?.id).toBe(id(1));
        expect(photos(at).settled(0)).toBeNull();
        at.mine.settled.add(id(1));
        expect(photos(at).settled(0)?.id).toBe(id(1));
    });

    test.each([
        ['deleted elsewhere', (at: ReturnType<typeof only>) => at.mine.rows.clear()],
        [
            'moved to the Trash',
            (at: ReturnType<typeof only>) =>
                void (at.mine.rows.get(id(1))!.trashedAt = '2026-12-01T00:00:00.000Z'),
        ],
        [
            'in a folder that was moved there',
            (at: ReturnType<typeof only>) =>
                void (at.mine.above.trashedAt = '2026-12-01T00:00:00.000Z'),
        ],
        ['replaced by another version', (at: ReturnType<typeof only>) => at.mine.file(1, 900)],
        [
            'that no longer opens',
            (at: ReturnType<typeof only>) => void (at.mine.rows.get(id(1))!.openError = 'No.'),
        ],
    ])('and that was %s opens nothing', (_, gone) => {
        const at = only();
        at.mine.file(1);
        expect(photos(at).settled(0)).not.toBeNull();
        gone(at);
        expect([photos(at).row(0), photos(at).settled(0)]).toEqual([null, null]);
    });

    test('is found by its id, and one that isn’t there is not', () => {
        const at = page(table([1, PHOTO_SHOWN], [2, PHOTO_SHOWN], [3, 0]), table([5, PHOTO_SHOWN]));
        expect(photos(at).indexOf(id(2))).toBe(1);
        // Kept but not shown; and in the family's alone.
        expect(photos(at).indexOf(id(3))).toBe(-1);
        expect(photos(at).indexOf(id(5))).toBe(-1);
    });
});

describe('what goes along with a photo', () => {
    const LIVE = 1;
    const RAW = 2;
    /* Files 1 and 2 are a Live Photo, 3 and 4 a JPEG and its RAW, 5 stands alone; 6 is a video of another pair. */
    const at = () => {
        const made = page(
            table(
                [1, PHOTO_SHOWN, ['live-still', LIVE]],
                [2, 0, ['live-video', LIVE]],
                [3, PHOTO_SHOWN, ['raw-jpeg', RAW]],
                [4, 0, ['raw', RAW]],
                [5, PHOTO_SHOWN],
                [6, 0, ['live-video', 9]],
            ),
            table([11, PHOTO_SHOWN, ['live-still', LIVE]]),
        );
        for (const n of [1, 2, 3, 4, 5, 6]) {
            made.mine.file(n);
            put(made.mine, n, { workspaceId: 'own', parentId: 'camera' });
        }
        made.theirs.file(11);
        put(made.theirs, 11, { workspaceId: 'house', parentId: 'camera' });
        return made;
    };
    const put = ({ rows }: ReturnType<typeof drive>, n: number, over: Partial<DriveNode>) =>
        rows.set(id(n), { ...rows.get(id(n))!, ...over });
    const whole = (made: ReturnType<typeof page>, ...picked: number[]) =>
        photosOf(made.spaces.spaces(), null)
            .whole(picked.map((n) => made.mine.rows.get(id(n)) ?? made.theirs.rows.get(id(n))!))
            .map((node) => Number(node.id.slice(-2)));

    test('is the file hidden behind it, and nothing of any other', () => {
        expect(whole(at(), 5, 1)).toEqual([5, 1, 2]);
        expect(whole(at(), 3)).toEqual([3, 4]);
    });

    test('is never one in another folder, in the Trash, or not the server’s word yet; nor of another drive', () => {
        const moved = at();
        put(moved.mine, 2, { parentId: 'elsewhere' });
        expect(whole(moved, 1)).toEqual([1]);
        const trashed = at();
        put(trashed.mine, 2, { trashedAt: '2026-01-01T00:00:00Z' });
        expect(whole(trashed, 1)).toEqual([1]);
        const unsure = at();
        unsure.mine.settled.delete(id(2));
        expect(whole(unsure, 1)).toEqual([1]);
        expect(whole(at(), 11)).toEqual([11]);
    });
});
