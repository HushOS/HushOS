import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { isAnimated } from './animation';
import { isMotionPhoto } from './motion';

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

// ASCII only: one byte a character.
const ascii = (text: string) => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
const box = (type: string, body: number[]) => {
    const made = new Uint8Array(8 + body.length);
    new DataView(made.buffer).setUint32(0, made.length);
    made.set(ascii(type), 4);
    made.set(body, 8);
    return made;
};
const ftyp = (major: string, ...compatible: string[]) =>
    box('ftyp', ascii([major, '\0\0\0\0', ...compatible].join('')));

test('a HEIF image sequence moves, by its brands', () => {
    expect(isAnimated(ftyp('msf1', 'heic', 'mif1'))).toBe(true);
    expect(isAnimated(ftyp('heic', 'mif1', 'hevs'))).toBe(true);
    expect(isAnimated(ftyp('heic', 'mif1', 'heic'))).toBe(false);
});

/*
 * A motion photo (made by e2e/fixtures/images/convert/make_motion.py from quadrants.jpg) is a JPEG
 * with a short video after the picture: cleaning would keep the picture and lose the video.
 */
test.each(['motion-google.jpg', 'motion-microvideo.jpg', 'motion-samsung.jpg'])(
    '%s carries a video',
    (name) => {
        expect(isMotionPhoto(fixture(name))).toBe(true);
    },
);

test.each(['motion-off.jpg', 'quadrants.jpg', 'quadrants.heic', 'still.webp', 'wide.png'])(
    '%s is a still',
    (name) => {
        expect(isMotionPhoto(fixture(name))).toBe(false);
    },
);

test('a HEIF motion photo carries its video in an mpvd box', () => {
    const still = ftyp('heic', 'mif1', 'heic');
    const video = box('mpvd', [0, 0, 0, 0]);
    const joined = new Uint8Array(still.length + video.length);
    joined.set(still);
    joined.set(video, still.length);
    expect(isMotionPhoto(joined)).toBe(true);
    expect(isMotionPhoto(still)).toBe(false);
});

test('a HEIF brand list longer than the part read is refused, never taken for a still', () => {
    // A sequence brand past the first 256 bytes of the box would go unseen: the check answers yes.
    expect(isAnimated(ftyp('heic', ...Array<string>(60).fill('mif1')))).toBe(false);
    expect(isAnimated(ftyp('heic', ...Array<string>(70).fill('mif1'), 'msf1'))).toBe(true);
});

test('a HEIF ftyp box with a 64-bit size is read as one, and refused when its size can’t be told', () => {
    // size 1, then the real size in 64 bits after the type: the brands start 16 bytes in.
    const wide = (high: number, low: number, ...brands: string[]) => {
        const body = ascii(['heic', '\0\0\0\0', ...brands].join(''));
        const made = new Uint8Array(16 + body.length);
        const view = new DataView(made.buffer);
        view.setUint32(0, 1);
        made.set(ascii('ftyp'), 4);
        view.setUint32(8, high);
        view.setUint32(12, low);
        made.set(body, 16);
        return made;
    };
    expect(isAnimated(wide(0, 16 + 4 * 4, 'mif1', 'msf1'))).toBe(true);
    expect(isAnimated(wide(0, 16 + 4 * 3, 'mif1'))).toBe(false);
    // Too large to hold, or cut short before its size: can't be told, refused.
    expect(isAnimated(wide(0x00400000, 0, 'mif1'))).toBe(true);
    expect(isAnimated(wide(0, 16 + 4 * 3, 'mif1').subarray(0, 12))).toBe(true);
});
