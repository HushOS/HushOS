import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { crc32 } from '@/lib/archives/zip-format';
import { blankLocation } from './blank-location';
import { hasLocation, readPhotoInfo } from './photo-info';

/*
 * What leaves somebody's device with "Leave out location": the photo without its place, everything else
 * where it was. Real files' structure from the shared tables (e2e/fixtures/images), and small blocks put
 * together here for what no camera at hand writes.
 */

const IMAGES = join(__dirname, '../../../../../e2e/fixtures/images');
const file = (name: string) => new Uint8Array(readFileSync(join(IMAGES, name)));
const table = JSON.parse(readFileSync(join(IMAGES, 'info/info.json'), 'utf8')) as {
    walks: { name: string; file: string; info: { place?: unknown } }[];
};
const walks = new Map(
    table.walks.map((row) => [row.name, Uint8Array.from(Buffer.from(row.file, 'hex'))]),
);

const latin = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0));
const textOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const joined = (...parts: (Uint8Array | string)[]) =>
    new Uint8Array(
        Buffer.concat(parts.map((part) => (typeof part === 'string' ? latin(part) : part))),
    );
const segment = (marker: number, body: Uint8Array | string) =>
    joined(Uint8Array.of(0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255), body);
const jpeg = (...parts: (Uint8Array | string)[]) =>
    joined('\xff\xd8', ...parts, segment(0xda, '\x01\x01\0\0\x3f\0'), 'pixels', '\xff\xd9');
const xmp = (inside: string) =>
    segment(
        0xe1,
        `http://ns.adobe.com/xap/1.0/\0<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${inside}</rdf:RDF>`,
    );

/* Where two files of a length differ, first and last. */
function changed(a: Uint8Array, b: Uint8Array | null) {
    expect(b).not.toBeNull();
    expect(b).toHaveLength(a.length);
    const at = [...a.keys()].filter((index) => a[index] !== b![index]);
    return { from: at[0]!, to: at.at(-1)! + 1 };
}

async function said(bytes: Uint8Array) {
    const {
        place: _place,
        destination: _to,
        offMap: _map,
        ...info
    } = await readPhotoInfo({
        size: bytes.length,
        read: async (offset, length) => bytes.slice(offset, offset + length),
    });
    return info;
}

/*
 * A TIFF block: IFD0 with a make and a date, the Exif directory with a maker's note, the GPS one, and a
 * thumbnail. `north` moves where the latitude is said to be.
 */
type Parts = {
    little?: boolean;
    note?: string;
    thumbnail?: Uint8Array;
    north?: number;
    type?: number;
    at?: number[];
};
const HERE = [51, 1, 30, 1, 2650, 100, 0, 1, 7, 1, 3900, 100];
function tiff({
    little = false,
    note = 'Apple iOS\0',
    thumbnail,
    north,
    type = 5,
    at = HERE,
}: Parts = {}) {
    const out = new Uint8Array(400 + note.length + (thumbnail?.length ?? 0));
    const view = new DataView(out.buffer);
    out.set(latin(little ? 'II*\0' : 'MM\0*'));
    view.setUint32(4, 8, little);
    const directory = (
        at: number,
        entries: (readonly [number, number, number, number | string])[],
    ) => {
        view.setUint16(at, entries.length, little);
        for (const [index, [tag, kind, count, value]] of entries.entries()) {
            const entry = at + 2 + index * 12;
            view.setUint16(entry, tag, little);
            view.setUint16(entry + 2, kind, little);
            view.setUint32(entry + 4, count, little);
            if (typeof value === 'string') out.set(latin(value), entry + 8);
            else view.setUint32(entry + 8, value, little);
        }
        return at + 2 + entries.length * 12;
    };
    const noteAt = 400;
    const next = directory(8, [
        [0x010f, 2, 6, 300],
        [0x0132, 2, 20, 310],
        [0x8769, 4, 1, 64],
        [0x8825, 4, 1, 120],
    ]);
    out.set(latin('Apple\0'), 300);
    out.set(latin('2026:12:23 10:00:00\0'), 310);
    directory(64, [
        [0x9003, 2, 20, 310],
        [0x927c, 7, note.length, noteAt],
    ]);
    directory(120, [
        [1, 2, 2, 'N\0'],
        [2, type, 3, north ?? 200],
        [3, 2, 2, 'E\0'],
        [4, 5, 3, 224],
    ]);
    for (const [index, value] of at.entries()) view.setUint32(200 + index * 4, value, little);
    out.set(latin(note), noteAt);
    if (thumbnail) {
        view.setUint32(next, 260, little);
        directory(260, [
            [0x0201, 4, 1, noteAt + note.length],
            [0x0202, 4, 1, thumbnail.length],
        ]);
        out.set(thumbnail, noteAt + note.length);
    }
    return out;
}
const exif = (parts?: Parts) => segment(0xe1, joined('Exif\0\0', tiff(parts)));
/* Where a block starts in a JPEG that begins with it. */
const TIFF = 2 + 4 + 6;

