import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { findsLocation } from '@/lib/images/location';
import { locationWork, namesNoPlace } from './location';

/*
 * "Leave out location" before a file is sent: with it on, nothing that has a location, or may have one
 * nobody read, may go as it is. On photos of the table the location reader is held to.
 */

type Walk = { name: string; file: string };
const FIXTURES = join(__dirname, '../../../../../../e2e/fixtures/images');
const bytes = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
/* Photos put together by hand for Info's reader, each named for what is in it. */
const { walks } = JSON.parse(readFileSync(join(FIXTURES, 'info/info.json'), 'utf8')) as {
    walks: Walk[];
};
const walk = (name: string) =>
    new Uint8Array(Buffer.from(walks.find((each) => each.name === name)!.file, 'hex'));
const work = (name: string, type: string, from: string | Uint8Array, size?: number) => {
    const content = typeof from === 'string' ? bytes(from) : from;
    return locationWork({ name, type, size: size ?? content.length }, async () => content);
};

test('a photo with a place has it left out, one with none stays as it is', async () => {
    expect(await work('a.jpg', 'image/jpeg', 'gps.jpg')).toBe('leave-out');
    expect(await work('a.webp', 'image/webp', 'edit/location/xmp-gps.webp')).toBe('leave-out');
    expect(await work('a.jpg', 'image/jpeg', 'edit/location/xmp-plain.jpg')).toBe('as-it-is');
    // Named and typed by nothing but its ending, as Windows does with an iPhone's photos.
    expect(await work('IMG_1.JPE', '', 'gps.jpg')).toBe('leave-out');
});

/* None of these is in a place `findsLocation` looks, which says there is none. */
test.each([
    'a second EXIF block with a place',
    'a place in Google\u0027s depth photos',
    'XMP in two segments, a place across them',
])('%s: never sent as it is', async (name) => {
    expect(findsLocation(walk(name))).toBe(false);
    expect(await work('a.jpg', 'image/jpeg', walk(name))).toBe('leave-out');
});

/* EXIF put together by hand, and a photo with it at its start. */
const u16 = (value: number) => Buffer.from([value >> 8, value & 0xff]);
const tiff = (hex: string, ...rest: Uint8Array[]) =>
    Buffer.concat([Buffer.from(`49492a0008000000${hex}`.replaceAll(' ', ''), 'hex'), ...rest]);
const segment = (marker: number, name: string, body: Uint8Array) =>
    Buffer.concat([
        Buffer.from([0xff, marker]),
        u16(2 + name.length + body.length),
        Buffer.from(name),
        body,
    ]);
const exif = (block: Uint8Array) => segment(0xe1, 'Exif\0\0', block);
const photo = (...segments: Uint8Array[]) => {
    const plain = bytes('edit/location/xmp-plain.jpg');
    return new Uint8Array(Buffer.concat([plain.subarray(0, 2), ...segments, plain.subarray(2)]));
};
const UPRIGHT = '0100 1201 0300 01000000 01000000';
const upright = tiff(`${UPRIGHT} 00000000`);
// Its one entry, a pointer to the GPS directory after it; there the altitude's side of the sea.
const high = tiff(
    '0100 2588 0400 01000000 1a000000 00000000 0100 0500 0100 01000000 00000000 00000000',
);
/* An upright photo's block with a thumbnail after it. */
const withThumbnail = (jpeg: Uint8Array) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(jpeg.length);
    const at = '0102 0400 01000000 38000000';
    const second = `0200 ${at} 0202 0400 01000000 ${size.toString('hex')} 00000000`;
    return tiff(`${UPRIGHT} 1a000000 ${second}`, jpeg);
};
/* The thumbnail Photoshop keeps: its kind (a JPEG), 16 bytes of its size, its length, and 4 more. */
const photoshop = (jpeg: Uint8Array) => {
    const head = Buffer.alloc(12 + 28);
    head.write('8BIM\x04\x0c\0\0', 'latin1');
    head.writeUInt32BE(28 + jpeg.length, 8);
    head.writeUInt32BE(1, 12);
    head.writeUInt32BE(jpeg.length, 12 + 20);
    const padding = Buffer.alloc(jpeg.length & 1);
    return segment(0xed, 'Photoshop 3.0\0', Buffer.concat([head, jpeg, padding]));
};

