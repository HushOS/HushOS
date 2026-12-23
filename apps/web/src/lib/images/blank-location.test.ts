import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { crc32 } from '@/lib/archives/zip-format';
import { blankLocation } from './blank-location';
import { tiffParts } from './details';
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

/* What a Samsung phone adds, with one block. */
function trailer(kind: number, name: string, value: string) {
    const word = (of: number) => Uint8Array.of(of & 255, (of >> 8) & 255, of >> 16, 0);
    const code = Uint8Array.of(0, 0, kind & 255, kind >> 8);
    const block = joined(code, word(name.length), name, value);
    const list = joined('SEFH', word(107), word(1), code, word(block.length), word(block.length));
    return joined(block, list, word(list.length), 'SEFT');
}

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

    test.each([
        ['IFD0', 40],
        ['its camera’s name', 296],
        ['its own directory of the camera’s', 70],
        ['a maker’s note', 396],
        ['a thumbnail', 412],
        ['the thumbnail’s directory', 262],
    ])('a block that keeps a place over %s stays as it is', async (_, north) => {
        const parts = { thumbnail: jpeg() };
        expect(await blankLocation(jpeg(exif(parts)))).not.toBeNull();
        expect(await blankLocation(jpeg(exif({ ...parts, north })))).toBeNull();
    });

    test('nor is one that says to look on for more of it', async () => {
        const block = tiff();
        // The date's tag, as one of a picture's strips.
        block.set([0x01, 0x11], 8 + 2 + 12);
        expect(await blankLocation(jpeg(segment(0xe1, joined('Exif\0\0', block))))).toBeNull();
    });

    test('a thumbnail’s pixels, and a value over its own place, stay', async () => {
        const pixels = joined(
            '\xff\xd8',
            segment(0xda, '\x01\x01\0\0\x3f\0'),
            'p'.repeat(60),
            '\xff\xd9',
        );
        expect(await blankLocation(jpeg(exif({ thumbnail: pixels })))).not.toBeNull();
        expect(await blankLocation(jpeg(exif({ thumbnail: pixels, north: 435 })))).toBeNull();
        // The camera's name, as nothing but zeros in the thumbnail's own coordinates.
        const block = tiff({ thumbnail: jpeg(exif()) });
        new DataView(block.buffer).setUint32(8 + 2 + 8, 410 + TIFF + 200);
        expect(await blankLocation(jpeg(segment(0xe1, joined('Exif\0\0', block))))).toBeNull();
    });

    test('an area’s name that is told again stays, and one written as nobody knows', async () => {
        const photo = (written: string, name: string, comment: string) => {
            const area = joined(written, name);
            const block = joined(
                'MM\0*\0\0\0\x08\0\x01\x88\x25\0\x04\0\0\0\x01\0\0\0\x1a\0\0\0\0',
                `\0\x01\0\x1c\0\x07\0\0\0${String.fromCharCode(area.length)}\0\0\0\x28`,
                area,
            );
            return jpeg(segment(0xe1, joined('Exif\0\0', block)), segment(0xfe, comment));
        };
        const [ascii, unicode] = ['ASCII\0\0\0', 'UNICODE\0'];
        const [higher, lower] = ['\0O\0s\0l\0o', 'O\0s\0l\0o\0'];
        for (const [written, name] of [
            [ascii, 'Oslo'],
            [ascii, 'Oslo\0\0'],
            [unicode, higher],
            [unicode, lower],
        ] as const) {
            const blanked = await blankLocation(photo(written, name, 'Boats'));
            expect(textOf(blanked!)).not.toContain(name);
            // Whichever way the camera wrote it, and somebody else does.
            for (const again of ['Boats at Oslo', higher, lower])
                expect(await blankLocation(photo(written, name, again))).toBeNull();
        }
        for (const written of ['JIS\0\0\0\0\0', '\0'.repeat(8), 'Oslo, No'])
            expect(await blankLocation(photo(written, 'Oslo', 'Boats'))).toBeNull();
    });

    test('one whose thumbnail’s directory can’t be read stays', () => {
        const block = tiff({ thumbnail: jpeg() });
        expect(tiffParts(block)).not.toBeNull();
        new DataView(block.buffer).setUint32(8 + 2 + 4 * 12, block.length);
        expect(tiffParts(block)).toBeNull();
    });

    test('a point of more than degrees, minutes and seconds stays', async () => {
        const block = tiff();
        new DataView(block.buffer).setUint32(120 + 2 + 12 + 4, 4);
        expect(await blankLocation(jpeg(segment(0xe1, joined('Exif\0\0', block))))).toBeNull();
    });

    test('entries that point at the same bytes are planned for once, in a block of a size there is', () => {
        const most = 1024 * 1024;
        const block = new Uint8Array(most);
        const view = new DataView(block.buffer);
        const first = '\0\x01\x88\x25\0\x04\0\0\0\x01\0\0\0\x1a\0\0\0\0';
        block.set(latin(`MM\0*\0\0\0\x08${first}`));
        view.setUint16(26, 512);
        for (let entry = 28; entry < 28 + 512 * 12; entry += 12) {
            block.set(latin('\0\x1b\0\x07'), entry);
            view.setUint32(entry + 4, most - 28 - 512 * 12);
            view.setUint32(entry + 8, 28 + 512 * 12);
        }
        expect(tiffParts(block)?.places).toEqual([[26, most]]);
        expect(tiffParts(joined(block, '\0'))).toBeNull();
    });

    test('coordinates that are somewhere else in the file too stay', async () => {
        const copy = textOf(tiff().subarray(200, 224));
        expect(await hasLocation(jpeg(segment(0xfe, copy)))).toBe(false);
        expect(await blankLocation(jpeg(exif(), segment(0xfe, copy)))).toBeNull();
        expect(await blankLocation(jpeg(exif(), segment(0xfe, 'a comment')))).not.toBeNull();
        // 1°00′00″ N, 1°01′00″ W: nothing in them but zeros and ones.
        const at = [1, 1, 0, 1, 0, 1, 1, 1, 1, 1, 0, 1];
        const small = textOf(tiff({ at }).subarray(224, 248));
        expect(await blankLocation(jpeg(exif({ at })))).not.toBeNull();
        expect(await blankLocation(jpeg(exif({ at }), segment(0xfe, small)))).toBeNull();
    });

    test('coordinates of nothing but zeros, which a file is full of, can go', async () => {
        expect(await blankLocation(jpeg(exif({ at: Array(12).fill(0) })))).not.toBeNull();
    });

    test('a maker’s note that names a place stays, wherever in the block it has it', async () => {
        const city = (tag: number, at: number) =>
            `Panasonic\0\0\0\0\x01\0${String.fromCharCode(tag)}\0\x07\0\0\0\x08\0\0${String.fromCharCode(at >> 8, at & 255)}`;
        // Its value in the note, and just after it, where only the note's directory says that it is.
        for (const inside of [true, false]) {
            const note = city(0x6d, 400 + city(0, 0).length);
            const block = tiff({ note: `${note}Nice bay` });
            if (!inside) new DataView(block.buffer).setUint32(64 + 2 + 12 + 4, note.length);
            const photo = jpeg(segment(0xe1, joined('Exif\0\0', block)));
            expect(textOf(photo)).toContain('Nice bay');
            expect(await blankLocation(photo)).toBeNull();
        }
        const plain = jpeg(exif({ note: `${city(0x6e, 500)}Nice bay` }));
        expect(textOf((await blankLocation(plain))!)).toContain('Nice bay');
    });
});

