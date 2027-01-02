import { expect, test, vi, beforeEach, afterEach, describe } from 'vitest';
import type { NodeAttributes, NodeMetadata, PhotoDetails } from '@hushos/crypto';
import { UNKNOWN_PHOTO } from '@hushos/crypto/photo-details';
import { openPhoto, sealPhoto } from '@hushos/crypto/photo';
import { DriveApiError, type DriveApi, type VersionView } from './api';
import { createDriveClient, type DriveNode, type Rpc } from './client';
import { CHUNK, fakeFile, fakeStash, harness, node, settle } from './transfers.harness';
import type { MemoryFile, OwedPhoto, OwedPhotos, ReadPhoto } from './transfers';
import { UploadFeed } from './upload-feed';

/*
 * The `photo` value every new file's record carries: made of the bytes that are sent and of nothing
 * else. The fake worker gives the value in the clear, with the object it is for and what was hashed.
 */

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const { fingerprint: _, ...unknown } = UNKNOWN_PHOTO;
type Said = { objectId: string; key: string; details: PhotoDetails; hash: string | null };
const said = (h: ReturnType<typeof harness>): Said[] =>
    h.createdMetadata.map((metadata) => JSON.parse(metadata.attributes!.photo!));

const OBJECT = '99999999-9999-4999-8999-999999999999';
const SHARED_SPACE = '55555555-5555-4555-8555-555555555555';
const FAMILY_SPACE = '66666666-6666-4666-8666-666666666666';
const ME = '77777777-7777-4777-8777-777777777771';
const SHARER = '77777777-7777-4777-8777-777777777772';
const RELATIVE = '77777777-7777-4777-8777-777777777773';

const place = { state: 'at', latitudeE6: 38_711_900, longitudeE6: -9_130_400 } as const;
const taken = { state: 'local', at: 1_718_390_520_000, offsetMinutes: 60 } as const;
const pair = { state: 'live-still', id: '00112233445566778899aabbccddeeff' } as const;
const source: PhotoDetails = {
    kind: 'picture',
    edited: true,
    taken,
    place,
    lengthMs: 4_000,
    pair,
    fingerprint: 'the source’s',
};
/* Says a picture was taken where its first byte is 1, and that it names no place where it is 2. */
const readPhoto: ReadPhoto = async (file, bytes) => {
    const kind = file.type.startsWith('image/')
        ? 'picture'
        : file.type.startsWith('video/')
          ? 'video'
          : 'other';
    const first = bytes?.[0]?.[0];
    if (first === 1) return { ...unknown, kind, taken, place };
    return { ...unknown, kind, ...(first === 2 && { place: { state: 'none' } as const }) };
};
/* A file already there, whose record carries a value of its bytes and a colour. */
const replaced = (attributes: NodeAttributes = { colour: 'red', photo: 'of the old bytes' }) => ({
    ...node('doc'),
    kind: 'file' as const,
    metadataVersion: 6,
    metadata: { name: 'a.jpg', mime: null, size: 1, modified: null, attributes },
});
function memory(first: number, size = CHUNK, type = 'image/jpeg'): MemoryFile {
    const bytes = new Uint8Array(size);
    bytes[0] = first;
    return { kind: 'memory', name: 'a.jpg', size, type, lastModified: 1_000, parts: [bytes] };
}
/* A picture on disk that counts how often its bytes are read by the page. */
function picture(first: number, size = CHUNK) {
    const { parts } = memory(first, size);
    const read = vi.fn(async () => parts[0]!.slice().buffer);
    const file = Object.assign(fakeFile(size, 'a.jpg'), { type: 'image/jpeg', arrayBuffer: read });
    return { file, read };
}