describe('EXIF', () => {
    test.each([false, true])(
        'loses its GPS directory and nothing else, little-endian: %s',
        async (little) => {
            const photo = jpeg(exif({ little, thumbnail: jpeg() }));
            const blanked = await blankLocation(photo);
            expect(changed(photo, blanked)).toEqual({
                from: TIFF + (little ? 120 : 121),
                to: TIFF + (little ? 245 : 248),
            });
            expect(blanked!.subarray(TIFF + 120, TIFF + 170).every((byte) => byte === 0)).toBe(
                true,
            );
            expect(blanked!.subarray(TIFF + 200, TIFF + 248).every((byte) => byte === 0)).toBe(
                true,
            );
            // What lies between the two, and after them.
            const kept = (bytes: Uint8Array) => textOf(bytes.subarray(TIFF + 300));
            expect(kept(blanked!)).toBe(kept(photo));
            expect(await said(blanked!)).toEqual(await said(photo));
            expect((await said(photo)).camera).toBe('Apple');
        },
    );

    test('a thumbnail with a place of its own loses it too', async () => {
        const photo = jpeg(exif({ thumbnail: jpeg(exif()) }));
        const blanked = await blankLocation(photo);
        expect(changed(photo, blanked).to).toBe(
            photo.length - 18 - (jpeg(exif()).length - TIFF - 248),
        );
        expect(await hasLocation(blanked!)).toBe(false);
    });

    test.each(['second-exif-altitude', 'thumbnail-altitude'])(
        'how high it was goes too: %s',
        async (name) => {
            const photo = file(`edit/location/${name}.jpg`);
            expect(await hasLocation(photo)).toBe(true);
            const blanked = await blankLocation(photo);
            changed(photo, blanked);
            expect(await hasLocation(blanked!)).toBe(false);
            expect(await said(blanked!)).toEqual(await said(photo));
        },
    );
    test('what a value points at outside its block is never taken for blanked', async () => {
        expect(await blankLocation(jpeg(exif({ north: 5000 })))).toBeNull();
        expect(await blankLocation(jpeg(exif({ type: 99 })))).toBeNull();
    });

    test('a block that keeps its place where its camera’s name is stays as it is', async () => {
        expect(await blankLocation(jpeg(exif({ north: 296 })))).toBeNull();
    });

    test('coordinates that are somewhere else in the file too stay', async () => {
        const copy = textOf(tiff().subarray(200, 224));
        expect(await hasLocation(jpeg(segment(0xfe, copy)))).toBe(false);
        expect(await blankLocation(jpeg(exif(), segment(0xfe, copy)))).toBeNull();
        expect(await blankLocation(jpeg(exif(), segment(0xfe, 'a comment')))).not.toBeNull();
    });

    test('coordinates of nothing but zeros, which a file is full of, can go', async () => {
        expect(await blankLocation(jpeg(exif({ at: Array(12).fill(0) })))).not.toBeNull();
    });

    test('a maker’s note that names a place goes, any other stays', async () => {
        const city = (tag: number) =>
            `Panasonic\0\0\0\0\x01\0${String.fromCharCode(tag)}\0\x07\0\0\0\x48\0\0\0\x30Nice`;
        const [travels, plain] = [exif({ note: city(0x6d) }), exif({ note: city(0x6e) })];
        expect(textOf((await blankLocation(jpeg(travels)))!)).not.toMatch(/Panasonic|Nice/);
        expect(textOf((await blankLocation(jpeg(plain)))!)).toContain('Nice');
    });
});

