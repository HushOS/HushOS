// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addExif, editExif } from './details';

/*
 * The EXIF an edited photo keeps, against details.json: worked out by make_details.py from the tags
 * it wrote into each photo, and held by the core's twin (image_details.rs) to the same bytes. What a
 * person would notice: a date or a place lost or changed, a picture of the photo before the edit
 * left in it, or a block made to be read two ways taken apart into something.
 */

const EDIT = join(__dirname, '../../../../../e2e/fixtures/images/edit');
const fixture = (name: string) => new Uint8Array(readFileSync(join(EDIT, name)));
const table = JSON.parse(readFileSync(join(EDIT, 'details/details.json'), 'utf8')) as {
    files: { file: string; width: number; height: number; exif: string | null }[];
    blocks: {
        name: string;
        tiff: string;
        repeat?: number;
        png?: boolean;
        exif: string | null;
    }[];
    added: { file: string; exif: string; sha256: string }[];
};

const hex = (bytes: Uint8Array | null) => bytes && Buffer.from(bytes).toString('hex');

/* A block in the smallest file its reader takes it from. */
function wrapped(tiff: Buffer, png = false) {
    const length = Buffer.alloc(4);
    if (png) {
        length.writeUInt32BE(tiff.length);
        const signature = Buffer.from('\x89PNG\r\n\x1a\n', 'latin1');
        return Buffer.concat([signature, length, Buffer.from('eXIf'), tiff, Buffer.alloc(4)]);
    }
    length.writeUInt16BE(0xffe1);
    length.writeUInt16BE(tiff.length + 8, 2);
    return Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        length,
        Buffer.from('Exif\0\0'),
        tiff,
        Buffer.from([0xff, 0xd9]),
    ]);
}

describe('the photo details an edit keeps (the core holds the same: image_details.rs)', () => {
    it.each(table.files)('exactly the listed tags of $file', ({ file, width, height, exif }) => {
        expect(hex(editExif(fixture(file), width, height))).toBe(exif);
    });

    it.each(table.blocks)('$name', ({ tiff, repeat, png, exif }) => {
        const block = Buffer.concat([Buffer.from(tiff, 'hex'), Buffer.alloc(repeat ?? 0)]);
        expect(hex(editExif(new Uint8Array(wrapped(block, png)), 40, 30))).toBe(exif);
    });

    it.each(table.added)('put into $file as the core puts it', ({ file, exif, sha256 }) => {
        const made = addExif(fixture(file), new Uint8Array(Buffer.from(exif, 'hex')))!;
        expect(createHash('sha256').update(made).digest('hex')).toBe(sha256);
    });
});
