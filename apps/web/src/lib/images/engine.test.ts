// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import Vips from 'wasm-vips';
import { beforeAll, describe, expect, it } from 'vitest';
import {
    HEAP_CAP_BYTES,
    heapBytes,
    ImageRefused,
    openBytes,
    openPixels,
    sniffImage,
    startVips,
    type ImageFormat,
    type Vips as VipsModule,
} from './engine';
import { imageSize } from '@/lib/images-pdf/dimensions';
import { heifExtras } from './heif';

/*
 * The image module over the real WebAssembly (the same vips.wasm the worker runs, through its Node
 * glue): what a person converting a photo would notice. The fixtures are four coloured quadrants
 * (e2e/fixtures/images/convert/make.py), so which way up an output is shows in its corners.
 */

const FIXTURES = join(__dirname, '../../../../../e2e/fixtures/images/convert');
const fixture = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
const MAX = 100_000_000;

// The quadrants as stored: top-left, top-right, bottom-left, bottom-right.
const RED = [230, 20, 20];
const GREEN = [20, 200, 20];
const BLUE = [20, 20, 230];
const YELLOW = [240, 240, 20];

// The same vips.wasm the worker compiles, started the way it starts it.
const WASM = new WebAssembly.Module(
    readFileSync(createRequire(import.meta.url).resolve('wasm-vips/vips.wasm')),
);

let vips: VipsModule;
beforeAll(async () => {
    vips = await startVips(Vips, WASM);
});

function decode(bytes: Uint8Array) {
    const image = vips.Image.newFromBuffer(bytes);
    return {
        image,
        pixel(x: number, y: number) {
            return image.getpoint(x, y).slice(0, 3);
        },
        field(name: string) {
            return image.getTypeof(name) ? image.getString(name) : null;
        },
        int(name: string) {
            return image.getTypeof(name) ? image.getInt(name) : null;
        },
        has(name: string) {
            return image.getTypeof(name) !== 0;
        },
    };
}

function near(actual: number[], expected: number[], tolerance = 24) {
    expect(actual.length).toBe(3);
    actual.forEach((value, i) =>
        expect(Math.abs(value - expected[i]!)).toBeLessThanOrEqual(tolerance),
    );
}

function convert(
    name: string,
    format: ImageFormat,
    options: { strip?: boolean; resize?: { width: number; height: number } } = {},
) {
    const image = openBytes(vips, fixture(name), MAX);
    try {
        if (options.resize) image.apply([{ op: 'resize', ...options.resize }]);
        return image.encode({ format, metadata: options.strip ? 'profile-only' : 'keep' });
    } finally {
        image.close();
    }
}

const ascii = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(text);

