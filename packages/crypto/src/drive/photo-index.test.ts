import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import cases from '../../../../crates/hushos-core/fixtures/photo-index-cases.json';
import { createDeviceKey, rememberAccountKey } from '../account/device';
import { decode } from '../primitives/keys';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from '../session';
import {
    dropPhoto,
    emptyPhotoTable,
    packPhotoIndex,
    PHOTO_ENTRY_BYTES,
    photoAt,
    photoEntryOf,
    photoIdAt,
    photoInYours,
    photoPairings,
    PHOTO_OWN,
    PHOTO_SHOWN,
    PHOTO_YOURS,
    photosShown,
    photoStillAt,
    putPhoto,
    timelineOf,
    unpackPhotoIndex,
    type PhotoEntry,
    type PhotoFile,
} from './photo-index';
import { openPhotoIndex, sealPhotoIndex } from './photo-index-seal';

/*
 * The photo index against the cases the phones' twin reads too (photo-index-cases.md), and what must
 * never open or be drawn: another account's, another space's, one that was cut or changed, one of a
 * layout this app doesn't know.
 */

const { userId, workspaceId } = cases;
const root = decode(cases.root);
const place = { userId, workspaceId };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const tableOf = (entries: readonly unknown[]) => {
    const table = emptyPhotoTable();
    for (const entry of entries) putPhoto(table, table.count, entry as PhotoEntry);
    return table;
};
const entriesOf = (table: ReturnType<typeof emptyPhotoTable>) =>
    Array.from({ length: table.count }, (_, slot) => photoAt(table, slot));
const FULL = cases.entries.map(({ entry }) => entry as PhotoEntry);
const OTHER = '33333333-3333-4333-8333-333333333333';

describe('the bytes', () => {
    test.each(cases.entries)('$name', ({ entry, hex }) => {
        const table = tableOf([entry]);
        expect(Buffer.from(table.bytes.subarray(0, 80)).toString('hex')).toBe(hex);
        expect(photoAt({ bytes: new Uint8Array(Buffer.from(hex, 'hex')), count: 1 }, 0)).toEqual(
            entry,
        );
    });

    test.each(cases.index)('$name: packed, sealed and read back', async (given) => {
        const entries =
            given.entries ??
            Array.from({ length: given.count }, (_, index) => ({
                ...FULL[3]!,
                id: `a0000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
                versionId: `b0000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
                detailsVersion: 1,
                marks: 1,
                taken: { state: 'local-no-offset', at: 1_718_390_520_000 },
                place: { state: 'unknown' },
                pair: { state: 'unknown' },
            }));
        const body = packPhotoIndex(tableOf(entries), given.earlierKeys);
        expect([body.length, sha(body)]).toEqual([given.bytes, given.bodySha256]);
        const sealed = await sealPhotoIndex(root, place, body, decode(cases.nonce));
        expect(sha(sealed)).toBe(given.sealedSha256);
        const read = unpackPhotoIndex((await openPhotoIndex(root, place, sealed))!)!;
        expect(entriesOf(read)).toEqual(entries);
        expect(read.earlierKeys).toBe(given.earlierKeys);
    });

    test('a state of a later app reads as not known, and the rest of the entry stays', () => {
        const table = tableOf([FULL[0]!]);
        for (const at of [38, 39, 50]) table.bytes[at] = 200;
        expect(photoAt(table, 0)).toMatchObject({
            id: FULL[0]!.id,
            taken: { state: 'unknown' },
            place: { state: 'unknown' },
            pair: { state: 'unknown' },
        });
    });

    test.each(cases.refused)('no index: $name', ({ entries }) => {
        expect(unpackPhotoIndex(packPhotoIndex(tableOf(entries)))).toBeNull();
    });

    test('an index of another layout, or whose length isn’t what its photos make, is no index', () => {
        const body = packPhotoIndex(tableOf(FULL));
        expect(unpackPhotoIndex(body)).not.toBeNull();
        const later = body.slice();
        later[0] = 2;
        expect(unpackPhotoIndex(later)).toBeNull();
        const more = body.slice();
        new DataView(more.buffer).setUint32(4, 820);
        expect(unpackPhotoIndex(more)).toBeNull();
        expect(unpackPhotoIndex(body.subarray(0, 16))).toBeNull();
        expect(unpackPhotoIndex(new Uint8Array(0))).toBeNull();
    });

    test('taking photos out leaves every other one whole', () => {
        const table = tableOf(FULL);
        dropPhoto(table, 1);
        dropPhoto(table, table.count - 1);
        expect(entriesOf(table).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
            FULL[0],
            FULL[2],
            FULL[4],
        ]);
        dropPhoto(table, 0);
        dropPhoto(table, 0);
        dropPhoto(table, 0);
        expect(table.count).toBe(0);
        // What was dropped isn't sealed again with the rest.
        expect(
            packPhotoIndex(table)
                .subarray(16)
                .every((byte) => byte === 0),
        ).toBe(true);
    });

    test('an entry is made again for another version, and for other details of the same one', () => {
        const [entry] = FULL;
        const table = tableOf([entry]);
        expect(photoStillAt(table, 0, entry!.versionId, entry!.detailsVersion)).toBe(true);
        expect(photoStillAt(table, 0, entry!.versionId, entry!.detailsVersion - 1)).toBe(false);
        expect(photoStillAt(table, 0, FULL[1]!.versionId, entry!.detailsVersion)).toBe(false);
    });
});