describe('beside EXIF', () => {
    test('XMP loses the properties that may name a place and keeps the rest where they are', async () => {
        const dc = 'xmlns:dc="http://purl.org/dc/elements/1.1/"';
        const photo = jpeg(
            xmp(
                `<rdf:Description ${dc} xmlns:e="http://ns.adobe.com/exif/1.0/" e:FNumber="9/5" e:GPSLatitude='51,30.4N' e:Flash="0">` +
                    `<dc:subject><rdf:Bag><rdf:li>Nice</rdf:li></rdf:Bag></dc:subject><dc:title>Boats</dc:title></rdf:Description>`,
            ),
        );
        const blanked = textOf((await blankLocation(photo))!);
        expect(blanked).not.toMatch(/GPS|51,30|subject|Nice/);
        for (const kept of [
            'e:FNumber="9/5"',
            'e:Flash="0"',
            '<dc:title>Boats</dc:title></rdf:Description>',
        ])
            expect(blanked.indexOf(kept)).toBe(textOf(photo).indexOf(kept));
    });

    test('a packet that can’t be read goes whole', async () => {
        const photo = jpeg(xmp('<rdf:li>Nice, and much more than an empty packet takes'));
        expect(textOf((await blankLocation(photo))!)).not.toContain('Nice');
    });

    test('a packet in many segments goes when it may name a place, and stays when it can’t', async () => {
        const [plain, place] = ['XMP in two segments', 'XMP in two segments, a place across them'];
        const camera = exif();
        const withPlace = (name: string) =>
            joined('\xff\xd8', camera, walks.get(name)!.subarray(2));
        const kept = await blankLocation(withPlace(plain));
        expect(changed(withPlace(plain), kept).to).toBe(TIFF + 248);
        const gone = textOf((await blankLocation(withPlace(place)))!);
        expect(gone).not.toMatch(/GPSLat|xmp\/extension/);
    });

    test('IPTC’s own words, whose numbers a place has in another record, stay', async () => {
        const records = '\x1c\x01\x5a\0\x03\x1b%G\x1c\x02\x5a\0\x04Nice';
        const size = Uint8Array.of(0, 0, 0, records.length);
        const photo = jpeg(
            segment(0xed, joined('Photoshop 3.0\x008BIM\x04\x04\0\0', size, records, '\0')),
        );
        const blanked = textOf((await blankLocation(photo))!);
        expect(blanked).toContain(`${records.slice(0, 8)}${'\0'.repeat(9)}`);
    });

    test('IPTC loses its city and keeps its caption', async () => {
        const photo = file('edit/location/iptc-city.jpg');
        const blanked = textOf((await blankLocation(photo))!);
        expect(textOf(photo)).toContain('London');
        expect(blanked).not.toContain('London');
        expect(blanked).toContain('\x1c\x02\x05\0\x07Harbour');
    });

    test('a Samsung phone’s network goes, its time stays', async () => {
        const photo = walks.get('the time and the network’s country after it'.replace('’', "'"))!;
        const blanked = textOf((await blankLocation(photo))!);
        expect(textOf(photo)).toContain('MCC_Data234');
        expect(blanked).toContain('MCC_Data\0\0\0');
        expect(blanked).toContain('Image_UTC_Data1796048405123');
    });

    test('but not a video it keeps there', async () => {
        const name = 'MotionPhoto_Data';
        const value = 'v'.repeat(20_000);
        const block = joined('\0\0\x30\x0a', Uint8Array.of(name.length, 0, 0, 0), name, value);
        const word = (of: number) => Uint8Array.of(of & 255, (of >> 8) & 255, of >> 16, 0);
        const list = joined(
            'SEFH',
            word(107),
            word(1),
            '\0\0\x30\x0a',
            word(block.length),
            word(block.length),
        );
        expect(
            await blankLocation(joined(jpeg(), block, list, word(list.length), 'SEFT')),
        ).toBeNull();
    });
});

test('what isn’t a segment, or is part of the picture, is never made a comment', async () => {
    const odd = (marker: number) => jpeg(exif(), segment(marker, 'Nice, France'));
    expect(await blankLocation(odd(0xe4))).not.toBeNull();
    for (const marker of [0xc0, 0xc4, 0xdb]) {
        const said = segment(marker, 'http://ns.adobe.com/exif/1.0/ x:xmpmeta :GPSLatitude');
        expect(await blankLocation(jpeg(said))).toBeNull();
    }
    expect(await blankLocation(odd(0))).toBeNull();
    expect(await blankLocation(odd(0xd8))).toBeNull();
});