describe('the image module', () => {
    it('turns a photo upright and says so in its EXIF', () => {
        // Stored 64 x 48 with orientation 6: upright it is 48 x 64, the stored bottom-left in the top-left.
        const out = decode(convert('quadrants.jpg', 'jpeg'));
        expect([out.image.width, out.image.height]).toEqual([48, 64]);
        near(out.pixel(4, 4), BLUE);
        near(out.pixel(43, 4), RED);
        near(out.pixel(4, 59), YELLOW);
        near(out.pixel(43, 59), GREEN);
        // A viewer that turns by the tag again would show it sideways.
        expect(out.int('orientation')).toBe(1);
    });

    it.each(['jpeg', 'png', 'webp'] as const)(
        'writes %s, upright, whatever the source',
        (format) => {
            const bytes = convert('quadrants.jpg', format);
            expect(sniffImage(bytes)).toBe(format);
            const out = decode(bytes);
            expect([out.image.width, out.image.height]).toEqual([48, 64]);
            near(out.pixel(4, 4), BLUE);
        },
    );

    it('keeps location and camera details unless asked, and the colour profile always', () => {
        const source = decode(fixture('quadrants.jpg'));
        const profile = source.image.getBlob('icc-profile-data');
        expect(profile.byteLength).toBeGreaterThan(128);

        const kept = convert('quadrants.jpg', 'jpeg');
        expect(ascii(kept, 'HushCanaryCam')).toBe(true);
        const keptOut = decode(kept);
        expect(keptOut.field('exif-ifd3-GPSLatitude')).toMatch(/^51\/1 30\/1 /);
        expect(
            Buffer.from(keptOut.image.getBlob('icc-profile-data')).equals(Buffer.from(profile)),
        ).toBe(true);

        for (const format of ['jpeg', 'png', 'webp'] as const) {
            const stripped = convert('quadrants.jpg', format, { strip: true });
            expect(ascii(stripped, 'HushCanaryCam')).toBe(false);
            const out = decode(stripped);
            expect(out.has('exif-data')).toBe(false);
            expect(out.has('exif-ifd3-GPSLatitude')).toBe(false);
            expect(
                Buffer.from(out.image.getBlob('icc-profile-data')).equals(Buffer.from(profile)),
            ).toBe(true);
        }
    });

    it('keeps the GPS in PNG and WebP too when not asked to remove it', () => {
        for (const format of ['png', 'webp'] as const) {
            const out = decode(convert('quadrants.jpg', format));
            expect(out.field('exif-ifd3-GPSLatitude')).toMatch(/^51\/1 30\/1 /);
        }
    });

    it('resizes to the size asked, the corners where they were', () => {
        const out = decode(convert('quadrants.jpg', 'jpeg', { resize: { width: 24, height: 32 } }));
        expect([out.image.width, out.image.height]).toEqual([24, 32]);
        near(out.pixel(2, 2), BLUE);
        near(out.pixel(21, 29), GREEN);
    });

    it.each([null, { width: 24, height: 32 }])(
        'makes an upright sRGB thumbnail within its bytes, resized (%o) or not',
        (resize) => {
            const image = openBytes(vips, fixture('quadrants.jpg'), MAX);
            let thumbnail: Uint8Array | null;
            try {
                if (resize) image.apply([{ op: 'resize', ...resize }]);
                image.encode({ format: 'jpeg', metadata: 'keep' });
                thumbnail = image.thumbnail(16, 4096);
            } finally {
                image.close();
            }
            expect(thumbnail && sniffImage(thumbnail)).toBe('webp');
            expect(thumbnail!.byteLength).toBeLessThanOrEqual(4096);
            const out = decode(thumbnail!);
            expect([out.image.width, out.image.height]).toEqual([12, 16]);
            near(out.pixel(1, 1), BLUE, 40);
            // Nothing of the photo's details rides along in a thumbnail.
            expect(ascii(thumbnail!, 'HushCanaryCam')).toBe(false);
            expect(out.has('icc-profile-data')).toBe(false);
            // Drawn in sRGB: Display P3's red (230, 20, 20) is past sRGB's, so green and blue fall to the floor.
            const [, green, blue] = out.pixel(10, 1);
            expect(green! + blue!).toBeLessThan(16);
        },
    );

    it('tells its progress while it encodes, so the watchdog hears of a long one', () => {
        const heard: number[] = [];
        const image = openBytes(vips, fixture('wide.png'), MAX);
        try {
            image.encode({ format: 'webp', metadata: 'keep' }, (fraction) => heard.push(fraction));
        } finally {
            image.close();
        }
        expect(heard.length).toBeGreaterThan(0);
        expect(heard.at(-1)).toBe(1);
        expect(heard.every((fraction, i) => fraction >= (heard[i - 1] ?? 0))).toBe(true);
    });

    it('keeps a JPEG source’s chroma subsampling', () => {
        expect(decode(convert('quadrants.jpg', 'jpeg')).field('jpeg-chroma-subsample')).toMatch(
            /^4:4:4/,
        );
        expect(decode(convert('quadrants-420.jpg', 'jpeg')).field('jpeg-chroma-subsample')).toMatch(
            /^4:2:0/,
        );
        // libvips writes 4:2:0 or 4:4:4: a 4:2:2 source keeps all its chroma rather than losing half its rows.
        expect(decode(convert('quadrants-422.jpg', 'jpeg')).field('jpeg-chroma-subsample')).toMatch(
            /^4:4:4/,
        );
    });

    it('puts a transparent image on white for JPEG and keeps its transparency otherwise', () => {
        const jpeg = decode(convert('transparent.png', 'jpeg'));
        expect(jpeg.image.bands).toBe(3);
        near(jpeg.pixel(4, 16), [255, 255, 255], 4);
        near(jpeg.pixel(28, 16), BLUE);
        for (const format of ['png', 'webp'] as const) {
            const out = decode(convert('transparent.png', format));
            expect(out.image.hasAlpha()).toBe(true);
            expect(out.image.getpoint(4, 16)[3]).toBe(0);
            expect(out.image.getpoint(28, 16)[3]).toBe(255);
        }
    });

    it('makes a thumbnail that shows no more than the result: no larger, and on white when it is', () => {
        // 300 x 200 made 30 x 20: its thumbnail is no larger than the file it stands for.
        const wide = openBytes(vips, fixture('wide.png'), MAX);
        let small: Uint8Array | null;
        try {
            wide.apply([{ op: 'resize', width: 30, height: 20 }]);
            wide.encode({ format: 'png', metadata: 'keep' });
            small = wide.thumbnail(512, 65_536);
        } finally {
            wide.close();
        }
        const shown = decode(small!);
        expect([shown.image.width, shown.image.height]).toEqual([30, 20]);
        // A JPEG put on white has a thumbnail on white, not the transparency it no longer has.
        const clear = openBytes(vips, fixture('transparent.png'), MAX);
        let flat: Uint8Array | null;
        try {
            clear.encode({ format: 'jpeg', metadata: 'keep' });
            flat = clear.thumbnail(512, 65_536);
        } finally {
            clear.close();
        }
        const thumb = decode(flat!);
        expect(thumb.image.hasAlpha()).toBe(false);
        near(thumb.pixel(4, 16), [255, 255, 255], 6);
    });

    it('puts 16-bit transparency on white too, not on near-black', () => {
        // A 16-bit RGBA PNG, transparent all over, as a scanner or an editor saves one.
        const clear = vips.Image.black(16, 16, { bands: 4 })
            .cast('ushort')
            .copy({ interpretation: 'rgb16' });
        const png = clear.writeToBuffer('.png');
        clear.delete();
        const image = openBytes(vips, png, MAX);
        let jpeg: Uint8Array;
        try {
            jpeg = image.encode({ format: 'jpeg', metadata: 'keep' });
        } finally {
            image.close();
        }
        near(decode(jpeg).pixel(8, 8), [255, 255, 255], 4);
    });

    it.each(['bomb.png', 'bomb.jpg'])(
        'refuses %s by its header, before decoding 400 megapixels',
        (name) => {
            const started = performance.now();
            expect(() => openBytes(vips, fixture(name), MAX)).toThrow(
                expect.objectContaining({ reason: 'too-many-pixels' }),
            );
            // Decoding would allocate over a gigabyte and take far longer.
            expect(performance.now() - started).toBeLessThan(1_000);
        },
    );

    it('refuses an image that is damaged, and a file that is no image', () => {
        expect(() => {
            const image = openBytes(vips, fixture('damaged.jpg'), MAX);
            image.encode({ format: 'png', metadata: 'keep' });
        }).toThrow(ImageRefused);
        expect(() => openBytes(vips, new TextEncoder().encode('just text'), MAX)).toThrow(
            ImageRefused,
        );
    });

    it('holds the pixel cap it is given', () => {
        // 64 x 48 is 3,072 pixels: allowed at that, refused one below.
        openBytes(vips, fixture('quadrants.jpg'), 3_072).close();
        expect(() => openBytes(vips, fixture('quadrants.jpg'), 3_071)).toThrow(
            expect.objectContaining({ reason: 'too-many-pixels' }),
        );
    });
});

