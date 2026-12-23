import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAnimated } from './animation';
import { iptcPlace, photoshopIptcPlace, pngUnreadMetadata } from './location';
import { hasLocation } from './photo-info';

/*
 * What an edit asks before it saves a version over a shared photo (a place in the metadata it
 * drops) and what it refuses to edit at all (an animation it would flatten to one frame), against
 * the table e2e/fixtures/images/edit/make.py writes; the core holds `image_has_location` to the
 * same `locations` rows (image_edit/tests.rs), and differential.ts --target location fuzzes the two.
 */

const EDIT = join(__dirname, '../../../../../e2e/fixtures/images/edit');
const table = JSON.parse(readFileSync(join(EDIT, 'edit.json'), 'utf8')) as {
    locations: { file: string; location: boolean }[];
    animated: { file: string; animated: boolean }[];
};
const file = (name: string) => new Uint8Array(readFileSync(join(EDIT, name)));

describe('a place in the metadata an edit drops', () => {
    for (const row of table.locations)
        it(`${row.file}: ${row.location ? 'a place' : 'none'}`, async () => {
            expect(await hasLocation(file(row.file))).toBe(row.location);
        });

    it('stops at bounds rather than reading past them', () => {
        const block = new Uint8Array([
            ...new TextEncoder().encode('8BIM'),
            4,
            4,
            0,
            0,
            255,
            255,
            255,
            255,
        ]);
        expect(photoshopIptcPlace(block)).toBe(false);
        expect(iptcPlace(new Uint8Array([0x1c, 2, 0x5a, 0xff]))).toBe(false);
        // An extended dataset can't be read, so it is taken to name a place.
        expect(iptcPlace(new Uint8Array([0x1c, 2, 0x78, 0x80, 4, 0, 0, 0, 1, 0x78]))).toBe(true);
        const png = new Uint8Array([
            0x89,
            0x50,
            0x4e,
            0x47,
            0x0d,
            0x0a,
            0x1a,
            0x0a,
            255,
            255,
            255,
            255,
            ...new TextEncoder().encode('tEXtRaw profile type exif'),
        ]);
        expect(pngUnreadMetadata(png)).toBe(false);
    });
});

describe('an animation an edit would flatten', () => {
    for (const row of table.animated)
        it(`${row.file}: ${row.animated ? 'animated' : 'a still'}`, () => {
            expect(isAnimated(file(row.file))).toBe(row.animated);
        });
});