test('two of a HEIF’s items that share bytes are left alone', async () => {
    const photo = walks.get('a HEIF with EXIF and XMP that name no place')!;
    // Where each item is, in `iloc`: its number, 0, one part, then its place and its length.
    const iloc = textOf(photo).indexOf('iloc') + 4 + 8;
    const view = new DataView(photo.buffer, photo.byteOffset);
    const [second, third] = [iloc + 14, iloc + 28];
    expect([view.getUint16(second), view.getUint16(third)]).toEqual([2, 3]);
    const withPlace = (moved: number) => {
        const copy = photo.slice();
        const at = textOf(copy).indexOf('dc:format');
        copy.set(latin('dc:nowher'), at);
        const place = new DataView(copy.buffer);
        place.setUint32(third + 6, view.getUint32(third + 6) - moved);
        place.setUint32(third + 10, view.getUint32(third + 10) + moved);
        return copy;
    };
    expect(await blankLocation(withPlace(0))).not.toBeNull();
    expect(await blankLocation(withPlace(4))).toBeNull();
});

/* Every file of the table that may name a place, and what becomes of it. */
test('what is damaged, or can’t be told, is never handed back as blanked', async () => {
    const stays: string[] = [];
    for (const { name, info } of table.walks) {
        if (info.place === undefined) continue;
        const photo = walks.get(name)!;
        const blanked = await blankLocation(photo);
        if (!blanked) stays.push(name);
        else {
            expect(blanked, name).toHaveLength(photo.length);
            expect(await hasLocation(blanked), name).toBe(false);
            expect(await said(blanked), name).toEqual(await said(photo));
        }
    }
    expect(stays).toMatchInlineSnapshot(`
      [
        "a video after it",
        "a few bytes after it",
        "something before the blocks after it",
        "a block after it that isn't where the list says",
        "a block after it of another kind than the list says",
        "a list after it that leaves something out",
        "a list after it of nothing",
        "cut in its pixels",
        "cut before them",
        "a segment it doesn't know: F0, ",
        "EXIF that isn't any",
        "a segment past the end",
        "XMP that isn't any",
        "a PNG with a chunk it doesn't know",
        "a PNG with something after its end",
        "a PNG without its end",
        "a WebP with a chunk it doesn't know",
        "a WebP with one in a frame",
        "a WebP with something after its end",
        "a WebP that breaks off",
        "a HEIF's XMP, packed",
        "a HEIF's item of another type",
        "a HEIF with a whole JPEG among its items",
        "a HEIF item it doesn't know",
        "a HEIF with EXIF that isn't any",
        "a HEIF with a video",
        "a HEIF with words among its properties",
        "a HEIF with a JPEG's tables for a property",
        "a HEIF that lists more than it names",
        "a HEIF that breaks off",
        "a HEIF that says nothing of where its items are",
        "something after a HEIF's boxes",
      ]
    `);
});

test.each([
    'edit/photo.jpg',
    'edit/photo.heic',
    'edit/location/big-exif.png',
    'edit/location/big-exif.webp',
])('%s: only its coordinates change', async (name) => {
    const photo = file(name);
    const blanked = await blankLocation(photo);
    const { from, to } = changed(photo, blanked);
    // Two references, two sets of three ratios and the directory that says so; a PNG's checksum after them.
    const bytes = [...photo.keys()].filter((at) => photo[at] !== blanked![at]);
    expect(bytes.length).toBeLessThan(110);
    expect(to - from).toBeLessThan(name.endsWith('.png') ? 72_000 : 110);
    expect(await said(blanked!)).toEqual(await said(photo));
    // The photo itself isn't touched: what is sent is a copy.
    expect(photo).toEqual(file(name));
});

test('a part of a PNG’s picture that isn’t known is never made into words', async () => {
    const png = file('edit/grid.png');
    const chunk = (kind: string) =>
        joined(Uint8Array.of(0, 0, 0, 12), kind, 'Nice, France', 'crc.');
    const holding = (kind: string) => joined(png.subarray(0, 33), chunk(kind), png.subarray(33));
    expect(await blankLocation(holding('caBX'))).not.toBeNull();
    expect(await blankLocation(holding('CABX'))).toBeNull();
});

test('a PNG’s parts add up again', async () => {
    for (const name of [
        'big-exif.png',
        'itxt-xmp.png',
        'raw-profile-exif.png',
        'itxt-xmp-zipped.png',
    ]) {
        const blanked = (await blankLocation(file(`edit/location/${name}`)))!;
        const view = new DataView(blanked.buffer);
        for (let at = 8; at < blanked.length;) {
            const end = at + 12 + view.getUint32(at);
            expect(view.getUint32(end - 4), name).toBe(crc32(blanked.subarray(at + 4, end - 4)));
            at = end;
        }
    }
});