describe('operations for the editor', () => {
    function edited(operations: Parameters<ReturnType<typeof openBytes>['apply']>[0]) {
        const image = openBytes(vips, fixture('quadrants-420.jpg'), MAX);
        try {
            image.apply(operations);
            return decode(image.encode({ format: 'png', metadata: 'keep' }));
        } finally {
            image.close();
        }
    }

    it('crops to the box asked', () => {
        const out = edited([{ op: 'crop', left: 32, top: 24, width: 32, height: 24 }]);
        expect([out.image.width, out.image.height]).toEqual([32, 24]);
        near(out.pixel(2, 2), YELLOW);
        near(out.pixel(29, 21), YELLOW);
    });

    it('turns clockwise by quarter turns, and flips', () => {
        const turned = edited([{ op: 'rotate', turns: 1 }]);
        expect([turned.image.width, turned.image.height]).toEqual([48, 64]);
        near(turned.pixel(4, 4), BLUE);
        const half = edited([{ op: 'rotate', turns: 2 }]);
        near(half.pixel(4, 4), YELLOW);
        const flipped = edited([{ op: 'flip', direction: 'horizontal' }]);
        near(flipped.pixel(4, 4), GREEN);
        const upsideDown = edited([{ op: 'flip', direction: 'vertical' }]);
        near(upsideDown.pixel(4, 4), BLUE);
    });

    it('draws an opaque box over the image, and nothing under a transparent part', () => {
        const box = new Uint8Array(8 * 8 * 4);
        for (let i = 0; i < 64; i++) box.set(i < 32 ? [0, 0, 0, 255] : [0, 0, 0, 0], i * 4);
        const out = edited([
            {
                op: 'composite',
                overlay: { data: box, width: 8, height: 8, bands: 4, icc: null, exif: null },
                left: 2,
                top: 2,
            },
        ]);
        // The top four rows of the box are black; the bottom four let the red through.
        near(out.pixel(4, 3), [0, 0, 0], 4);
        near(out.pixel(4, 8), RED);
    });
});

