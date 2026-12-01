import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { imageSize } from '@/lib/images-pdf/dimensions';
import { describesDisplayP3, heifExtras } from './heif';

/*
 * The colour profile and Exif of a HEIC made by Apple's own encoder (sips, as an iPhone's), and a
 * hostile file's: the walk stays inside the file and its boxes, and a damaged one gives nothing
 * rather than a crash or a read past the end.
 */

const heic = new Uint8Array(
    readFileSync(join(__dirname, '../../../../../e2e/fixtures/images/convert/quadrants.heic')),
);
const ascii = (bytes: Uint8Array | null, text: string) =>
    Boolean(bytes && Buffer.from(bytes).includes(text));

const box = (type: string, ...parts: Uint8Array[]) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
};
const full = (version: number, ...parts: Uint8Array[]) =>
    Buffer.concat([Buffer.from([version, 0, 0, 0]), ...parts]);
const u16 = (n: number) => Buffer.from([n >> 8, n & 255]);
const u32 = (n: number) => Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const tiff = (text: string) =>
    Buffer.concat([u32(0), Buffer.from(`MM\0*\0\0\0\x08${text}`, 'latin1')]);

/*
 * A HEIF whose primary item is 1, with Exif items each described (`cdsc`) as another item's,
 * stored in the file after the boxes. `extra` lengthens the last item's extent past its bytes.
 */
function heifWith(items: { id: number; describes: number; text: string }[], extra = 0) {
    const payloads = items.map((item) => tiff(item.text));
    const build = (at: number) => {
        let offset = at;
        const locations = items.map((item, i) => {
            const here = offset;
            offset += payloads[i]!.length;
            const length = payloads[i]!.length + (i === items.length - 1 ? extra : 0);
            return Buffer.concat([u16(item.id), u16(0), u16(0), u16(1), u32(here), u32(length)]);
        });
        const meta = box(
            'meta',
            full(0),
            box('pitm', full(0, u16(1))),
            box(
                'iinf',
                full(0, u16(items.length)),
                ...items.map((item) =>
                    box('infe', full(2, u16(item.id), u16(0), Buffer.from('Exif'))),
                ),
            ),
            box(
                'iref',
                full(0),
                ...items.map((item) => box('cdsc', u16(item.id), u16(1), u16(item.describes))),
            ),
            box('iloc', full(1, Buffer.from([0x44, 0x00]), u16(items.length), ...locations)),
        );
        return Buffer.concat([box('ftyp', Buffer.from('heic\0\0\0\0heic')), meta]);
    };
    const head = build(0).length;
    return new Uint8Array(Buffer.concat([build(head), ...payloads]));
}

describe('HEIF extras', () => {
    it('finds the Display P3 profile and the Exif block, GPS and camera included', () => {
        const extras = heifExtras(heic);
        expect(extras.wide).toBe(true);
        expect(extras.icc && describesDisplayP3(extras.icc)).toBe(true);
        expect(Buffer.from(extras.exif!).subarray(0, 6).toString('latin1')).toBe('Exif\0\0');
        expect(['II', 'MM']).toContain(Buffer.from(extras.exif!).subarray(6, 8).toString('latin1'));
        expect(ascii(extras.exif, 'HushCanaryCam')).toBe(true);
    });

    it('gives nothing for every cut of the file, never a throw or bytes from past the cut', () => {
        for (let length = 0; length < heic.length; length += 7) {
            const cut = heic.slice(0, length);
            const extras = heifExtras(cut);
            for (const block of [extras.icc, extras.exif])
                if (block)
                    expect(
                        Buffer.from(heic.subarray(0, length)).includes(
                            Buffer.from(block.subarray(6, 40)),
                        ),
                    ).toBe(true);
        }
    });

    it('reads nothing outside the file when an extent points past it', () => {
        const placed = heifWith([{ id: 2, describes: 1, text: 'HushCanaryCamXX' }]);
        expect(Buffer.from(heifExtras(placed).exif!).includes('HushCanaryCam')).toBe(true);
        // One byte longer than what is there: the item's last byte would be past the end of the file.
        const longer = heifWith([{ id: 2, describes: 1, text: 'HushCanaryCamXX' }], 1);
        expect(heifExtras(longer).exif).toBeNull();
    });

    it('takes the primary image’s Exif, never another picture’s in the collection', () => {
        const collection = heifWith([
            { id: 2, describes: 5, text: 'OTHER-PHOTO' },
            { id: 3, describes: 1, text: 'PRIMARY-PHOTO' },
        ]);
        const exif = Buffer.from(heifExtras(collection).exif!);
        expect(exif.includes('PRIMARY-PHOTO')).toBe(true);
        expect(exif.includes('OTHER-PHOTO')).toBe(false);
    });

    it('gives up at once on a table of millions of empty extents', () => {
        const table = Buffer.concat(
            Array.from({ length: 4096 }, (_, item) =>
                Buffer.concat([u16(item + 10), u16(0), u16(0), u16(65_535)]),
            ),
        );
        const meta = box(
            'meta',
            full(0),
            box('pitm', full(0, u16(1))),
            box('iinf', full(0, u16(1)), box('infe', full(2, u16(2), u16(0), Buffer.from('Exif')))),
            box('iref', full(0), box('cdsc', u16(2), u16(1), u16(1))),
            box('iloc', full(1, Buffer.from([0x00, 0x00]), u16(4096), table)),
        );
        const heif = new Uint8Array(
            Buffer.concat([box('ftyp', Buffer.from('heic\0\0\0\0heic')), meta]),
        );
        const started = performance.now();
        expect(heifExtras(heif).exif).toBeNull();
        expect(performance.now() - started).toBeLessThan(300);
    });

    it('reads a HEIC’s size from its first part, cut inside the picture’s data', () => {
        // The dialog reads the first MiB; a phone photo's `mdat` runs far past it, its `meta` doesn't.
        const cut = heic.slice(0, 1_100);
        expect(imageSize(cut)).toEqual({ width: 64, height: 48 });
        // A cut inside `meta` itself still says nothing.
        expect(imageSize(heic.slice(0, 500))).toBeNull();
    });

    it('does not take an sRGB profile for Display P3', () => {
        const srgb = new Uint8Array(200);
        new DataView(srgb.buffer).setUint32(128, 1);
        new DataView(srgb.buffer).setUint32(132, 0x64657363);
        new DataView(srgb.buffer).setUint32(136, 144);
        new DataView(srgb.buffer).setUint32(140, 40);
        srgb.set(new TextEncoder().encode('desc....sRGB IEC61966-2.1'), 144);
        expect(describesDisplayP3(srgb)).toBe(false);
        srgb.set(new TextEncoder().encode('desc....Display P3       '), 144);
        expect(describesDisplayP3(srgb)).toBe(true);
    });
});
