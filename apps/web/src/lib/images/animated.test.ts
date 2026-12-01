import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { isAnimated } from './animated';

/*
 * Cleaning keeps one frame, so a moving image must be told from a still one by its bytes alone
 * (docs/editing-design.md, "As built: cleaned share copies"). The fixtures are real files (made by
 * e2e/fixtures/images/convert/make_animated.py and make.py), two frames each for the moving ones.
 */

const fixture = (name: string) =>
    new Uint8Array(
        readFileSync(join(__dirname, '../../../../../e2e/fixtures/images/convert', name)),
    );

test.each(['animated.webp', 'animated.png', 'animated.gif'])('%s moves', (name) => {
    expect(isAnimated(fixture(name))).toBe(true);
});

test.each(['still.webp', 'quadrants.jpg', 'wide.png', 'transparent.png', 'quadrants.heic'])(
    '%s is still',
    (name) => {
        expect(isAnimated(fixture(name))).toBe(false);
    },
);

test('a HEIF image sequence moves, by its brands', () => {
    const ftyp = (major: string, ...compatible: string[]) => {
        const brands = [major, '\0\0\0\0', ...compatible].join('');
        const box = new Uint8Array(8 + brands.length);
        new DataView(box.buffer).setUint32(0, box.length);
        // ASCII only: one byte a character.
        const ascii = (text: string) =>
            Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
        box.set(ascii('ftyp'), 4);
        box.set(ascii(brands), 8);
        return box;
    };
    expect(isAnimated(ftyp('msf1', 'heic', 'mif1'))).toBe(true);
    expect(isAnimated(ftyp('heic', 'mif1', 'hevs'))).toBe(true);
    expect(isAnimated(ftyp('heic', 'mif1', 'heic'))).toBe(false);
});