describe('pixels the browser decoded', () => {
    it('come out with the profile and Exif the file carried, upright as drawn', () => {
        const heic = fixture('quadrants.heic');
        const extras = heifExtras(heic);
        expect(extras.wide).toBe(true);
        expect(extras.exif && Buffer.from(extras.exif).subarray(0, 6).toString('latin1')).toBe(
            'Exif\0\0',
        );
        // As WebKit hands them over, drawn upright: 48 x 64, blue top-left.
        const width = 48;
        const height = 64;
        const data = new Uint8Array(width * height * 3);
        for (let y = 0; y < height; y++)
            for (let x = 0; x < width; x++)
                data.set(
                    y < 32 ? (x < 24 ? BLUE : RED) : x < 24 ? YELLOW : GREEN,
                    (y * width + x) * 3,
                );
        const image = openPixels(
            vips,
            { data, width, height, bands: 3, icc: extras.icc, exif: extras.exif },
            'heif',
            MAX,
        );
        let bytes: Uint8Array;
        try {
            bytes = image.encode({ format: 'jpeg', metadata: 'keep' });
        } finally {
            image.close();
        }
        const out = decode(bytes);
        expect([out.image.width, out.image.height]).toEqual([48, 64]);
        near(out.pixel(4, 4), BLUE);
        expect(out.int('orientation')).toBe(1);
        expect(ascii(bytes, 'HushCanaryCam')).toBe(true);
        expect(out.field('exif-ifd3-GPSLatitude')).toMatch(/^51\/1 30\/1 /);
        expect(
            Buffer.from(out.image.getBlob('icc-profile-data')).equals(Buffer.from(extras.icc!)),
        ).toBe(true);
        // HEIC is 4:2:0; so is the JPEG made from it.
        expect(out.field('jpeg-chroma-subsample')).toMatch(/^4:2:0/);
    });
});