describe('the photo value of a new file', () => {
    test('is for the object that is sent, with the hash of every chunk and the details of the same reading', async () => {
        const h = harness({ readPhoto });
        const { file, read } = picture(1, 2 * CHUNK + 5);
        h.manager.enqueue([{ file, parent: node('root', null) }]);
        await settle(2_000);
        const [value] = said(h);
        expect(value).toMatchObject({ key: 'new', details: { kind: 'picture', taken, place } });
        expect(value!.objectId).toBe(h.server.begins[0]!.objectId);
        expect(value!.hash!.split(',')).toHaveLength(3);
        // Read once: details from one reading and a hash of another could be of two different files.
        expect(read).toHaveBeenCalledTimes(1);
    });

    test('is sealed again, under a new content key, for a begin the server refused', async () => {
        const h = harness({ readPhoto });
        const begin = h.api.beginUpload;
        let refused = false;
        h.api.beginUpload = async (...input) => {
            if (refused) return begin(...input);
            refused = true;
            throw new DriveApiError('Keys are being rotated.', 'rotating', 409);
        };
        h.manager.enqueue([{ file: fakeFile(CHUNK), parent: node('root', null) }]);
        await settle(30_000);
        const seals = h.calls.filter((call) => call === 'driveUploadPhoto');
        expect(seals.length).toBeGreaterThan(1);
        expect(seals).toHaveLength(h.calls.filter((c) => c === 'driveUploadPrepare').length);
        // The file is not read again for it.
        expect(h.calls.filter((call) => call === 'driveUploadHash')).toHaveLength(1);
    });

    test.each<[string, string, number, Blob | null, (number | null)[]]>([
        ['a video says how long it is', 'video/webm', 1, new Blob(['a picture']), [12_345]],
        ['one no picture could be made of does too', 'video/webm', 1, null, [12_345]],
        // Its record is sealed again with the hash, once it is sent.
        ['and a large one, also at its end', 'video/webm', 9, null, [12_345, 12_345]],
        ['nothing but a video has a length', 'image/webp', 1, null, [null]],
    ])('%s', async (_what, type, chunks, picture, lengths) => {
        const thumbnail = async () => ({ picture, lengthMs: 12_345 });
        const h = harness({ readPhoto, thumbnail });
        const file = Object.assign(fakeFile(chunks * CHUNK, 'a'), { type });
        h.manager.enqueue([{ file, parent: node('root', null) }]);
        await settle(5_000);
        const [last] = h.server.records;
        const end = last && (JSON.parse(last.metadataEnvelope) as { metadata: NodeMetadata });
        const values = [...said(h), ...(end ? [JSON.parse(end.metadata.attributes!.photo!)] : [])];
        expect(values.map(({ details }: Said) => details.lengthMs)).toEqual(lengths);
        expect(h.server.completed).toHaveLength(1);
    });

    test.each([
        ['picture', 'image/jpeg', { taken, place }],
        ['video', 'video/webm', { lengthMs: 12_345 }],
    ])(
        'names no hash and no details once a %s changes on its way, and the upload still lands',
        async (kind, type, before) => {
            let changed = false;
            const h = harness({
                readPhoto,
                thumbnail: async () => ({ picture: null, lengthMs: 12_345 }),
                // Rewritten after it was hashed and before its third chunk is encrypted.
                digest: (_file, index) => (changed && index === 2 ? 'new bytes' : `old-${index}`),
                encryptHold: (index) => {
                    if (index === 2) changed = true;
                    return undefined;
                },
            });
            const file = Object.assign(picture(1, 3 * CHUNK).file, { type });
            const [id] = h.manager.enqueue([{ file, parent: node('root', null) }]);
            await settle(5_000);
            expect(h.item(id!).status).toBe('done');
            const [first, last] = said(h);
            expect(first).toMatchObject({ hash: 'old-0,old-1,old-2', details: before });
            expect(said(h)).toHaveLength(2);
            expect(last).toMatchObject({ hash: null, details: { ...unknown, kind } });
            // The first attempt's object is let go of: only the second is published.
            expect(last!.objectId).not.toBe(first!.objectId);
            expect(h.server.completed).toHaveLength(1);
        },
    );

    test('is checked against what was hashed after a reload too, chunk by chunk', async () => {
        const stash = fakeStash();
        stash.files.set('s', fakeFile(8 * CHUNK, 'movie.mp4'));
        const input = {
            file: fakeFile(8 * CHUNK, 'movie.mp4'),
            parent: node('root', null),
            origin: 'copy' as const,
            stash: 's',
        };
        const first = harness({ stash, digest: (_file, index) => `old-${index}` });
        const [id] = first.manager.enqueue([input]);
        await settle(150);
        await first.manager.pause(id!);
        await settle(100);
        const entry = first.journal.entries.get(id!)!;
        expect(entry.checks).toHaveLength(8);
        expect(entry.parts[8]).toBeUndefined();
        expect(entry.photo).toBe(first.createdMetadata[0]!.attributes!.photo);
        // Nothing of the details is on the device in the clear: only what the worker sealed.
        expect(JSON.stringify({ ...entry, photo: undefined })).not.toMatch(/taken|place/);
        // Its last chunk is another now; the parts that were sent are as they were.
        const second = harness({
            stash,
            journal: first.journal,
            digest: (_file, index) => (index === 7 ? 'new bytes' : `old-${index}`),
        });
        second.server.uploads = first.server.uploads;
        await second.manager.restore('ws');
        await settle(8_000);
        expect(second.item(id!).status).toBe('done');
        expect(said(second).at(-1)!.hash).toBeNull();
    });

    test('of a file over 64 MiB is made without reading it: its first byte goes out at once', async () => {
        const h = harness({ readPhoto });
        // One byte over, and a picture, which would be read whole.
        const { file, read } = picture(1);
        const large = Object.assign(file, { size: 8 * CHUNK + 1 });
        const [id] = h.manager.enqueue([{ file: large, parent: node('root', null) }]);
        await settle(5_000);
        expect(h.item(id!).status).toBe('done');
        expect(h.calls).not.toContain('driveUploadHash');
        expect(read).not.toHaveBeenCalled();
        expect(said(h)).toHaveLength(1);
        expect(said(h)[0]).toMatchObject({ hash: null, details: { ...unknown, kind: 'picture' } });
    });

    test('says only what kind of file it is where its bytes can’t be read ahead', async () => {
        const h = harness({ readPhoto });
        const { file } = picture(1);
        const broken = Object.assign(file, {
            arrayBuffer: () => Promise.reject(new Error('It changed on disk.')),
        });
        const [id] = h.manager.enqueue([{ file: broken, parent: node('root', null) }]);
        await settle(2_000);
        expect(h.item(id!).status).toBe('done');
        expect(said(h)[0]).toMatchObject({ hash: null, details: { ...unknown, kind: 'picture' } });
    });

    test('goes along to the copy a conflict makes, whose object it is for', async () => {
        const h = harness({ readPhoto, conflict: true });
        h.manager.enqueue([{ file: fakeFile(CHUNK), parent: node('root', null) }]);
        await settle(3_000);
        const [first, copy] = said(h);
        expect(said(h)).toHaveLength(2);
        expect(copy).toEqual(first);
    });
});

