// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { UNKNOWN_PHOTO } from '@hushos/crypto/photo-details';
import { PHOTO_READ_MAX } from '@hushos/drive/transfers';
import { describe, expect, it } from 'vitest';
import Vips from 'wasm-vips';
import { openBytes, startVips } from './engine';
import { leftOutOfPhotos, leftOutWords, readPhoto } from './photo-value';

/*
 * What a new file's record says of its photo, from real photos: a wrong moment sorts it on another day,
 * and a place left unsaid ("none" where it can't be told) is one a person shares without knowing.
 */

const IMAGES = join(__dirname, '../../../../../e2e/fixtures/images');
const bytes = (name: string) => new Uint8Array(readFileSync(join(IMAGES, name)));
const of = (name: string, type = '') => readPhoto({ name, type }, [bytes(name)]);
const { fingerprint: _, ...nothing } = UNKNOWN_PHOTO;
/* 16:20:05 by the camera's clock, an hour ahead of UTC. */
const taken = { state: 'local', at: Date.UTC(2026, 10, 30, 16, 20, 5), offsetMinutes: 60 };

/* A small JPEG with `tiff` (hex) as its EXIF. */
function jpegWith(tiff: string) {
    const exif = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from(tiff, 'hex')]);
    const length = exif.length + 2;
    const head = [0xff, 0xd8, 0xff, 0xe1, length >> 8, length & 0xff];
    return Uint8Array.from([...head, ...exif, 0xff, 0xd9]);
}

describe('what a picture’s record says of it', () => {
    it('keeps the camera’s own clock and offset, and the place in millionths of a degree', async () => {
        const said = await of('edit/details/camera.jpg', 'image/jpeg');
        expect(said).toEqual({ ...nothing, kind: 'picture', taken, place: expect.anything() });
        expect((await of('edit/photo.heic', 'image/heic')).place).toEqual({
            state: 'at',
            latitudeE6: 51_507_361,
            longitudeE6: -127_500,
        });
    });

    it('says there is no place only where all of it was read, never where one may be', async () => {
        expect((await of('edit/location/plain.webp')).place).toEqual({ state: 'none' });
        expect((await of('edit/location/xmp-gps.jpg')).place).toEqual({ state: 'unknown' });
        // Coordinates in another map's datum are somewhere else on this one's.
        const table = JSON.parse(new TextDecoder().decode(bytes('info/info.json'))) as {
            blocks: { tiff: string; info: { offMap?: boolean; place?: unknown } }[];
        };
        const { tiff } = table.blocks.find(({ info }) => info.offMap && info.place)!;
        const elsewhere = await readPhoto({ name: 'a.jpg', type: 'image/jpeg' }, [jpegWith(tiff)]);
        expect(elsewhere.place).toEqual({ state: 'unknown' });
        // A page of text named like a photo: nothing is said for it.
        const text = new TextEncoder().encode('not a photo');
        const said = await readPhoto({ name: 'a.jpg', type: 'image/jpeg' }, [text]);
        expect(said).toEqual({ ...nothing, kind: 'picture' });
    });

    it('reads the same from bytes in pieces as from one', async () => {
        const whole = bytes('edit/details/camera.jpg');
        const parts = [whole.slice(0, 7), whole.slice(7, 1000), whole.slice(1000)];
        const file = { name: 'camera.jpg', type: 'image/jpeg' };
        expect(await readPhoto(file, parts)).toEqual(await readPhoto(file, [whole]));
    });

    it('says nothing of the original’s time or place once they were removed, by the real engine', async () => {
        const wasm = createRequire(import.meta.url).resolve('wasm-vips/vips.wasm');
        const vips = await startVips(Vips, new WebAssembly.Module(readFileSync(wasm)));
        const original = await of('edit/details/camera.jpg', 'image/jpeg');
        expect(original).toMatchObject({ taken, place: { state: 'at' } });
        const image = openBytes(vips, bytes('edit/details/camera.jpg'), 100_000_000);
        try {
            const cleaned = image.encode({ format: 'jpeg', metadata: 'profile-only' });
            const said = await readPhoto({ name: 'camera.jpg', type: 'image/jpeg' }, [cleaned]);
            expect(said).toEqual({ ...nothing, kind: 'picture', place: { state: 'none' } });
        } finally {
            image.close();
        }
    });
});

/* Written by hand; the phones' twin (crates/hushos-core/src/tools/photo_said.rs) is held to it too. */
type Row = { taken: unknown; place: unknown };
const table = JSON.parse(readFileSync(join(IMAGES, 'said.json'), 'utf8')) as {
    kinds: [name: string, type: string, kind: string][];
    files: (Row & { file: string })[];
    blocks: (Row & { name: string })[];
};

describe('what both clients’ readers are held to', () => {
    it.each(table.kinds)('%s (%s) is %s', async (name, type, kind) => {
        expect((await readPhoto({ name, type }, null)).kind).toBe(kind);
    });

    it.each(table.files)('$file', async ({ file, taken, place }) => {
        expect(await of(file)).toEqual({ ...nothing, kind: 'picture', taken, place });
    });

    it.each(table.blocks)('$name', async ({ name, taken, place }) => {
        const { blocks } = JSON.parse(new TextDecoder().decode(bytes('info/info.json'))) as {
            blocks: { name: string; tiff: string }[];
        };
        const said = await readPhoto({ name: 'a.jpg', type: '' }, [
            jpegWith(blocks.find((block) => block.name === name)!.tiff),
        ]);
        expect(said).toEqual({ ...nothing, kind: 'picture', taken, place });
    });
});

/* Fails if someone who uploads on Photos is told a photo isn't there though it is, or isn't told of one that isn't. */
it('counts the pictures the Photos page leaves out', async () => {
    const dated = bytes('edit/details/camera.jpg');
    const text = new TextEncoder().encode('no picture');
    const files = [
        new File([dated], 'camera.jpg', { type: 'image/jpeg' }),
        // A camera's format stands without a date; a drawing with one does too, whatever it is called.
        new File([text], 'scan.jpg', { type: 'image/jpeg' }),
        new File([dated], 'dated.png', { type: 'image/png' }),
        new File([text], 'drawing.png', { type: 'image/png' }),
        new File([bytes('edit/location/plain.webp')], 'plain.webp'),
        new File([text], 'film.mov', { type: 'video/quicktime' }),
        new File([text], 'notes.txt', { type: 'text/plain' }),
    ];
    const under = (file: File, name = file.name) => ({ file, name });
    expect(await leftOutOfPhotos(files.map((file) => under(file)))).toBe(2);
    // By the name it goes up under, and not by one it was given up for.
    expect(await leftOutOfPhotos([under(files[3]!, 'drawing.jpg')])).toBe(0);
    expect(await leftOutOfPhotos([under(new File([text], 'scan.jpg'), 'scan.png')])).toBe(1);
    // Too large to be read on its way up, so its record has no date whatever it holds.
    const large = Object.defineProperty(files[2]!, 'size', { value: PHOTO_READ_MAX + 1 });
    expect(await leftOutOfPhotos([under(large)])).toBe(1);
    // Gone from the disk since it was picked: its upload says so, and this neither fails nor counts it.
    const lost = Object.assign(new File([text], 'lost.png'), {
        slice: () => {
            throw new Error('gone');
        },
    });
    expect(leftOutWords(await leftOutOfPhotos([under(lost)]))).toBeNull();
});