describe('the heap', () => {
    /*
     * A phone's 48-megapixel photo (8064 x 6048), made here: gradients under sensor-like noise, so
     * it compresses as a photo does (a smooth picture's encoders hold far less, and would prove
     * nothing). Each conversion runs in a module of its own, as a run's worker starts one, and
     * either fits under the heap's cap or is refused in words before decoding, the module still
     * converting afterwards. The old engine copied the file into the heap three times over and
     * gathered the output there: a PNG of this ended the module.
     */
    const WIDTH = 8064;
    const HEIGHT = 6048;
    let photo: Uint8Array;
    beforeAll(async () => {
        const maker = await startVips(Vips, WASM);
        const xy = maker.Image.xyz(WIDTH, HEIGHT);
        const [x, y] = [xy.extractBand(0), xy.extractBand(1)];
        const grain = () => maker.Image.gaussnoise(WIDTH, HEIGHT, { sigma: 10, mean: 0 });
        const rgb = maker.Image.bandjoin([
            x.linear(255 / WIDTH, 0).add(grain()),
            y.linear(255 / HEIGHT, 0).add(grain()),
            x
                .add(y)
                .linear(255 / (WIDTH + HEIGHT), 0)
                .add(grain()),
        ]).cast('uchar');
        photo = rgb.writeToBuffer('.jpg', { Q: 92 });
    }, 120_000);

    it('stops the encoder at the result limit rather than holding all of a result past it', async () => {
        // The 48 MP photo as PNG is about 136 MB: held to 64 MiB here (256 MiB in a run), it is refused while written.
        const fresh = await startVips(Vips, WASM);
        const image = openBytes(fresh, photo, MAX);
        try {
            expect(() =>
                image.encode({ format: 'png', metadata: 'keep', maxBytes: 64 * 1024 * 1024 }),
            ).toThrow(expect.objectContaining({ reason: 'too-large' }));
        } finally {
            image.close();
        }
        const after = openBytes(fresh, fixture('quadrants-420.jpg'), MAX);
        try {
            expect(after.encode({ format: 'png', metadata: 'keep' }).byteLength).toBeGreaterThan(0);
        } finally {
            after.close();
        }
    }, 120_000);

    it.each([
        ['jpeg', null, 'fits'],
        ['png', null, 'fits'],
        ['webp', 2048, 'fits'],
        ['webp', null, 'too-much-memory'],
    ] as const)(
        'converts 48 megapixels to %s at %s, or refuses it: %s',
        async (format, longest, expected) => {
            const fresh = await startVips(Vips, WASM);
            const started = performance.now();
            const image = openBytes(fresh, photo, MAX);
            let made: Uint8Array | null = null;
            let refused: string | null = null;
            try {
                if (longest) image.apply([{ op: 'resize', width: longest, height: 1536 }]);
                made = image.encode({ format, metadata: 'keep' });
                image.thumbnail(512, 65_536);
            } catch (error) {
                if (!(error instanceof ImageRefused)) throw error;
                refused = error.reason;
            } finally {
                image.close();
            }
            expect(heapBytes(fresh)).toBeLessThanOrEqual(HEAP_CAP_BYTES);
            if (expected === 'fits') {
                expect(refused).toBeNull();
                // Read by its header here: decoding 136 MB of PNG back is a test of the reader, not this.
                expect(imageSize(made!)).toEqual(
                    longest ? { width: 2048, height: 1536 } : { width: WIDTH, height: HEIGHT },
                );
                expect(sniffImage(made!)).toBe(format);
            } else {
                expect(refused).toBe(expected);
                // Planned, not tried: refused before a pixel was decoded.
                expect(performance.now() - started).toBeLessThan(1_000);
            }
            // And the module goes on converting.
            const after = openBytes(fresh, fixture('quadrants-420.jpg'), MAX);
            try {
                expect(
                    after.encode({ format: 'png', metadata: 'keep' }).byteLength,
                ).toBeGreaterThan(0);
            } finally {
                after.close();
            }
        },
        120_000,
    );
});