describe('a file made from another', () => {
    /* The source's sealed value, as its record carries it. */
    const attributes = { colour: 'red', photo: '1.the source’s own value' };

    test('never takes its source’s value: a cleaned copy has none of the time, the place or the pair', async () => {
        const cleaned = memory(0);
        const inputs = [
            { file: cleaned, parent: node('root', null), attributes },
            { file: memory(0), parent: node('root', null), attributes, produced: {} },
        ];
        for (const input of inputs) {
            const h = harness({ readPhoto });
            h.manager.enqueue([input]);
            expect(JSON.stringify([...h.journal.queued.values()])).not.toContain('source’s own');
            await settle(2_000);
            const [value] = said(h);
            expect(h.createdMetadata[0]!.attributes!.colour).toBe('red');
            expect(value!.details).toEqual({ ...unknown, kind: 'picture' });
        }
    });

    test('as a new version that becomes a file of its own says what the bytes sent say', async () => {
        const replaces = replaced();
        const h = harness({ readPhoto, conflict: true });
        h.manager.enqueue([{ file: memory(1), parent: node('root', null), replaces }]);
        await settle(3_000);
        const [copy] = said(h);
        expect(copy).toMatchObject({
            objectId: h.server.begins[0]!.objectId,
            details: { kind: 'picture', taken, place },
        });
        expect(copy!.hash).toMatch(/^d-mem-0/);
    });

    test('moved from another drive fills in what its bytes weren’t read for, never the place, the pair or the hash', async () => {
        const moved = async (file: MemoryFile) => {
            const h = harness({ readPhoto });
            const parent = node('root', null);
            h.manager.enqueue([{ file, parent, origin: 'copy', attributes, photo: source }]);
            await settle(2_000);
            return said(h)[0]!;
        };
        const plain = await moved(memory(0));
        expect(plain.details).toEqual({
            kind: 'picture',
            edited: true,
            taken,
            place: { state: 'unknown' },
            lengthMs: 4_000,
            pair: { state: 'unknown' },
        });
        expect(plain.hash).toMatch(/^d-mem-0/);
        // What the bytes themselves say wins over a value someone else could have sealed.
        const none = await moved(memory(2));
        expect(none.details.place).toEqual({ state: 'none' });
    });

    test.each([
        ['nothing from a video someone shared', SHARED_SPACE, SHARER, { state: 'unknown' }],
        ['nothing from what a family member added', FAMILY_SPACE, RELATIVE, { state: 'unknown' }],
        ['this account’s own word', FAMILY_SPACE, ME, { state: 'utc', at: 929_385_720_000 }],
    ])('says 1999 only on its own word: %s', async (_, workspaceId, by, expected) => {
        const key = crypto.getRandomValues(new Uint8Array(32));
        const accountOf = (userId: string) => ({
            userId,
            accountKey: crypto.getRandomValues(new Uint8Array(32)),
        });
        const me = accountOf(ME);
        const ctx = { workspaceId, objectId: OBJECT };
        const claimed = {
            ...source,
            fingerprint: null,
            taken: { state: 'utc' as const, at: 929_385_720_000 },
        };
        const photo = await sealPhoto(claimed, key, ctx, by === ME ? me : accountOf(by));
        // The worker's part, with the real opening: the keys are this account's, the value whoever's.
        const rpc = (async (operation: string, input: { files: { photo: string }[] }) => {
            expect(operation).toBe('driveOpenPhotos');
            return { photos: [await openPhoto(input.files[0]!.photo, key, ctx, me)] };
        }) as unknown as Rpc;
        const client = createDriveClient(rpc, {} as DriveApi, { signers: async () => ({}) });
        const old = {
            ...node('old'),
            workspaceId,
            kind: 'file' as const,
            metadata: {
                name: 'a.jpg',
                mime: null,
                size: 1,
                modified: null,
                attributes: { photo },
            },
            currentVersion: { id: 'v', objectId: OBJECT } as VersionView,
        };
        const h = harness({ readPhoto });
        const carried = (await client.photoOf(old)) ?? undefined;
        h.manager.enqueue([
            { file: memory(0), parent: node('root', null), origin: 'copy', photo: carried },
        ]);
        await settle(2_000);
        expect(said(h)[0]!.details.taken).toEqual(expected);
    });
});

