import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { isAnimated, isMotionPhoto } from './animated';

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

test('a HEIF file claiming more brands than any image has is refused, not walked', () => {
    expect(isAnimated(ftyp('heic', ...Array<string>(64).fill('mif1')))).toBe(false);
    expect(isAnimated(ftyp('heic', ...Array<string>(65).fill('mif1')))).toBe(true);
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
