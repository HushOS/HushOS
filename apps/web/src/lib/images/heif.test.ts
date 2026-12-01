import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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

    it('reads nothing outside the file or its idat when an extent points past them', () => {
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
        const u32 = (n: number) =>
            Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
        // An Exif item (id 2) of 20 bytes at `offset` in the file (construction method 0).
        const heif = (offset: number, extra = 0) => {
            const tiff = Buffer.concat([
                u32(0),
                Buffer.from('MM\0*\0\0\0\x08HushCanaryCamXX', 'latin1'),
            ]);
            const meta = box(
                'meta',
                full(0),
                box('pitm', full(0, u16(1))),
                box(
                    'iinf',
                    full(0, u16(1)),
                    box('infe', full(2, u16(2), u16(0), Buffer.from('Exif'))),
                ),
                box(
                    'iloc',
                    full(
                        1,
                        Buffer.from([0x44, 0x00]),
                        u16(1),
                        u16(2),
                        u16(0),
                        u16(0),
                        u16(1),
                        u32(offset),
                        u32(tiff.length + extra),
                    ),
                ),
            );
            const head = Buffer.concat([box('ftyp', Buffer.from('heic\0\0\0\0heic')), meta]);
            return { bytes: new Uint8Array(Buffer.concat([head, tiff])), at: head.length };
        };
        const good = heif(0);
        const placed = heif(good.at);
        expect(Buffer.from(heifExtras(placed.bytes).exif!).includes('HushCanaryCam')).toBe(true);
        // One byte longer than what is there: the item's last byte would be past the end of the file.
        expect(heifExtras(heif(good.at, 1).bytes).exif).toBeNull();
        expect(heifExtras(heif(0xfffffff0).bytes).exif).toBeNull();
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