describe('beside EXIF', () => {
    test('XMP loses the properties that may name a place and keeps the rest where they are', async () => {
        const dc = 'xmlns:dc="http://purl.org/dc/elements/1.1/"';
        const photo = jpeg(
            xmp(
                `<rdf:Description ${dc} xmlns:e="http://ns.adobe.com/exif/1.0/" e:FNumber="9/5" e:GPSLatitude='51,30.4N' e:GPSAltitude="3/1" e:Flash="0">` +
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

    test('a packet that can’t be read, or has what isn’t known, stays', async () => {
        const packet = (more: string) =>
            jpeg(
                xmp(
                    `<rdf:Description xmlns:e="http://ns.adobe.com/exif/1.0/" xmlns:n="http://new.example/" e:GPSLatitude="51,30.4N" ${more}/>`,
                ),
            );
        expect(await blankLocation(packet(''))).not.toBeNull();
        expect(await blankLocation(packet('n:Mood="calm"'))).toBeNull();
        expect(await blankLocation(jpeg(xmp('<rdf:li>Nice, and no end to it')))).toBeNull();
    });

    test.each([
        ['a caption', segment(0xfe, 'Boats at Lisbon')],
        ['the two bytes a letter Windows writes', segment(0xfe, 'L\0i\0s\0b\0o\0n\0')],
    ])('a place that is told again in %s stays', async (_, comment) => {
        const place =
            '<rdf:Description xmlns:p="http://ns.adobe.com/photoshop/1.0/"><p:City>Lisbon</p:City></rdf:Description>';
        expect(await blankLocation(jpeg(xmp(place), segment(0xfe, 'Boats')))).not.toBeNull();
        expect(await blankLocation(jpeg(xmp(place), comment))).toBeNull();
    });

    test.each([
        ['two bytes a letter, the higher first', '\0C\0\xf4\0t\0e\0 \0&\0 \0M\0e\0r'],
        ['a byte a letter', 'C\xf4te & Mer'],
        ['UTF-8', 'C\xc3\xb4te & Mer'],
        ['the words of XML', 'C\xc3\xb4te &amp; Mer'],
    ])('so does one whose signs are escaped, told again in %s', async (_, comment) => {
        const place =
            '<rdf:Description xmlns:p="http://ns.adobe.com/photoshop/1.0/"><p:City>C&#xf4;te &amp; Mer</p:City></rdf:Description>';
        const raw = place.replace('&#xf4;', '\xc3\xb4');
        expect(await blankLocation(jpeg(xmp(raw)))).not.toBeNull();
        expect(await blankLocation(jpeg(xmp(raw), segment(0xfe, comment)))).toBeNull();
        // As a number, it is the same name.
        if (!comment.includes('amp'))
            expect(await blankLocation(jpeg(xmp(place), segment(0xfe, comment)))).toBeNull();
    });

    test.each(['東京', '서울', 'Рим', 'أبها', 'Ürüm', 'Oslo'])('%s is looked for', async (name) => {
        const place = (city: string) =>
            xmp(
                `<rdf:Description xmlns:p="http://ns.adobe.com/photoshop/1.0/"><p:City>${textOf(Buffer.from(city))}</p:City></rdf:Description>`,
            );
        const wide = Buffer.from(name, 'utf16le');
        expect(await blankLocation(jpeg(place(name), segment(0xfe, 'Boats')))).not.toBeNull();
        for (const again of [Buffer.from(name), wide, Buffer.from(wide).swap16()])
            expect(await blankLocation(jpeg(place(name), segment(0xfe, again)))).toBeNull();
    });

    test('so is one that is an attribute of RDF’s, and not what RDF says of itself', async () => {
        const place = (attribute: string) =>
            xmp(
                `<rdf:Description xmlns:p="http://ns.adobe.com/photoshop/1.0/"><p:City xml:lang="x-default" ${attribute}/></rdf:Description>`,
            );
        const comment = segment(0xfe, 'x-default Lisbon');
        for (const attribute of ['rdf:value="Lisbon"', 'rdf:resource="Lisbon"'])
            expect(await blankLocation(jpeg(place(attribute), comment))).toBeNull();
        for (const attribute of ['rdf:ID="Lisbon"', 'rdf:value="Porto"'])
            expect(await blankLocation(jpeg(place(attribute), comment))).not.toBeNull();
    });

    test('only a place is looked for, not what is said before it', async () => {
        const place =
            '<rdf:Description xmlns:p="http://ns.adobe.com/photoshop/1.0/" p:Headline="Boats"><p:City>Lisbon</p:City></rdf:Description>';
        expect(await blankLocation(jpeg(xmp(place), segment(0xfe, 'Boats')))).not.toBeNull();
    });

    test('a property that only begins as a place’s do stays', async () => {
        const packet = (name: string) =>
            jpeg(
                xmp(
                    `<rdf:Description xmlns:e="http://ns.adobe.com/exif/1.0/" e:${name}="Lisbon"/>`,
                ),
            );
        for (const name of ['GPSLatitude', 'GPSAltitude', 'GPSDateStamp', 'GPSHPositioningError'])
            expect(await blankLocation(packet(name)), name).not.toBeNull();
        for (const name of ['GPSNearestCity', 'GPS'])
            expect(await blankLocation(packet(name)), name).toBeNull();
    });

    test('a very long value takes no longer than its length', { timeout: 60_000 }, async () => {
        // In a WebP, whose parts may be of any size: a word, and signs that begin and never end a tag.
        const webp = (value: string) => {
            const body = latin(
                `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:d="http://purl.org/dc/elements/1.1/" d:coverage="${value}"/></rdf:RDF>`,
            );
            const word = (of: number) => new Uint8Array(Uint32Array.of(of).buffer);
            const pad = '\0'.repeat(body.length & 1);
            const chunks = joined('WEBP', 'VP8 ', word(0), 'XMP ', word(body.length), body, pad);
            return joined('RIFF', word(chunks.length), chunks);
        };
        for (const letter of ['a', '>', '&', '=']) {
            const photo = webp(letter.repeat(900_000));
            const start = performance.now();
            await blankLocation(photo);
            // A search again from each letter takes minutes.
            expect(performance.now() - start).toBeLessThan(5_000);
        }
        expect(await blankLocation(webp('a'.repeat(1_000_000)))).not.toBeNull();
        expect(await blankLocation(webp('a'.repeat(1_100_000)))).toBeNull();
    });

    test('a name with a sign of two halves is told whole', async () => {
        const place =
            '<rdf:Description xmlns:p="http://ns.adobe.com/photoshop/1.0/"><p:City>\xf0\x9f\x8c\x8aNice</p:City></rdf:Description>';
        const wide = '\x3c\xd8\x0a\xdfN\0i\0c\0e\0';
        const another = wide.replace('e\0', 'k\0');
        expect(await blankLocation(jpeg(xmp(place), segment(0xfe, another)))).not.toBeNull();
        expect(await blankLocation(jpeg(xmp(place), segment(0xfe, wide)))).toBeNull();
    });

    test('a packet in many segments stays, and with a place so does the photo', async () => {
        const [plain, place] = ['XMP in two segments', 'XMP in two segments, a place across them'];
        const camera = exif();
        const withPlace = (name: string) =>
            joined('\xff\xd8', camera, walks.get(name)!.subarray(2));
        const kept = await blankLocation(withPlace(plain));
        expect(changed(withPlace(plain), kept).to).toBe(TIFF + 248);
        expect(await blankLocation(withPlace(place))).toBeNull();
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

    test('a city IPTC tells again, or has bytes of nobody’s after it, stays', async () => {
        const photo = (records: string) =>
            jpeg(
                segment(
                    0xed,
                    joined(
                        'Photoshop 3.0\x008BIM\x04\x04\0\0\0\0',
                        Uint8Array.of(0, records.length),
                        records,
                        '\0'.repeat(records.length & 1),
                    ),
                ),
            );
        const city = '\x1c\x02\x5a\0\x04Nice';
        const old = '\x1c\x02\x5a\0\x05Orl\xe9a';
        expect(await blankLocation(photo(old))).not.toBeNull();
        expect(await blankLocation(photo(`${old}\x1c\x02\x78\0\x07Orl\xe9ans`))).toBeNull();
        expect(await blankLocation(photo(`${city}\x1c\x02\x78\0\x05Boats`))).not.toBeNull();
        expect(await blankLocation(photo(`${city}\x1c\x02\x78\0\x0dBoats at Nice`))).toBeNull();
        expect(await blankLocation(photo(`${city}Boats`))).toBeNull();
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

    const samsung = (kind: number, name: string, value: string) =>
        joined(jpeg(), trailer(kind, name, value));
    test('but nothing else that isn’t known, however short: a video, an app’s own', async () => {
        expect(await blankLocation(samsung(0x0aa1, 'MCC_Data', '234'))).not.toBeNull();
        for (const [kind, name, value] of [
            [0x0a30, 'MotionPhoto_Data', 'a short video'],
            [0x0a30, 'MCC_Data', '234'],
            [0x0aa1, 'MCC_Data', 'mp4'],
            [0x0aa1, 'MCC_Data', '2345'],
            [0x0aa1, 'Trip_Data', '234'],
        ] as const)
            expect(await blankLocation(samsung(kind, name, value)), name).toBeNull();
    });
    test('a block’s name may be of any length', async () => {
        const photo = samsung(0x0aa1, 'n'.repeat(400_000), '234');
        expect(await hasLocation(photo)).toBe(true);
        expect(await blankLocation(photo)).toBeNull();
    });
});

test('what isn’t a segment, or is one that isn’t known, is left alone', async () => {
    const odd = (marker: number) => jpeg(exif(), segment(marker, 'Nice, France'));
    expect(await blankLocation(odd(0xfe))).not.toBeNull();
    for (const marker of [0xe4, 0xeb, 0, 0xd8]) expect(await blankLocation(odd(marker))).toBeNull();
    for (const marker of [0xc0, 0xc4, 0xdb]) {
        const said = segment(marker, 'http://ns.adobe.com/exif/1.0/ x:xmpmeta :GPSLatitude');
        expect(await blankLocation(jpeg(said))).toBeNull();
    }
});

test('a HEIF’s item that shares bytes with another, or isn’t where items are, is left alone', async () => {
    const photo = walks.get('a HEIF with EXIF and XMP that name no place')!;
    // Where each item is, in `iloc`: its number, 0, one part, then its place and its length.
    const iloc = textOf(photo).indexOf('iloc') + 4 + 8;
    const view = new DataView(photo.buffer, photo.byteOffset);
    const entries = [iloc, iloc + 14, iloc + 28];
    expect(entries.map((at) => view.getUint16(at))).toEqual([1, 2, 3]);
    const [, , packet] = entries.map((at) => ({
        start: view.getUint32(at + 6),
        length: view.getUint32(at + 10),
    }));
    // The packet with a place, one of the items somewhere else.
    const withPlace = (item?: number, span?: { start: number; length: number }) => {
        const copy = photo.slice();
        const [format, subject] = ['dc:format="image/jpeg"', 'dc:subject="image/jpg"'];
        copy.set(latin(subject), textOf(copy).indexOf(format));
        const place = new DataView(copy.buffer);
        if (item !== undefined && span) {
            place.setUint32(entries[item]! + 6, span.start);
            place.setUint32(entries[item]! + 10, span.length);
        }
        return copy;
    };
    expect(await blankLocation(withPlace())).not.toBeNull();
    // A picture larger than any EXIF there is.
    const large = 1 << 24;
    const picture = joined(Uint8Array.of(1, 0, 0, 8), 'mdat', new Uint8Array(large));
    const whole = withPlace(0, { start: photo.length + 8, length: large });
    expect(await blankLocation(joined(whole, picture))).not.toBeNull();
    // A Samsung phone's network, in a box of its own that a picture may say is its.
    const network = trailer(0x0aa1, 'MCC_Data', '234');
    const sefd = joined(Uint8Array.of(0, 0, 0, network.length + 8), 'sefd', network);
    const digits = photo.length + textOf(sefd).indexOf('234');
    const own = joined(withPlace(), sefd);
    expect(textOf((await blankLocation(own))!)).not.toContain('234');
    const theirs = joined(withPlace(0, { start: digits + 2, length: 4 }), sefd);
    expect(await blankLocation(theirs)).toBeNull();
    // The picture, or the camera's: its last byte is the packet's first.
    for (const item of [0, 1])
        expect(
            await blankLocation(withPlace(item, { start: packet!.start - 3, length: 4 })),
        ).toBeNull();
    // The packet in a box where nothing is kept, and nothing left where it was.
    const moved = withPlace(2, { start: photo.length + 8, length: packet!.length });
    const words = moved.slice(packet!.start, packet!.start + packet!.length);
    moved.fill(0, packet!.start, packet!.start + packet!.length);
    const size = Uint8Array.of(0, 0, (words.length + 8) >> 8, (words.length + 8) & 255);
    const free = joined(moved, size, 'free', words);
    expect(textOf(free)).toContain('dc:subject');
    expect(await blankLocation(free)).toBeNull();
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
        "another app's words after it",
        "something before the blocks after it",
        "a block after it that isn't where the list says",
        "a block after it of another kind than the list says",
        "a list after it that leaves something out",
        "a list after it of nothing",
        "a list after it shorter than its own head",
        "cut in its pixels",
        "cut before them",
        "a segment it doesn't know: E4, SEC",
        "a segment it doesn't know: EB, JP",
        "a segment it doesn't know: E1, PIC",
        "a segment it doesn't know: E2, FPXR",
        "a segment it doesn't know: ED, Photoshop 4.0",
        "a segment it doesn't know: F0, ",
        "a JFXX thumbnail of kind 10",
        "another segment of its number",
        "EXIF that isn't any",
        "a segment past the end",
        "a place in Google's depth photos",
        "a property of another namespace it knows",
        "a namespace below one it knows",
        "a property whose namespace isn't declared",
        "a name declared anew inside its own",
        "XMP: an attribute without a prefix",
        "XMP: an attribute without a prefix, named as its element",
        "XMP: an element after the one its namespace is declared in",
        "XMP: an element after one closed with its namespace",
        "XMP: an element whose namespace another was declared over",
        "XMP: an element whose namespace was taken back",
        "XMP: more elements closed than opened",
        "XMP: an element never closed",
        "XMP: an attribute that runs over the elements after it",
        "XMP: an attribute named in two words",
        "XMP: an element closed before any was opened",
        "a name declared twice",
        "a property without a namespace",
        "XMP that breaks off in a tag",
        "XMP in a namespace it doesn't know",
        "XMP with a namespace in single quotes",
        "XMP in UTF-16",
        "XMP that isn't any",
        "XMP that defines its own words",
        "XMP in two segments, a place across them",
        "XMP whose end isn't there",
        "XMP whose second segment is another packet's",
        "a segment of XMP that says nothing of itself",
        "XMP whose segments don't follow",
        "IPTC with more than is read",
        "IPTC that breaks off",
        "a resource that goes on in the next segment",
        "Photoshop's thumbnail, of a kind there isn't",
        "Photoshop's thumbnail, cut",
        "Photoshop's own EXIF",
        "a PNG with packed XMP",
        "a PNG with a chunk it doesn't know",
        "a PNG with text under a word it doesn't know",
        "a PNG with text under no word",
        "a PNG with something after its end",
        "a PNG without its end",
        "a WebP with a chunk it doesn't know",
        "a WebP with one in a frame",
        "a WebP with something after its end",
        "a WebP that breaks off",
        "a HEIF's EXIF in parts, back to front",
        "a HEIF's XMP in parts, a place across them",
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

test('a part of a PNG that isn’t known is left alone', async () => {
    const png = file('edit/location/big-exif.png');
    const chunk = joined(Uint8Array.of(0, 0, 0, 12), 'caBX', 'Nice, France', 'crc.');
    expect(await blankLocation(png)).not.toBeNull();
    expect(await blankLocation(joined(png.subarray(0, 33), chunk, png.subarray(33)))).toBeNull();
});

test('a PNG’s parts add up again', async () => {
    for (const name of ['big-exif.png', 'itxt-xmp.png']) {
        const blanked = (await blankLocation(file(`edit/location/${name}`)))!;
        const view = new DataView(blanked.buffer);
        for (let at = 8; at < blanked.length;) {
            const end = at + 12 + view.getUint32(at);
            expect(view.getUint32(end - 4), name).toBe(crc32(blanked.subarray(at + 4, end - 4)));
            at = end;
        }
    }
});

/*
 * Whole files, each part where it says it is, laid out as no camera would: directories and values in any
 * order, a value over another's, a maker's note whose place is outside it, items that share bytes, a short
 * video, coordinates of zeros and ones. What each byte is, is known here as it is put down, so the result is
 * held to that and to no reader: every place gone from the file, every other byte of it as it was.
 */
/* Short names, in the scripts people have. None is under four bytes: those aren't looked for. */
const CITIES = ['東京', '서울', '大阪市', 'Рим', 'أبها', 'Ürüm', 'Oslo', 'Đà Lạt', 'Αθήνα', 'กทม'];
type Laid = {
    bytes: Uint8Array;
    places: Uint8Array[];
    kept: [number, number][];
    odd: boolean;
    /* It can't be taken out of this one. */
    stays?: boolean;
};
function layouts(seed: number) {
    // Mulberry32: the same files for a seed, always.
    const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const upTo = (most: number) => Math.floor(random() * most);
    const chance = (of: number) => random() < of;
    const letters = (length: number) =>
        Array.from({ length }, () => String.fromCharCode(97 + upTo(26))).join('');
    const shuffled = <T>(all: T[]) =>
        all.map((each) => [random(), each] as const).sort((a, b) => a[0] - b[0]);

    /* A block; where `kept` is in it is from its start. */
    function block(thumbnail: Uint8Array | null): Laid {
        const little = chance(0.5);
        const small = chance(0.3);
        const ratios = (most: number) =>
            [most, 60, 60].flatMap((each) =>
                small ? [upTo(2), 1] : [1 + upTo(each), 1 + upTo(9)],
            );
        const point = [ratios(90), ratios(180)];
        // Zeros alone are looked for nowhere.
        if (small) point.forEach((side) => (side[0] = 1));
        const numbers = (all: number[]) => {
            const out = new Uint8Array(all.length * 4);
            all.forEach((each, at) => new DataView(out.buffer).setUint32(at * 4, each, little));
            return out;
        };
        const town = letters(9);
        const travels = chance(0.25);
        const note = joined(
            travels ? 'Panasonic\0\0\0' : 'Fresh cam\0\0\0',
            little ? '\x01\0\x6d\0\x07\0' : '\0\x01\0\x6d\0\x07',
            numbers([9, 0]),
        );
        type Value = { name: string; bytes: Uint8Array; place?: true };
        const values: Value[] = [
            { name: 'make', bytes: latin(`${letters(7)}\0`) },
            { name: 'date', bytes: latin('2026:12:23 10:00:00\0') },
            { name: 'north', bytes: numbers(point[0]!), place: true },
            { name: 'east', bytes: numbers(point[1]!), place: true },
            { name: 'note', bytes: joined(note, chance(0.5) ? town : '') },
        ];
        if (note.length === values[4]!.bytes.length)
            values.push({ name: 'town', bytes: latin(town) });
        if (thumbnail) values.push({ name: 'thumbnail', bytes: thumbnail });
        const sizes = {
            first: 6 + 4 * 12,
            camera: 6 + 2 * 12,
            gps: 6 + 4 * 12,
            second: 6 + 2 * 12,
        };
        const parts = [
            ...Object.entries(sizes).map(([name, length]) => ({
                name,
                bytes: new Uint8Array(length),
            })),
            ...values,
        ];
        const where = new Map<string, number>();
        let end = 8;
        for (const [, { name, bytes }] of shuffled(parts)) {
            end += upTo(4) * 2;
            where.set(name, end);
            end += bytes.length;
        }
        const bytes = new Uint8Array(end + upTo(5));
        const view = new DataView(bytes.buffer);
        bytes.set(latin(little ? 'II*\0' : 'MM\0*'));
        view.setUint32(4, where.get('first')!, little);
        for (const { name, bytes: value } of values) bytes.set(value, where.get(name)!);
        // One value said to be somewhere else in the block, over whatever is there.
        const odd = chance(0.4);
        const points = new Map(where);
        if (odd) {
            const moved = ['north', 'east', 'make', 'date', 'note'][upTo(5)]!;
            points.set(moved, upTo(bytes.length - 40));
        }
        const directory = (at: number, entries: [number, number, number, string | number][]) => {
            view.setUint16(at, entries.length, little);
            entries.forEach(([tag, type, count, value], index) => {
                const entry = at + 2 + index * 12;
                view.setUint16(entry, tag, little);
                view.setUint16(entry + 2, type, little);
                view.setUint32(entry + 4, count, little);
                if (typeof value === 'number') view.setUint32(entry + 8, value, little);
                else if (value.length === 1) bytes.set(latin(value), entry + 8);
                else view.setUint32(entry + 8, points.get(value)!, little);
            });
            return at + 2 + entries.length * 12;
        };
        const next = directory(where.get('first')!, [
            [0x010f, 2, 8, 'make'],
            [0x0132, 2, 20, 'date'],
            [0x8769, 4, 1, 'camera'],
            [0x8825, 4, 1, 'gps'],
        ]);
        if (thumbnail) view.setUint32(next, where.get('second')!, little);
        directory(where.get('camera')!, [
            [0x9003, 2, 20, 'date'],
            [0x927c, 7, values[4]!.bytes.length, 'note'],
        ]);
        directory(where.get('gps')!, [
            [1, 2, 2, 'N'],
            [2, 5, 3, 'north'],
            [3, 2, 2, 'W'],
            [4, 5, 3, 'east'],
        ]);
        if (thumbnail)
            directory(where.get('second')!, [
                [0x0201, 4, 1, 'thumbnail'],
                [0x0202, 4, 1, thumbnail.length],
            ]);
        const span = (name: string, length: number): [number, number] => [
            where.get(name)!,
            where.get(name)! + length,
        ];
        return {
            bytes,
            // As the block says where they are: what was put down for one that is elsewhere is nobody's.
            places: [
                ...['north', 'east'].map((name) =>
                    bytes.slice(points.get(name), points.get(name)! + 24),
                ),
                ...(travels && points.get('note') === where.get('note') ? [latin(town)] : []),
            ].filter((value) => value.some((byte) => byte !== 0)),
            // Not the note's words beside it: nothing but the note says that they are its.
            kept: [
                [0, 8],
                span('first', sizes.first),
                span('camera', sizes.camera),
                ...(thumbnail ? [span('second', sizes.second)] : []),
                ...(thumbnail ? [span('thumbnail', thumbnail.length)] : []).map(
                    ([, to]): [number, number] => [to - 42, to],
                ),
                // Where they were put, and where the block says they are.
                ...values
                    .filter(({ name, place }) => !place && points.get(name) !== where.get(name))
                    .map(({ name, bytes: { length } }): [number, number] => [
                        points.get(name)!,
                        points.get(name)! + length,
                    ]),
                ...values
                    .filter(({ name, place }) => !place && !['thumbnail', 'town'].includes(name))
                    .map((value) => span(value.name, value.bytes.length)),
            ],
            odd: odd || travels,
        };
    }
    /* What a Samsung phone adds: a video, or its network's country, the one part that goes. */
    function samsungs(video: boolean) {
        const [kind, name, value] = video
            ? ([0x0a30, 'MotionPhoto_Data', letters(30)] as const)
            : ([0x0aa1, 'MCC_Data', '234'] as const);
        const bytes = trailer(kind, name, value);
        const at = 8 + name.length;
        const country = video ? 0 : value.length;
        return {
            bytes,
            country: at,
            kept: [
                [0, at],
                [at + country, bytes.length],
            ] as [number, number][],
        };
    }
    /* A packet with a city, which may be told again in a comment. */
    function city() {
        const name = CITIES[upTo(CITIES.length)]!;
        const forms = [Buffer.from(name), Buffer.from(name, 'utf16le')];
        forms.push(Buffer.from(forms[1]!).swap16());
        const again = chance(0.3);
        const packet = xmp(
            `<rdf:Description xmlns:p="http://ns.adobe.com/photoshop/1.0/"><p:City>${textOf(forms[0]!)}</p:City></rdf:Description>`,
        );
        return {
            places: forms.map((form) => new Uint8Array(form)),
            odd: again,
            segments: [packet, ...(again ? [segment(0xfe, joined('At ', forms[upTo(3)]!))] : [])],
        };
    }
    const within = (laid: Laid, at: number, bytes: Uint8Array): Laid => ({
        ...laid,
        bytes,
        kept: laid.kept.map(([start, end]) => [start + at, end + at]),
    });
    /* A photo, its pixels kept. */
    function photo(thumbnail: Uint8Array | null, ...more: Uint8Array[]): Laid {
        const laid = block(thumbnail);
        const head = joined('\xff\xd8', segment(0xe1, joined('Exif\0\0', laid.bytes)), ...more);
        const pixels = joined(segment(0xda, '\x01\x01\0\0\x3f\0'), letters(40), '\xff\xd9');
        const out = within(laid, TIFF, joined(head, pixels));
        out.kept.push([head.length, out.bytes.length]);
        return out;
    }
    function file(): Laid {
        const small = chance(0.5) ? photo(null) : null;
        if (chance(0.35)) return heif(small);
        const told = chance(0.3) ? city() : null;
        const laid = photo(small?.bytes ?? null, ...(told?.segments ?? []));
        laid.places.push(...(told?.places ?? []));
        laid.odd ||= told?.odd ?? false;
        laid.places.push(...(small?.places ?? []));
        laid.odd ||= small?.odd ?? false;
        // The same coordinates once more, where nothing says they are.
        if (chance(0.15)) {
            const again = segment(0xfe, laid.places[upTo(laid.places.length)]!);
            laid.bytes = joined(laid.bytes.subarray(0, 2), again, laid.bytes.subarray(2));
            laid.kept = laid.kept.map(([a, b]) => [a + again.length, b + again.length]);
            laid.odd = true;
        }
        if (chance(0.4)) {
            const video = chance(0.5);
            const added = samsungs(video);
            const start = laid.bytes.length;
            laid.bytes = joined(laid.bytes, added.bytes);
            laid.kept.push(...added.kept.map(([a, b]): [number, number] => [start + a, start + b]));
            laid.odd ||= video;
        }
        return laid;
    }
    /* A HEIF of a picture and its EXIF, in one box in any order, which may share bytes. */
    function heif(small: Laid | null): Laid {
        const four = (of: number) => Uint8Array.of(0, 0, of >> 8, of & 255);
        const box = (type: string, ...inside: (Uint8Array | string)[]) => {
            const body = joined(...inside);
            return joined(four(body.length + 8), type, body);
        };
        const laid = block(small?.bytes ?? null);
        const exif = joined('\0\0\0\0', laid.bytes);
        const picture = latin(letters(50));
        const before = chance(0.5);
        const shared = chance(0.3) ? 1 + upTo(30) : 0;
        const media = before ? joined(picture, exif) : joined(exif, picture);
        const at = before ? picture.length : 0;
        const item = (id: string, type: string) => box('infe', `\x02\0\0\0\0${id}\0\0${type}\0`);
        // Either may be in up to three pieces, one after another; the picture may have one in Samsung's box.
        const cuts = [upTo(3), chance(0.2) ? 1 + upTo(2) : 0].map((count) =>
            Array.from({ length: count }, () => random()).sort((a, b) => a - b),
        );
        const added = chance(0.4) ? samsungs(chance(0.2)) : null;
        const reaches = added && chance(0.3) ? upTo(6) : null;
        const sefd = added ? box('sefd', added.bytes) : new Uint8Array();
        const made = (start: number) => {
            const spans = [
                before
                    ? [start, picture.length + shared]
                    : [start + exif.length - shared, 50 + shared],
                [start + at, exif.length],
            ];
            const pieces = spans.map(([from, length], index) => {
                const ends = [
                    0,
                    ...cuts[index]!.map((each) => Math.floor(each * length!)),
                    length!,
                ];
                return ends.slice(1).map((to, piece) => [from! + ends[piece]!, to - ends[piece]!]);
            });
            if (added && reaches !== null)
                pieces[0]!.push([start + media.length + 8 + added.country - 3 + reaches, 4]);
            const iloc = pieces.map((all, index) =>
                joined(
                    `\0${String.fromCharCode(index + 1)}\0\0\0${String.fromCharCode(all.length)}`,
                    ...all.flatMap(([from, length]) => [four(from!), four(length!)]),
                ),
            );
            return joined(
                box('ftyp', 'heic\0\0\0\0mif1heic'),
                box(
                    'meta',
                    '\0\0\0\0',
                    box('hdlr', '\0'.repeat(8), 'pict', '\0'.repeat(13)),
                    box('pitm', '\0\0\0\0\0\x01'),
                    box('iinf', '\0\0\0\0\0\x02', item('\x01', 'hvc1'), item('\x02', 'Exif')),
                    box('iref', '\0\0\0\0', box('cdsc', '\0\x02\0\x01\0\x01')),
                    box('iprp', box('ipco'), box('ipma', '\0'.repeat(8))),
                    box('iloc', '\0\0\0\0\x44\0\0\x02', ...iloc),
                ),
                four(media.length + 8),
                'mdat',
            );
        };
        const start = made(0).length;
        const out = within(laid, start + at + 4, joined(made(start), media, sefd));
        const [from, length] = before
            ? [start, picture.length + shared]
            : [start + exif.length - shared, picture.length + shared];
        out.kept.push([from, from + length]);
        out.places.push(...(small?.places ?? []));
        const samsungAt = start + media.length + 8;
        if (added) {
            out.kept.push(
                ...added.kept.map(([a, b]): [number, number] => [samsungAt + a, samsungAt + b]),
            );
            // Theirs, if it is the picture's: all of it stays, or the photo does.
            if (reaches !== null)
                out.kept.push([
                    samsungAt + added.country - 3 + reaches,
                    samsungAt + added.country + 1 + reaches,
                ]);
        }
        out.stays = cuts[1]!.length > 0;
        out.odd ||= (small?.odd ?? false) || shared > 0 || out.stays;
        out.odd ||= !!added && (reaches !== null || added.kept[0]![1] === added.kept[1]![0]);
        return out;
    }
    return file;
}
/* More of them, for a while: LAYOUTS=200000 bunx vitest run src/lib/images/blank-location.test.ts */
const LAYOUTS = Number(process.env.LAYOUTS ?? 1500);
/* Found by more: each failed without a rule nothing else needed. */
const FOUND = [67689];
test(`${LAYOUTS} files laid out in odd ways lose their places and nothing else`, async () => {
    let [blankedOdd, plain] = [0, 0];
    for (const index of [...FOUND, ...Array(LAYOUTS).keys()]) {
        const { bytes, places, kept, odd, stays } = layouts(Math.imul(index, 0x9e3779b1))();
        expect(await hasLocation(bytes), `${index}`).toBe(true);
        const blanked = await blankLocation(bytes);
        if (!odd) {
            plain++;
            expect(blanked, `${index}: an ordinary one`).not.toBeNull();
        }
        if (stays) expect(blanked, `${index}: one in pieces`).toBeNull();
        if (!blanked) continue;
        if (odd) blankedOdd++;
        const [was, now] = [Buffer.from(bytes), Buffer.from(blanked)];
        expect(now.length).toBe(was.length);
        for (const place of places) expect(now.includes(place), `${index}: a place`).toBe(false);
        for (const span of kept)
            expect(
                now.subarray(...span).equals(was.subarray(...span)),
                `${index}: ${span.join('-')}`,
            ).toBe(true);
    }
    // Neither all the ordinary kind nor all refused.
    expect(plain).toBeGreaterThan(LAYOUTS / 10);
    expect(blankedOdd).toBeGreaterThan(LAYOUTS / 100);
}, 600_000);