describe('what must not open', () => {
    const body = packPhotoIndex(tableOf(FULL));
    const sealed = sealPhotoIndex(root, place, body);

    test('sealed twice, it is never the same bytes', async () => {
        expect(sha(await sealPhotoIndex(root, place, body))).not.toBe(sha(await sealed));
    });
    test.each([
        [
            'another account’s, or one from before the account’s keys were replaced',
            () => ({ key: crypto.getRandomValues(new Uint8Array(32)) }),
        ],
        ['one that says it is another account’s', () => ({ at: { userId: OTHER, workspaceId } })],
        ['another space’s', () => ({ at: { userId, workspaceId: OTHER } })],
    ])('%s', async (_, change) => {
        const { key = root, at = place }: { key?: Uint8Array<ArrayBuffer>; at?: typeof place } =
            change();
        expect(await openPhotoIndex(key, at, await sealed)).toBeNull();
        expect(await openPhotoIndex(root, place, await sealed)).toEqual(body);
    });
    test('one that was cut, anywhere', async () => {
        const whole = await sealed;
        for (const length of [0, 1, 24, 25, 40, 41, 65_536, whole.length - 1])
            expect(await openPhotoIndex(root, place, whole.subarray(0, length))).toBeNull();
    });
    test('one with a byte changed: its form, its nonce, its photos, its tag', async () => {
        const whole = await sealed;
        for (const at of [0, 1, 24, 25, 200, whole.length - 1]) {
            const changed = whole.slice();
            changed[at]! ^= 1;
            expect(await openPhotoIndex(root, place, changed)).toBeNull();
        }
    });
});

describe('the worker', () => {
    async function session(key: Uint8Array<ArrayBuffer>) {
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(key, deviceKey, {
            userId,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: 'device',
        });
        const opened = createCryptoSession();
        let id = 0;
        const call = <K extends keyof CryptoRequests>(operation: K, input: CryptoRequests[K]) =>
            opened.handle({ id: ++id, operation, input } as Parameters<
                typeof opened.handle
            >[0]) as Promise<CryptoResults[K]>;
        return { call, unlock: () => call('restore', { deviceKey, bundle }) };
    }
    const body = packPhotoIndex(tableOf(FULL));

    test('opens after a reload what it sealed before, for the account that is unlocked and no other', async () => {
        const before = await session(root);
        await before.unlock();
        const { sealed } = await before.call('drivePhotoIndexSeal', { ...place, body });
        const after = await session(root);
        await expect(after.call('drivePhotoIndexOpen', { ...place, sealed })).rejects.toThrow(
            'Unlock your account first.',
        );
        await after.unlock();
        expect((await after.call('drivePhotoIndexOpen', { ...place, sealed })).body).toEqual(body);
        await expect(
            after.call('drivePhotoIndexOpen', { userId: OTHER, workspaceId, sealed }),
        ).rejects.toThrow('Unlock your account first.');
    });
});