/* A GPS directory with how high it was, and no point: a place all the same, whichever EXIF it is in. */
test.each([
    ['its own EXIF', (block: Uint8Array) => photo(exif(block))],
    ['a second EXIF block', (block: Uint8Array) => photo(exif(upright), exif(block))],
    ['its thumbnail', (block: Uint8Array) => photo(exif(withThumbnail(photo(exif(block)))))],
    ['Photoshop’s thumbnail', (block: Uint8Array) => photo(photoshop(photo(exif(block))))],
])('a photo that says only how high it was taken, in %s, goes without', async (_, made) => {
    expect(await work('a.jpg', 'image/jpeg', made(upright))).toBe('as-it-is');
    expect(await work('a.jpg', 'image/jpeg', made(high))).toBe('leave-out');
});

/* What this page itself writes is read again with the same reader. */
test('nor one of which not all could be read', async () => {
    const plain = bytes('edit/location/xmp-plain.jpg');
    expect(await namesNoPlace(plain)).toBe(true);
    expect(await namesNoPlace(plain.subarray(0, plain.length - 2))).toBe(false);
    const more = new Uint8Array(plain.length + 9);
    more.set(plain);
    more.set(new TextEncoder().encode('Trailhead'), plain.length);
    expect(await namesNoPlace(more)).toBe(false);
});

/* A photo of more pixels than Info reads of one that is far away. */
test('a large photo is read to its end', async () => {
    const plain = bytes('edit/location/xmp-plain.jpg');
    const large = new Uint8Array(33 * 1024 * 1024);
    large.set(plain.subarray(0, plain.length - 2));
    large.set([0xff, 0xd9], large.length - 2);
    expect(await namesNoPlace(large)).toBe(true);
});

test('a GIF goes as it is only while it is nothing but its pictures', async () => {
    const moving = bytes('edit/animated/two.gif');
    expect(await work('a.gif', 'image/gif', moving)).toBe('as-it-is');
    const comment = Buffer.concat([
        moving.subarray(0, -1),
        Buffer.from([0x21, 0xfe, 5, ...Buffer.from('Delft'), 0, 0x3b]),
    ]);
    expect(await work('a.gif', 'image/gif', new Uint8Array(comment))).toBe('ask');
    expect(await work('a.gif', 'image/gif', moving.subarray(0, -1))).toBe('ask');
    expect(await work('a.gif', 'image/gif', new Uint8Array([...moving, 1]))).toBe('ask');
});

test('a photo with a place under another kind’s name has it left out all the same', async () => {
    const xmp = 'edit/location/xmp-gps.jpg';
    expect(await work('a.gif', 'image/gif', xmp)).toBe('leave-out');
    expect(await work('photo', 'image/avif', xmp)).toBe('leave-out');
});

test('what can’t be read for one is never taken to have none, nor read whole', async () => {
    const read = vi.fn(async () => new Uint8Array());
    for (const [name, type, size] of [
        ['a.mp4', 'video/mp4', 10],
        ['a.mov', '', 10],
        // A film under a photo's name: a photo's places aren't where a film has its own.
        ['a.jpg', 'video/mp4', 10],
        ['a.dng', '', 10],
        ['a.tif', 'image/tiff', 10],
        ['a.svg', 'image/svg+xml', 10],
        ['a.jpg', 'image/jpeg', 65 * 1024 * 1024],
    ] as const)
        expect(await locationWork({ name, type, size }, read), name).toBe('ask');
    expect(read).not.toHaveBeenCalled();
});

test('a file that is no photo goes as it is', async () => {
    const read = vi.fn(async () => bytes('gps.jpg'));
    for (const [name, type] of [
        ['a.pdf', 'application/pdf'],
        ['notes', ''],
        ['a.ts', 'video/mp2t'],
    ] as const)
        expect(await locationWork({ name, type, size: 10 }, read), name).toBe('as-it-is');
    expect(read).not.toHaveBeenCalled();
});
