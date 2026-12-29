// @vitest-environment node
import {
    emptyPhotoTable,
    PHOTO_YOURS,
    PHOTO_SHOWN,
    putPhoto,
    type PhotoTable,
} from '@hushos/crypto/photo-index';
import type { DriveClient, DriveNode } from '@hushos/drive/client';
import type { PhotoIndex } from '@hushos/drive/photos';
import { describe, expect, test, vi } from 'vitest';
import cases from '../../../../../crates/hushos-core/fixtures/photo-index-cases.json';
import { createPhotoSpaces, photosOf } from './timeline';

/*
 * Whose photos the page shows, and which of them may be opened: the index is what this device kept, so a
 * photo may be drawn that is gone; the server's word decides whether anything opens. A family's folder that
 * closes takes its photos off the page at once.
 */

const id = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const JUNE = Date.UTC(2024, 5, 14);
const DAY = 86_400_000;
/* `half`: which half of a pair it is, by the pair's id. */
const table = (...photos: [n: number, marks: number, half?: [string, string]][]): PhotoTable => {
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
            pair: half ? { state: half[0], id: half[1] } : { state: 'unknown' },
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
        /* What is drawn ahead of a tree this device doesn't hold yet. */
        ahead: new Map<string, DriveNode>(),
        early: (at: string) => index.ahead.get(at) ?? null,
        get isEarly() {
            return index.ahead.size > 0;
        },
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
            table([2, PHOTO_SHOWN | PHOTO_YOURS], [4, PHOTO_SHOWN], [8, PHOTO_YOURS]),
        );
        expect(shown(null)).toEqual([id(1), id(2), id(3)]);
        expect(shown('lee')).toEqual([id(2), id(4)]);
    });

    test('a family folder not accepted by its last check shows nothing; one that closes goes at once', () => {
        const at = page(table([1, PHOTO_SHOWN]), table([2, PHOTO_SHOWN | PHOTO_YOURS]));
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
        const at = page(table([1, PHOTO_SHOWN]), table([2, PHOTO_SHOWN | PHOTO_YOURS]));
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

    test('drawn ahead of the tree has a row for its picture, and opens nothing until the tree is in', () => {
        const at = only();
        at.mine.file(1);
        const row = at.mine.rows.get(id(1))!;
        at.mine.rows.clear();
        // The client says so of any row it doesn't have, once the feed is in: one deleted meanwhile, too.
        expect(at.mine.client.rowSettled(id(1))).toBe(true);
        const { ahead } = at.indexes.own.spies;
        ahead.set(id(1), row);
        expect(photos(at)).toMatchObject({ early: true });
        expect([photos(at).row(0)?.id, photos(at).settled(0)]).toEqual([id(1), null]);
        // Loading failed: they stay, and no more are on their way.
        at.mine.says('failed');
        expect(photos(at)).toMatchObject({ early: false, count: 1 });
        expect(photos(at).row(0)?.id).toBe(id(1));
        at.mine.says('pulling');
        expect(photos(at).early).toBe(true);
        // The tree's own row has the last word.
        at.mine.rows.set(id(1), { ...row, trashedAt: '2026-12-01T00:00:00.000Z' });
        expect(photos(at).row(0)).toBeNull();
        ahead.clear();
        expect(photos(at)).toMatchObject({ early: false });
    });

    test('is found by its id, and one that isn’t there is not', () => {
        const at = page(table([1, PHOTO_SHOWN], [2, PHOTO_SHOWN], [3, 0]), table([5, PHOTO_SHOWN]));
        expect(photos(at).indexOf(id(2))).toBe(1);
        // Kept but not shown; and in the family's alone.
        expect(photos(at).indexOf(id(3))).toBe(-1);
        expect(photos(at).indexOf(id(5))).toBe(-1);
    });
});

/* The files of a case in the own drive, and what `whole` makes of each photo among them. */
describe('what goes along with a photo', () => {
    type Case = (typeof cases.halves)[number];
    type File = Case['files'][number] & { unknown?: boolean; now?: string; shown?: boolean };
    const [STILL, VIDEO] = cases.halves[0]!.files as [File, File];
    const holding = (files: readonly File[], reading = false) => {
        const nOf = (file: File) => Number(file.id.slice(-12));
        const shown = ({ pair, shown }: File) =>
            shown || /still|jpeg/.test(pair.state) ? PHOTO_SHOWN : 0;
        const made = page(
            table(
                ...files.map((file): [number, number, [string, string]] => [
                    nOf(file),
                    shown(file),
                    [file.pair.state, file.pair.id],
                ]),
            ),
            table(),
        );
        for (const file of files) {
            const n = nOf(file);
            made.mine.file(n, file.now === 'version' ? 900 : undefined);
            Object.assign(made.mine.rows.get(id(n))!, {
                name: file.name,
                metadataVersion: file.now === 'details' ? 2 : 1,
                workspaceId: 'own',
                parentId: file.folderId,
            });
            if (file.unknown) made.mine.rows.delete(id(n));
        }
        made.indexes.own.spies.say({ settled: true, reading: reading ? 1 : 0 });
        return made;
    };
    /* Each picked photo by its id, with what goes along right behind it. */
    const whole = (made: ReturnType<typeof page>, ...picked: string[]) =>
        photosOf(made.spaces.spaces(), null)
            .whole(picked.flatMap((photo) => made.mine.rows.get(photo) ?? []))
            .map((node) => node.id);

    // The phones' half is held to the same (photo-index-cases.md, rule 9).
    test.each(cases.halves)('$name', ({ files, along, reading }) => {
        const made = holding(files, reading);
        for (const file of files as File[]) {
            if (file.unknown) continue;
            const half = along.find(([photo]) => photo === file.id);
            expect(whole(made, file.id)).toEqual(half ?? [file.id]);
        }
    });

    test('goes by the names while the tree is walked again', () => {
        const made = holding([STILL, VIDEO]);
        expect(whole(made, STILL.id)).toEqual([STILL.id, VIDEO.id]);
        made.indexes.own.spies.say({ settled: false, reading: 0 });
        expect(whole(made, STILL.id)).toEqual([STILL.id]);
    });

    test('is never one in the Trash', () => {
        const made = holding([STILL, VIDEO]);
        expect(whole(made, STILL.id)).toEqual([STILL.id, VIDEO.id]);
        made.mine.rows.get(VIDEO.id)!.trashedAt = '2026-01-01T00:00:00Z';
        expect(whole(made, STILL.id)).toEqual([STILL.id]);
    });

    test('is never one the server hasn’t confirmed, nor of another drive', () => {
        const unsure = holding([STILL, VIDEO]);
        unsure.mine.settled.delete(VIDEO.id);
        expect(whole(unsure, STILL.id)).toEqual([STILL.id]);
        const made = holding([STILL, VIDEO]);
        const theirs = { ...made.mine.rows.get(STILL.id)!, workspaceId: 'house' };
        expect(photosOf(made.spaces.spaces(), null).whole([theirs])).toEqual([theirs]);
    });
});