describe('what a file’s entry says', () => {
    test.each(cases.files)('$name', ({ file, entry }) => {
        const made = photoEntryOf(file as unknown as PhotoFile);
        expect(made).toEqual(entry);
        // And it is what the bytes hold.
        expect(photoAt(tableOf([made]), 0)).toEqual(entry);
    });
});

describe('which photos are in the timeline', () => {
    test.each(cases.shown)('$name', ({ photos }) => {
        const table = tableOf(
            photos.map(({ entry }, index) => ({ ...FULL[index % 5]!, ...entry })),
        );
        for (const [slot, { laterTime }] of (photos as { laterTime?: number }[]).entries())
            if (laterTime) table.bytes[slot * PHOTO_ENTRY_BYTES + 38] = laterTime;
        const shown = photosShown(
            table,
            photos.map(({ standing }) => standing),
        );
        expect(photos.map(({ standing }, index) => [standing.name, shown[index]])).toEqual(
            photos.map((photo) => [photo.standing.name, photo.shown]),
        );
    });
});

describe('which of a family’s photos are in Yours too', () => {
    test.each(cases.yours)('$name', ({ own, album, backedUp, yours }) => {
        const stands = { name: 'a.jpg', mime: null, folderId: 'folder', album, backedUp };
        expect(photoInYours(PHOTO_SHOWN | (own ? PHOTO_OWN : 0), stands)).toBe(yours);
        // Before its row is open, as it was kept.
        expect(photoInYours(yours ? PHOTO_YOURS : PHOTO_OWN, null)).toBe(yours);
    });
});

test('a photo has the files hidden behind it by their pair, and those alone', () => {
    const pair = (state: string, n: number) => ({ state, id: String(n).padStart(32, '0') });
    const made = (n: number, marks: number, half: object) => ({
        ...FULL[0]!,
        id: `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`,
        marks,
        pair: half,
    });
    const pairings = photoPairings(
        tableOf([
            made(1, 0, pair('live-video', 7)),
            made(2, PHOTO_SHOWN, pair('live-still', 7)),
            made(3, 0, pair('raw', 8)),
            made(4, PHOTO_SHOWN, pair('raw-jpeg', 8)),
            // A number of a pair of the other kind, one of nobody's, and a video that is shown itself.
            made(5, PHOTO_SHOWN, pair('live-still', 8)),
            made(6, 0, pair('live-video', 9)),
            made(7, PHOTO_SHOWN, pair('live-video', 10)),
            made(8, PHOTO_SHOWN, pair('live-still', 10)),
            // A copy of the first pair, and of its picture alone.
            made(9, PHOTO_SHOWN, pair('live-still', 7)),
            made(10, 0, pair('live-video', 7)),
            made(11, PHOTO_SHOWN, pair('live-still', 7)),
        ]),
    );
    const last = ({ id }: { id: string }) => Number(id.slice(-2));
    const said = [...pairings].map(([id, { shown, hidden }]) => [
        last({ id }),
        shown.map(last),
        hidden.map(last),
    ]);
    expect(said).toEqual([
        [2, [2, 9, 11], [1, 10]],
        [9, [2, 9, 11], [1, 10]],
        [11, [2, 9, 11], [1, 10]],
        [4, [4], [3]],
    ]);
});

describe('the order and the months', () => {
    test.each(cases.timeline)('$name', ({ zone, indexes, order, months }) => {
        const tables = indexes.map(({ wanted, photos }) => ({
            wanted,
            table: tableOf(photos.map((photo) => ({ ...FULL[3]!, ...photo }))),
        }));
        const made = timelineOf(tables, (at) => {
            const changes = zone.filter(([from]) => from != null && at >= from);
            return (changes.at(-1) ?? zone.find(([from]) => from == null))?.[1] ?? 0;
        });
        expect(
            Array.from(made.slot, (slot, index) =>
                Number(photoIdAt(tables[made.source[index]!]!.table, slot).slice(-12)),
            ),
        ).toEqual(order);
        expect(made.months).toEqual(months);
    });
});