/*
 * A file over 64 MiB is hashed as it is sent, and a new version's record is about the bytes before it:
 * both are sealed again once the last part is in, and go with the completion.
 */
describe('the record sent with a completion', () => {
    const LARGE = 9 * CHUNK;
    const large = (name = 'movie.mp4') => fakeFile(LARGE, name);
    const recordOf = (h: ReturnType<typeof harness>) => {
        expect(h.server.records).toHaveLength(1);
        const [record] = h.server.records;
        return record && { ...record, ...(JSON.parse(record.metadataEnvelope) as Sealed) };
    };
    type Version = Pick<NodeMetadata, 'size' | 'modified'>;
    type Sealed = { metadata: NodeMetadata; metadataVersion: number; nodeId: string };
    const saidBy = (sealed: Sealed | null | undefined): Said =>
        JSON.parse(sealed!.metadata.attributes!.photo!) as Said;
    /* The client's sealPhotoRecord, in the clear, and what it was asked for. */
    function sealer() {
        const asked: { id: string; photo: string; version: Version }[] = [];
        const sealPhotoRecord = async (of: DriveNode, photo: string, version: Version) => {
            asked.push({ id: of.id, photo, version });
            return {
                metadataVersion: of.metadataVersion,
                keyEpoch: of.keyEpoch,
                metadataEnvelope: photo,
                metadataSignature: 's',
            };
        };
        return { asked, sealPhotoRecord };
    }

    test('of a large new file names the hash of every chunk sent, as version 2 of the same record', async () => {
        const h = harness({ readPhoto });
        h.manager.enqueue([{ file: large(), parent: node('root', null), attributes: { a: 'b' } }]);
        await settle(5_000);
        const record = recordOf(h);
        // Sealed as version 2: a second version 1 would leave the server to choose between them.
        const { nodeId } = h.manager.getState().uploads[0]!;
        expect(record).toMatchObject({ metadataVersion: 2, keyEpoch: h.givenEpochs[0], nodeId });
        expect(h.server.records[0]!.metadataVersion).toBe(1);
        const [first] = h.createdMetadata;
        const { photo: _photo, ...attributes } = record!.metadata.attributes!;
        expect({ ...record!.metadata, attributes }).toEqual({ ...first, attributes: { a: 'b' } });
        const value = saidBy(record);
        expect(value.objectId).toBe(h.server.begins[0]!.objectId);
        expect(value.hash!.split(',')).toEqual(
            Array.from({ length: 9 }, (_, i) => `d-movie.mp4-${i}`),
        );
    });

    test('isn’t there where the first record says as much already', async () => {
        const feed = new UploadFeed(CHUNK);
        const fed: MemoryFile = { ...memory(1), parts: [], feed };
        void feed.push(memory(1).parts[0]!, () => {}).then(() => feed.end());
        const inputs = [
            // Read before it was sent: its hash is in its first record.
            { file: fakeFile(CHUNK), parent: node('root', null) },
            // Small and made as it is sent: a record here would tell the server that a tool made it.
            { file: fed, parent: node('root', null), origin: 'copy' as const },
            // A run's own: at another metadata version than 1, its clean-up would leave it there.
            { file: large(), parent: node('root', null), produced: {} },
        ];
        for (const input of inputs) {
            const h = harness({ readPhoto });
            h.manager.enqueue([input]);
            await settle(3_000);
            expect(recordOf(h)).toBeNull();
        }
    });

    test('isn’t there once a part sent again held other bytes: the hash is not known', async () => {
        let failed = false;
        const h = harness({
            readPhoto,
            digest: (_file, index) => (failed && index === 4 ? 'other bytes' : `d-${index}`),
            send: async (_object, index) => {
                if (index !== 4 || failed) return { ok: true, etag: `e-${index}`, bytes: CHUNK };
                failed = true;
                return { ok: false, status: 500, retryable: true, message: 'Try again.' };
            },
        });
        const [id] = h.manager.enqueue([{ file: large(), parent: node('root', null) }]);
        await settle(60_000);
        expect(h.item(id!).status).toBe('done');
        expect(h.server.begins).toHaveLength(2);
        expect(recordOf(h)).toBeNull();
        expect(said(h).at(-1)!.hash).toBeNull();
    });

    test('isn’t there after a reload: the parts sent before it aren’t read again', async () => {
        const stash = fakeStash();
        stash.files.set('s', large());
        const input = {
            file: large(),
            parent: node('root', null),
            origin: 'copy' as const,
            stash: 's',
        };
        const first = harness({ stash });
        const [id] = first.manager.enqueue([input]);
        await settle(150);
        await first.manager.pause(id!);
        await settle(100);
        expect(Object.keys(first.journal.entries.get(id!)!.parts).length).toBeGreaterThan(0);
        const second = harness({ stash, journal: first.journal });
        second.server.uploads = first.server.uploads;
        await second.manager.restore('ws');
        await settle(8_000);
        expect(second.item(id!).status).toBe('done');
        expect(recordOf(second)).toBeNull();
    });

    test('isn’t there after a lock in between, for the same reason', async () => {
        let locks = true;
        const h = harness({
            readPhoto,
            send: async (_object, index) => {
                if (index === 5 && locks) {
                    locks = false;
                    throw new Error('Your account was locked. Please try again.');
                }
                return { ok: true, etag: `e-${index}`, bytes: CHUNK + 16 };
            },
        });
        const [id] = h.manager.enqueue([{ file: large(), parent: node('root', null) }]);
        await settle(1_000);
        expect(h.item(id!).status).toBe('paused');
        await h.manager.resume(id!);
        await settle(5_000);
        expect(h.item(id!).status).toBe('done');
        expect(recordOf(h)).toBeNull();
    });

    test('of a new version replaces the value that no longer opens, whatever the file’s size', async () => {
        for (const file of [memory(1), large()]) {
            const { asked, sealPhotoRecord } = sealer();
            const h = harness({ readPhoto, sealPhotoRecord });
            const replaces = replaced();
            h.manager.enqueue([{ file, parent: node('root', null), replaces }]);
            await settle(5_000);
            expect(h.server.records[0]).toMatchObject({ metadataVersion: 6, keyEpoch: 1 });
            // With the size and the date of the file that was sent, not of the one it replaces.
            const modified = new Date(file.lastModified).toISOString();
            expect(asked).toEqual([
                {
                    id: 'doc',
                    photo: h.server.records[0]!.metadataEnvelope,
                    version: expect.objectContaining({ size: file.size, modified }) as Version,
                },
            ]);
            const value = JSON.parse(asked[0]!.photo) as Said;
            expect(value.objectId).toBe(h.server.begins[0]!.objectId);
            expect(value.hash).not.toBeNull();
        }
    });

    test('goes with a picture’s or a video’s later save in a session as with its first', async () => {
        const { asked, sealPhotoRecord } = sealer();
        const h = harness({ readPhoto, sealPhotoRecord });
        // Cropped first, the place still in it; then its details removed, before the editor closes.
        for (const [first, amends] of [
            [1, null],
            [2, 'v1'],
        ] as const) {
            const produced = { startedFrom: 'v1', editSession: { id: 's', amends } };
            const file = memory(first);
            h.manager.enqueue([
                { file, parent: node('root', null), replaces: replaced(), produced },
            ]);
            await settle(3_000);
        }
        const places = asked.map(({ photo }) => (JSON.parse(photo) as Said).details.place.state);
        expect(places.at(-1)).toBe('none');
        expect(h.server.records).toHaveLength(2);
        expect(h.server.records[1]!.metadataEnvelope).toBe(asked.at(-1)!.photo);
        const produced = { startedFrom: 'v1', editSession: { id: 's', amends: 'v1' } };
        const file = memory(1, CHUNK, 'video/mp4');
        h.manager.enqueue([{ file, parent: node('root', null), replaces: replaced(), produced }]);
        await settle(3_000);
        expect(h.server.records[2]).not.toBeNull();
    });

    test('isn’t there for a document’s later save, which comes every few seconds', async () => {
        const { asked, sealPhotoRecord } = sealer();
        const h = harness({ readPhoto, sealPhotoRecord });
        const produced = { startedFrom: 'v1', editSession: { id: 's', amends: 'v1' } };
        const file = memory(1, CHUNK, 'text/plain');
        h.manager.enqueue([{ file, parent: node('root', null), replaces: replaced(), produced }]);
        await settle(3_000);
        expect(recordOf(h)).toBeNull();
        expect(asked).toEqual([]);
        expect(h.calls).not.toContain('driveUploadPhoto');
    });

    test('an upload that ended for its own reasons is not asked for again without it', async () => {
        const h = harness({ readPhoto });
        const asked = vi
            .spyOn(h.api, 'completeUpload')
            .mockRejectedValue(new DriveApiError('This didn’t upload whole.', 'invalid', 409));
        h.manager.enqueue([{ file: large(), parent: node('root', null) }]);
        await settle(5_000);
        expect(h.manager.getState().uploads[0]!.error).toBe('This didn’t upload whole.');
        expect(asked).toHaveBeenCalledTimes(1);
        expect(asked.mock.calls[0]![3]).toBeDefined();
    });

    test('is never why a file doesn’t land: refused, or not to be sealed, it goes without', async () => {
        const refused = harness({ readPhoto, refuseRecord: 'bad-signature' });
        refused.manager.enqueue([{ file: large(), parent: node('root', null) }]);
        const sealPhotoRecord = () => Promise.reject(new Error('This item changed.'));
        const unsealed = harness({ readPhoto, sealPhotoRecord });
        const replaces = replaced();
        unsealed.manager.enqueue([{ file: memory(1), parent: node('root', null), replaces }]);
        for (const h of [refused, unsealed]) {
            await settle(5_000);
            expect(h.manager.getState().uploads[0]!.status).toBe('done');
            expect(recordOf(h)).toBeNull();
        }
    });

    /* What the device keeps for later, and a save by the image editor of a photo whose record names a place. */
    function owing() {
        const kept: OwedPhoto[] = [];
        const gone = (versionId: string) => {
            const own = kept.findIndex((each) => each.versionId === versionId);
            if (own >= 0) kept.splice(own, 1);
        };
        const owedPhotos: OwedPhotos = {
            add(owed) {
                const own = kept.findIndex((each) => each.versionId === owed.versionId);
                kept.splice(own < 0 ? kept.length : own, 1, owed);
            },
            lasts(versionId, landsBy) {
                for (const each of kept) if (each.versionId === versionId) each.landsBy = landsBy;
            },
            drop: gone,
            paid: ({ versionId }) => gone(versionId),
            has: (nodeId) => kept.some((owed) => owed.nodeId === nodeId),
        };
        const takesOut = async (_node: DriveNode, said: { place: { state: string } }) =>
            said.place.state !== 'at';
        const save = (h: ReturnType<typeof harness>, first: number, type = 'image/jpeg') => {
            const [id] = h.manager.enqueue([
                {
                    file: memory(first, CHUNK, type),
                    parent: node('root', null),
                    replaces: replaced(),
                    produced: { startedFrom: 'v1' },
                },
            ]);
            return id!;
        };
        return { kept, owedPhotos, takesOut, save };
    }
    const unsure = async () => {
        throw new Error('HushOS couldn’t load the people you trust. Try again.');
    };

    test('a save that takes the place out is refused before anything is sent when its record can’t be sealed', async () => {
        const { kept, owedPhotos, takesOut, save } = owing();
        const h = harness({ readPhoto, sealPhotoRecord: unsure, takesOut, owedPhotos });
        const id = save(h, 2);
        await settle(5_000);
        expect(h.item(id)).toMatchObject({
            status: 'failed',
            error: 'HushOS couldn’t check who wrote this. Try again later.',
        });
        expect(h.server.begins).toEqual([]);
        expect(kept).toEqual([]);
    });

    test('and isn’t published when that is found out only once its bytes are in', async () => {
        const { kept, owedPhotos, takesOut, save } = owing();
        let asked = 0;
        const { sealPhotoRecord: sealed } = sealer();
        const sealPhotoRecord = (of: DriveNode, photo: string, version: Version) =>
            asked++ ? unsure() : sealed(of, photo, version);
        const h = harness({ readPhoto, sealPhotoRecord, takesOut, owedPhotos });
        const id = save(h, 2);
        await settle(5_000);
        expect(h.item(id).status).toBe('failed');
        expect(h.server.begins).toHaveLength(1);
        expect(h.server.completed).toEqual([]);
        expect(kept).toEqual([]);
    });

    test('nor where the device can’t keep the note', async () => {
        const { takesOut, save } = owing();
        const { sealPhotoRecord } = sealer();
        const full = () => {
            throw new Error('Storage is full.');
        };
        const none = () => {};
        const owedPhotos = { add: full, lasts: none, drop: none, paid: none, has: () => false };
        const h = harness({ readPhoto, sealPhotoRecord, takesOut, owedPhotos });
        const id = save(h, 2);
        await settle(5_000);
        expect(h.item(id).status).toBe('failed');
        expect(h.server.completed).toEqual([]);
    });

    test('nor under a new key it met on the way, where it would go without its record', async () => {
        for (const [first, attached] of [
            [2, 0],
            [1, 1],
        ] as const) {
            const { kept, owedPhotos, takesOut, save } = owing();
            const { sealPhotoRecord } = sealer();
            // Its version the same, its key a new one.
            const now = { ...replaced(), keyEpoch: 9, currentVersion: { id: 'v1' } } as DriveNode;
            const h = harness({
                readPhoto,
                sealPhotoRecord,
                takesOut,
                owedPhotos,
                openNodes: async () => ({ parent: node('root', null), replaces: now }),
            });
            vi.spyOn(h.api, 'completeUpload').mockImplementation(async (_ws, uploadId) => {
                h.server.uploads.get(uploadId)!.status = 'conflicted';
                const data = { conflicted: true, currentVersionId: 'v1' };
                throw new DriveApiError('This file changed.', 'conflict', 409, data);
            });
            const id = save(h, first);
            await settle(8_000);
            expect(h.server.attached).toHaveLength(attached);
            expect(h.item(id).status).toBe(attached ? 'done' : 'failed');
            // Nothing landed, so nothing is owed; what did land is.
            expect(kept).toHaveLength(attached);
        }
    });

    test('in the signed format it is noted, or refused, before its last piece goes', async () => {
        const { kept, owedPhotos, takesOut, save } = owing();
        const noted: number[] = [];
        const send = async (_: string, index: number) => {
            noted.push(kept.length);
            return { ok: true as const, etag: `etag-${index}`, bytes: CHUNK + 16 };
        };
        const { sealPhotoRecord } = sealer();
        const of = { signsParts: true, send, readPhoto, takesOut, owedPhotos };
        const lands = harness({ ...of, sealPhotoRecord });
        const id = save(lands, 2);
        await settle(5_000);
        expect(lands.item(id).status).toBe('done');
        expect(noted.at(-1)).toBe(1);

        noted.length = kept.length = 0;
        let asked = 0;
        const refused = harness({
            ...of,
            sealPhotoRecord: (...its: Parameters<typeof sealPhotoRecord>) =>
                asked++ ? unsure() : sealPhotoRecord(...its),
        });
        const other = save(refused, 2);
        await settle(5_000);
        expect(refused.item(other).status).toBe('failed');
        expect(noted.length).toBeLessThan(2);
        expect(kept).toEqual([]);
    });

    test('and by the try that sends that piece, where the one before was cut off', async () => {
        const { kept, owedPhotos, takesOut } = owing();
        const { sealPhotoRecord: seals } = sealer();
        const stash = fakeStash();
        stash.bytes.set('a', memory(1, 2 * CHUNK).parts[0]!);
        let cutOff!: () => void;
        const held = new Promise<void>((done) => (cutOff = done));
        let sealed = 0;
        let gone = false;
        const atLast: number[] = [];
        const h = harness({
            signsParts: true,
            readPhoto,
            takesOut,
            owedPhotos,
            openNodes: async () => ({ parent: node('root', null), replaces: replaced() }),
            stash,
            // The first is still at its record when the first piece has to go again, whose bytes are gone by then.
            sealPhotoRecord: async (...its) => {
                if (!sealed++) await held;
                return seals(...its);
            },
            encryptHold: async (index) => {
                if (index !== 0 || !sealed || gone) return;
                gone = true;
                throw new Error('This file is no longer on this device.');
            },
            send: async (_, index) => {
                if (index === 0 && !gone)
                    return { ok: false, status: 503, retryable: true, message: 'Busy.' };
                if (index === 1) atLast.push(kept.length);
                return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
            },
        });
        const [id] = h.manager.enqueue([
            {
                file: memory(1, 2 * CHUNK),
                parent: node('root', null),
                replaces: replaced(),
                origin: 'copy',
                stash: 'a',
            },
        ]);
        await settle(20_000);
        expect(gone).toBe(true);
        cutOff();
        await settle(20_000);
        expect(h.item(id!)).toMatchObject({ status: 'done', error: null });
        expect(atLast).toEqual([1]);
    });

    test('the note says until when it may land, also once an address was renewed', async () => {
        const { kept, owedPhotos, takesOut } = owing();
        const { sealPhotoRecord } = sealer();
        let hours = 24;
        const ends: (string | null | undefined)[] = [];
        const began = Date.now();
        const endsAt = () => new Date(began + hours * 3600_000).toISOString();
        const h = harness({
            signsParts: true,
            readPhoto,
            takesOut,
            owedPhotos,
            sealPhotoRecord,
            // No retry before it is paused.
            random: () => 1,
            endsAt,
            completeAsked: () => void ends.push(kept[0]?.landsBy),
            send: async (_, index) => {
                if (index === 1 && hours === 24) {
                    ends.push(kept[0]?.landsBy);
                    return { ok: false, status: 503, retryable: true, message: 'Busy.' };
                }
                return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
            },
        });
        const parent = node('root', null);
        const [id] = h.manager.enqueue([
            { file: memory(1, 2 * CHUNK), parent, replaces: replaced() },
        ]);
        await settle(100);
        void h.manager.pause(id!);
        await settle(2 * 3600_000);
        hours = 26;
        void h.manager.resume(id!);
        await settle(20_000);
        expect(h.item(id!).status).toBe('done');
        expect(ends).toEqual(
            [24, 26].map((after) => new Date(began + after * 3600_000).toISOString()),
        );
    });

    test('the note of an upload goes with it, where it begins anew or is cancelled', async () => {
        const { kept, owedPhotos, takesOut } = owing();
        const { sealPhotoRecord } = sealer();
        const notes: string[][] = [];
        const h = harness({
            signsParts: true,
            readPhoto,
            takesOut,
            owedPhotos,
            sealPhotoRecord,
            completeAsked: async () => {
                notes.push(kept.map(({ versionId }) => versionId));
                if (notes.length > 1) return new Promise(() => {});
                throw new DriveApiError('No.', 'start-over', 409);
            },
        });
        const parent = node('root', null);
        const [id] = h.manager.enqueue([{ file: memory(1), parent, replaces: replaced() }]);
        await settle(5_000);
        expect(notes).toEqual(h.server.begins.map(({ versionId }) => [versionId]));
        expect(notes).toHaveLength(2);
        await h.manager.cancel(id!);
        expect(kept).toEqual([]);
    });

    test('any other save lands without it, and is owed the value sealed for its own version', async () => {
        const { kept, owedPhotos, takesOut, save } = owing();
        const h = harness({ readPhoto, sealPhotoRecord: unsure, takesOut, owedPhotos });
        const id = save(h, 1);
        await settle(5_000);
        expect(h.item(id).status).toBe('done');
        expect(recordOf(h)).toBeNull();
        const { versionId, objectId } = h.server.begins[0]!;
        expect(kept).toMatchObject([{ nodeId: 'doc', versionId }]);
        const value = JSON.parse(kept[0]!.photo) as Said;
        expect(value).toMatchObject({ objectId, details: { place } });
        expect(value.hash).not.toBeNull();
    });

    test('a file put in another’s place is owed it too, never refused: nothing was taken out of a photo', async () => {
        const { kept, owedPhotos, takesOut } = owing();
        const h = harness({ readPhoto, sealPhotoRecord: unsure, takesOut, owedPhotos });
        const parent = node('root', null);
        const [id] = h.manager.enqueue([{ file: memory(2), parent, replaces: replaced() }]);
        await settle(5_000);
        expect(h.item(id!)).toMatchObject({ status: 'done', error: null });
        expect(kept).toHaveLength(1);
    });

    test('what was taken out is noted before it lands, until the server’s answer has the record', async () => {
        const { kept, owedPhotos, takesOut, save } = owing();
        const { sealPhotoRecord } = sealer();
        for (const [seal, leavesRecord, left] of [
            [sealPhotoRecord, false, 0],
            // A name somebody else sealed: the server leaves the record, or none is made for it.
            [sealPhotoRecord, true, 1],
            [async () => undefined, false, 1],
        ] as const) {
            kept.length = 0;
            const h = harness({
                readPhoto,
                sealPhotoRecord: seal,
                takesOut,
                owedPhotos,
                leavesRecord,
            });
            const complete = h.api.completeUpload;
            let before = 0;
            vi.spyOn(h.api, 'completeUpload').mockImplementation((...args) => {
                before = kept.length;
                return complete(...args);
            });
            const id = save(h, 2);
            await settle(5_000);
            expect(h.item(id).status).toBe('done');
            expect(before).toBe(1);
            expect(kept).toHaveLength(left);
        }
    });

    test('a document still owed its record takes it along with the session’s next save', async () => {
        const { kept, owedPhotos } = owing();
        const { sealPhotoRecord } = sealer();
        kept.push({
            workspaceId: 'ws',
            nodeId: 'doc',
            parentId: 'root',
            versionId: 'v1',
            photo: 'x',
        });
        const h = harness({ readPhoto, sealPhotoRecord, owedPhotos });
        const produced = { startedFrom: 'v1', editSession: { id: 's', amends: 'v1' } };
        const file = memory(1, CHUNK, 'text/plain');
        h.manager.enqueue([{ file, parent: node('root', null), replaces: replaced(), produced }]);
        await settle(5_000);
        expect(recordOf(h)).not.toBeNull();
    });

    test('is made of the bytes that were sent for the copy a conflict makes, too', async () => {
        const h = harness({ readPhoto, conflict: true });
        h.manager.enqueue([{ file: large(), parent: node('root', null) }]);
        await settle(8_000);
        const [first, copy] = said(h);
        expect(first!.hash).toBeNull();
        expect(copy!.hash!.split(',')).toHaveLength(9);
    });
});
