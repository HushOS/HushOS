// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import Vips from 'wasm-vips';
import { beforeAll, describe, expect, it } from 'vitest';
import { EditRefused, engineOperations, onlyCrop } from './edit-apply';
import { listFits } from './edit-history';
import { reorderMark } from './edit-marks';
import {
    colourRgb,
    EDIT_MAX_OPERATIONS,
    EDIT_PRESETS,
    editedName,
    editSize,
    HIGHLIGHT_ALPHA,
    type EditedMark,
    type EditOp,
} from './edit-ops';
import { renderEdit } from './edit-render';
import type { TextDrawing } from './edit-draw';
import { snapCrop } from './edit-screen';
import {
    exifHasGps,
    ImageRefused,
    openBytes,
    openPixels,
    startVips,
    type Opened,
    type Vips as VipsModule,
} from './engine';
import { cropJpeg, jpegGrid, onGrid } from './jpeg-crop';
import type { ConvertFormat } from './limits';
import { exifBlock } from './location';
import { savedApart } from './edit-save';
import { isMotionPhoto } from './motion';

/*
 * The image editor's rules and its save, over the real WebAssembly (the vips.wasm the worker runs):
 * what a person editing a photo would notice. e2e/fixtures/images/edit/edit.json, worked out by its
 * make.py with Pillow, is the table every client is held to: the sizes a list of operations leaves,
 * the names a save takes, and the colour of points in each edited picture.
 */

const ROOT = join(__dirname, '../../../../../e2e/fixtures/images');
const fixture = (name: string) => new Uint8Array(readFileSync(join(ROOT, 'edit', name)));
const table = JSON.parse(readFileSync(join(ROOT, 'edit/edit.json'), 'utf8')) as {
    palette: { colours: { name: string; colour: number }[]; highlightAlpha: number };
    names: { source: string; kind: 'heic' | 'same'; mark: EditedMark; out: string | null }[];
    sizes: {
        width: number;
        height: number;
        ops: EditOp[];
        out: { width: number; height: number } | null;
    }[];
    pixels: {
        name: string;
        source: string;
        ops: EditOp[];
        out: { width: number; height: number };
        points: { x: number; y: number; rgb: number[]; alpha?: number }[];
        solid: {
            left: number;
            top: number;
            width: number;
            height: number;
            rgb: number[];
            /* A JPEG's: how far its encoding may leave each channel. */
            near?: number;
        }[];
    }[];
};
/* The photos with a picture of themselves in every place one hides, and what an edit keeps of them. */
const details = JSON.parse(readFileSync(join(ROOT, 'edit/details/details.json'), 'utf8')) as {
    markers: Record<string, string>;
    files: { file: string; width: number; height: number; exif: string | null }[];
};
const MAX = 100_000_000;
const THUMB = { edge: 512, maxBytes: 64 * 1024 };
const CANARIES = ['HushCanaryCam', 'HushCanaryModel'];

const WASM = new WebAssembly.Module(
    readFileSync(createRequire(import.meta.url).resolve('wasm-vips/vips.wasm')),
);

let vips: VipsModule;
beforeAll(async () => {
    vips = await startVips(Vips, WASM);
});

/*
 * A picture read back, its pixels copied out once: libvips's getpoint reads through a view of the
 * heap its glue took when it started, stale once the heap has grown, so a run of many reads after
 * a large image fails with a detached buffer.
 */
function decode(bytes: Uint8Array) {
    const image = vips.Image.newFromBuffer(bytes);
    const bands = image.bands;
    const data = new Uint8Array(image.writeToMemory() as Uint8Array);
    return {
        image,
        point: (x: number, y: number) =>
            Array.from(
                data.subarray((y * image.width + x) * bands, (y * image.width + x + 1) * bands),
            ),
        has: (name: string) => image.getTypeof(name) !== 0,
        profile: () =>
            image.getTypeof('icc-profile-data') ? image.getBlob('icc-profile-data') : null,
    };
}

const formatOf = (name: string): ConvertFormat =>
    name.endsWith('.png') ? 'png' : name.endsWith('.webp') ? 'webp' : 'jpeg';

function edit(
    source: Uint8Array,
    ops: EditOp[],
    format: ConvertFormat,
    {
        removeDetails = false,
        image = openBytes(vips, source, MAX),
        maxBytes,
        text,
    }: { removeDetails?: boolean; image?: Opened; maxBytes?: number; text?: TextDrawing } = {},
) {
    try {
        return renderEdit(
            vips,
            {
                image,
                bytes: image.kind === 'heif' ? null : source,
                exif: exifBlock(source),
                ops,
                removeDetails,
                format,
                maxPixels: MAX,
                thumbnail: THUMB,
                maxBytes,
            },
            text,
        );
    } finally {
        image.close();
    }
}

const contains = (bytes: Uint8Array, text: string) =>
    Buffer.from(bytes).includes(Buffer.from(text));

describe('the shared table (the core holds the same: image_edit.rs)', () => {
    it('leaves every list at the size the table says, and refuses the lists it refuses', () => {
        expect(table.sizes.length).toBeGreaterThanOrEqual(15);
        for (const row of table.sizes)
            expect(editSize(row.width, row.height, row.ops), JSON.stringify(row.ops)).toEqual(
                row.out,
            );
    });

    it('names a HEIC’s JPEG and a redacted or location-free copy as the table does', () => {
        for (const row of table.names)
            expect(editedName(row.source, row.kind === 'heic', row.mark), row.source).toBe(row.out);
    });

    it('draws in the table’s colours, the highlighter at its opacity', () => {
        expect(EDIT_PRESETS).toEqual(table.palette.colours);
        expect(colourRgb(0x7c5cbf)).toEqual([0x7c, 0x5c, 0xbf]);
        expect(HIGHLIGHT_ALPHA).toBe(table.palette.highlightAlpha);
    });

    it('refuses lists past their bounds, and anything that isn’t an operation', () => {
        const flips = (count: number) =>
            Array.from(
                { length: count },
                () => ({ op: 'flip', direction: 'horizontal' }) as EditOp,
            );
        expect(editSize(10, 10, flips(EDIT_MAX_OPERATIONS))).not.toBeNull();
        expect(editSize(10, 10, flips(EDIT_MAX_OPERATIONS + 1))).toBeNull();
        expect(editSize(10, 10, [{ op: 'erase' } as unknown as EditOp])).toBeNull();
        // A colour is 24 bits and a number: nothing that could carry an alpha, nor a word for CSS.
        expect(
            editSize(10, 10, [
                { op: 'redact', left: 0, top: 0, width: 2, height: 2, colour: 0x80_000000 },
            ]),
        ).toBeNull();
        // Fractions are not pixels.
        expect(
            editSize(10, 10, [{ op: 'crop', left: 0.5, top: 0, width: 2, height: 2 }]),
        ).toBeNull();
        // 500 characters, counted as characters: 500 emoji fit, 501 don't.
        const text = (body: string) =>
            [
                {
                    op: 'text',
                    x: 0,
                    y: 0,
                    text: body,
                    colour: 0xe53935,
                    size: 12,
                    angle: 0,
                    mirrored: false,
                },
            ] as EditOp[];
        expect(editSize(10, 10, text('😀'.repeat(500)))).not.toBeNull();
        expect(editSize(10, 10, text('😀'.repeat(501)))).toBeNull();
    });
});

describe('every pixel case, rendered at full resolution', () => {
    for (const row of table.pixels)
        it(row.name, () => {
            const source = new Uint8Array(readFileSync(join(ROOT, 'edit', row.source)));
            const format = formatOf(row.source);
            const { made, thumbnail } = edit(source, row.ops, format);
            const out = decode(made);
            expect([out.image.width, out.image.height]).toEqual([row.out.width, row.out.height]);
            const tolerance = format === 'png' ? 16 : 28;
            expect(row.points.length).toBeGreaterThan(0);
            for (const point of row.points) {
                const value = out.point(point.x, point.y);
                for (let band = 0; band < 3; band++)
                    expect(
                        Math.abs(value[band]! - point.rgb[band]!),
                        `${point.x},${point.y} band ${band}: ${JSON.stringify(value)} vs ${JSON.stringify(point.rgb)}`,
                    ).toBeLessThanOrEqual(tolerance);
                if (point.alpha !== undefined) expect(value[3]).toBe(point.alpha);
            }
            for (const box of row.solid) {
                // Every pixel of a redaction is its colour, alpha opaque: nothing of what was under it.
                for (let y = box.top; y < box.top + box.height; y++)
                    for (let x = box.left; x < box.left + box.width; x++) {
                        const value = out.point(x, y);
                        if (box.near)
                            for (let band = 0; band < 3; band++)
                                expect(
                                    Math.abs(value[band]! - box.rgb[band]!),
                                    `${x},${y}: ${value.join()}`,
                                ).toBeLessThanOrEqual(box.near);
                        else expect(value.slice(0, 3), `${x},${y}`).toEqual(box.rgb);
                        if (value.length === 4) expect(value[3]).toBe(255);
                    }
                // And in the thumbnail (a lossy WebP of the result), a pixel inside its edge.
                const small = decode(thumbnail!);
                const scale = small.image.width / row.out.width;
                for (let y = box.top + 2; y < box.top + box.height - 2; y++)
                    for (let x = box.left + 2; x < box.left + box.width - 2; x++) {
                        const value = small.point(Math.floor(x * scale), Math.floor(y * scale));
                        for (let band = 0; band < 3; band++)
                            expect(Math.abs(value[band]! - box.rgb[band]!)).toBeLessThanOrEqual(24);
                    }
            }
        });
});

describe('what a saved edit keeps', () => {
    it('drops the location and camera details when asked, and keeps the colour profile byte for byte', () => {
        const source = fixture('photo.jpg');
        expect(contains(source, 'HushCanaryCam')).toBe(true);
        const before = decode(source);
        expect(before.has('exif-data')).toBe(true);
        for (const [ops, format, input] of [
            [[{ op: 'rotate', turns: 1 }], 'jpeg', source],
            [[{ op: 'flip', direction: 'vertical' }], 'webp', fixture('photo.webp')],
        ] as const) {
            const { made } = edit(input, [...ops], format, { removeDetails: true });
            const out = decode(made);
            for (const field of ['exif-data', 'xmp-data', 'iptc-data'])
                expect(out.has(field), field).toBe(false);
            for (const canary of CANARIES) expect(contains(made, canary)).toBe(false);
            expect(exifHasGps(made)).toBe(false);
        }
        for (const removeDetails of [true, false]) {
            const { made } = edit(source, [{ op: 'rotate', turns: 1 }], 'jpeg', { removeDetails });
            const profile = decode(made).profile()!;
            expect(Buffer.from(profile).equals(Buffer.from(before.profile()!))).toBe(true);
        }
    });

    const crop = { op: 'crop', left: 32, top: 16, width: 64, height: 48 } as const;
    for (const { name, file, ops, lossless } of [
        { name: 'a lossless crop', file: 'camera.jpg', ops: [crop], lossless: true },
        {
            name: 'a crop off the grid',
            file: 'camera.jpg',
            ops: [{ ...crop, left: 33 }],
            lossless: false,
        },
        {
            name: 'a redaction',
            file: 'camera.jpg',
            ops: [crop, { op: 'redact', left: 8, top: 8, width: 40, height: 30, colour: 0 }],
            lossless: false,
        },
        // Stored sideways (orientation 6): upright in its pixels, and its EXIF says so.
        { name: 'a turned photo as it is', file: 'camera-turned.jpg', ops: [], lossless: false },
        {
            name: 'a PNG',
            file: 'camera.png',
            ops: [{ op: 'flip', direction: 'horizontal' }],
            lossless: false,
        },
        { name: 'a WebP', file: 'camera.webp', ops: [{ op: 'rotate', turns: 1 }], lossless: false },
    ] as { name: string; file: string; ops: EditOp[]; lossless: boolean }[])
        it(`keeps the date, camera and place, and no earlier picture: ${name}`, () => {
            const source = fixture(`details/${file}`);
            const row = details.files.find((each) => each.file === `details/${file}`)!;
            const held = Object.values(details.markers).filter((marker) =>
                contains(source, marker),
            );
            expect(held.length).toBeGreaterThan(7);

            const kept = edit(source, ops, formatOf(file));
            expect(kept.lossless).toBe(lossless);
            const out = decode(kept.made);
            expect([out.image.width, out.image.height]).toEqual([row.width, row.height]);
            expect(Buffer.from(exifBlock(kept.made)!).toString('hex')).toBe(row.exif);
            // As libvips's own EXIF reader finds it, not this module's.
            expect(out.image.getString('exif-ifd2-DateTimeOriginal')).toContain(
                '2026:11:30 16:20:05',
            );
            expect(out.image.getString('exif-ifd3-GPSLatitude')).toContain('51');
            expect(out.image.getInt('orientation')).toBe(1);

            const removed = edit(source, ops, formatOf(file), { removeDetails: true });
            const bare = decode(removed.made);
            expect(removed.lossless).toBe(lossless);
            expect(exifBlock(removed.made)).toBeNull();
            for (const result of [out, bare])
                for (const field of ['xmp-data', 'iptc-data', 'jpeg-thumbnail-data'])
                    expect(result.has(field), field).toBe(false);
            // The same picture either way: only the block differs.
            expect(Buffer.from(out.image.writeToMemory() as Uint8Array)).toEqual(
                Buffer.from(bare.image.writeToMemory() as Uint8Array),
            );
            for (const { made, thumbnail } of [kept, removed])
                for (const marker of held) {
                    expect(contains(made, marker), marker).toBe(false);
                    expect(contains(thumbnail!, marker), marker).toBe(false);
                }
            // Drive's own thumbnail is the result's, and says nothing of the photo.
            const small = decode(kept.thumbnail!);
            expect([small.image.width, small.image.height]).toEqual([row.width, row.height]);
            expect(small.has('exif-data')).toBe(false);
        });

    it.each([
        ['camera.jpg', [crop]],
        ['camera.jpg', [{ op: 'rotate', turns: 1 }]],
        ['camera.png', [{ op: 'flip', direction: 'horizontal' }]],
        ['camera.webp', [{ op: 'rotate', turns: 1 }]],
    ] as [string, EditOp[]][])(
        'holds the finished file to the limit, details included: %s',
        (file, ops) => {
            const source = fixture(`details/${file}`);
            const within = (maxBytes?: number) =>
                edit(source, ops, formatOf(file), { maxBytes }).made.length;
            const size = within();
            expect(within(size)).toBe(size);
            // A byte less holds the picture alone, not the file it is saved as.
            expect(
                edit(source, ops, formatOf(file), { removeDetails: true }).made.length,
            ).toBeLessThan(size - 1);
            expect(() => within(size - 1)).toThrow(new ImageRefused('too-large'));
        },
    );

    it('never copies a block past the limit: it is looked at where it lies', () => {
        const png = fixture('location/big-exif.png');
        const block = exifBlock(png)!;
        expect(block.length).toBeGreaterThan(65_535);
        expect(block.buffer).toBe(png.buffer);
    });

    it('keeps a HEIC’s details in the JPEG it saves', () => {
        const row = details.files.find((each) => each.file === 'photo.heic')!;
        const pixels = {
            data: new Uint8Array(row.width * row.height * 3).fill(90),
            width: row.width,
            height: row.height,
            bands: 3 as const,
            icc: null,
            exif: null,
        };
        const save = (removeDetails: boolean) =>
            edit(fixture('photo.heic'), [], 'jpeg', {
                removeDetails,
                image: openPixels(vips, pixels, 'heif', MAX),
            }).made;
        expect(Buffer.from(exifBlock(save(false))!).toString('hex')).toBe(row.exif);
        expect(exifBlock(save(true))).toBeNull();
    });

    it('changes nothing but the details of a JPEG saved with the checkbox alone', () => {
        const source = fixture('details/camera.jpg');
        const before = decode(source);
        for (const removeDetails of [true, false]) {
            const { made, lossless } = edit(source, [], 'jpeg', { removeDetails });
            expect(lossless).toBe(true);
            expect(Buffer.from(decode(made).image.writeToMemory() as Uint8Array)).toEqual(
                Buffer.from(before.image.writeToMemory() as Uint8Array),
            );
            expect(exifBlock(made) === null).toBe(removeDetails);
            for (const marker of Object.values(details.markers))
                expect(contains(made, marker), marker).toBe(false);
        }
    });

    it('bakes the orientation into the pixels: upright, and no orientation left to apply again', () => {
        const source = new Uint8Array(readFileSync(join(ROOT, 'convert/quadrants.jpg')));
        const { made } = edit(
            source,
            [
                { op: 'flip', direction: 'horizontal' },
                { op: 'flip', direction: 'horizontal' },
            ],
            'jpeg',
        );
        const out = decode(made);
        // 64 x 48 stored, turned a quarter: upright 48 x 64, the stored bottom-left (blue) top-left.
        expect([out.image.width, out.image.height]).toEqual([48, 64]);
        const orientation = out.image.getTypeof('orientation')
            ? out.image.getInt('orientation')
            : 1;
        expect(orientation).toBe(1);
        const [r, g, b] = out.point(4, 4);
        expect(b! > 180 && r! < 60 && g! < 60).toBe(true);
    });

    it('finds a location in the photo, its HEIC’s Exif aside, and none in a picture without one', () => {
        const exif = decode(fixture('photo.jpg')).image.getBlob('exif-data');
        expect(exifHasGps(exif)).toBe(true);
        expect(openBytes(vips, fixture('photo.jpg'), MAX).location).toBe(true);
        expect(openBytes(vips, fixture('grid.png'), MAX).location).toBe(false);
        expect(openBytes(vips, fixture('restart.jpg'), MAX).location).toBe(false);
    });
});

describe('redaction', () => {
    // A box over the busy detail: nothing of it may survive, in the result or its thumbnail.
    const box = { left: 32, top: 48, width: 96, height: 64 };

    it('leaves nothing recoverable under a box in a JPEG, where the detail was busiest', () => {
        const source = fixture('photo.jpg');
        const before = decode(source);
        const spread = (image: ReturnType<typeof decode>, x0: number, y0: number) => {
            const values = new Set<string>();
            for (let y = y0 + 8; y < y0 + box.height - 8; y += 3)
                for (let x = x0 + 8; x < x0 + box.width - 8; x += 3)
                    values.add(image.point(x, y).join());
            return values.size;
        };
        expect(spread(before, box.left, box.top)).toBeGreaterThan(100);
        const { made, thumbnail, lossless } = edit(
            source,
            [{ op: 'redact', ...box, colour: 0x000000 }],
            'jpeg',
        );
        expect(lossless).toBe(false);
        const out = decode(made);
        // Inside the box, away from the 8-pixel blocks it shares with the picture: black, one value.
        for (let y = box.top + 8; y < box.top + box.height - 8; y++)
            for (let x = box.left + 8; x < box.left + box.width - 8; x++)
                expect(Math.max(...out.point(x, y)), `${x},${y}`).toBeLessThanOrEqual(2);
        const small = decode(thumbnail!);
        for (let y = box.top + 4; y < box.top + box.height - 4; y += 2)
            for (let x = box.left + 4; x < box.left + box.width - 4; x += 2)
                expect(Math.max(...small.point(x, y))).toBeLessThanOrEqual(24);
    });

    it('shows the redaction in the thumbnail when a resize came first (it is never read again from the file)', () => {
        const source = fixture('photo.jpg');
        const { thumbnail } = edit(
            source,
            [
                { op: 'resize', width: 128, height: 96 },
                { op: 'redact', left: 0, top: 0, width: 128, height: 96, colour: 0xffffff },
            ],
            'jpeg',
        );
        const small = decode(thumbnail!);
        for (let y = 2; y < small.image.height - 2; y += 4)
            for (let x = 2; x < small.image.width - 2; x += 4)
                expect(Math.min(...small.point(x, y).slice(0, 3))).toBeGreaterThanOrEqual(232);
    });

    it('never takes the lossless crop when the edit holds anything but crops', () => {
        const crop = { op: 'crop', left: 16, top: 16, width: 128, height: 96 } as const;
        expect(onlyCrop([crop])).toEqual({ left: 16, top: 16, width: 128, height: 96 });
        expect(
            onlyCrop([
                crop,
                { op: 'redact', left: 0, top: 0, width: 8, height: 8, colour: 0x000000 },
            ]),
        ).toBeNull();
        expect(
            onlyCrop([
                crop,
                {
                    op: 'box',
                    left: 0,
                    top: 0,
                    width: 8,
                    height: 8,
                    colour: 0x000000,
                    stroke: 2,
                    angle: 0,
                },
            ]),
        ).toBeNull();
        // The same crop with a redaction, through the save: re-encoded, and the box solid.
        const { made, lossless } = edit(
            fixture('photo.jpg'),
            [crop, { op: 'redact', left: 16, top: 16, width: 64, height: 48, colour: 0x000000 }],
            'jpeg',
        );
        expect(lossless).toBe(false);
        const out = decode(made);
        for (let y = 24; y < 56; y++)
            for (let x = 24; x < 72; x++)
                expect(Math.max(...out.point(x, y))).toBeLessThanOrEqual(2);
    });

    it('refuses an edit whose marks would take more of the heap than allowed', () => {
        // A box whose stroke covers most of a 10,000 x 10,000 image: over 300 MB of overlays.
        const huge = {
            op: 'box',
            left: 1000,
            top: 1000,
            width: 8000,
            height: 8000,
            colour: 0xe53935,
            stroke: 2048,
            angle: 0,
        } as const;
        expect(() => engineOperations([huge], { width: 10_000, height: 10_000 })).toThrow(
            EditRefused,
        );
        // The same box on a picture a tenth the size draws.
        const small = { ...huge, left: 100, top: 100, width: 800, height: 800, stroke: 204 };
        expect(engineOperations([small], { width: 1_000, height: 1_000 }).length).toBeGreaterThan(
            0,
        );
    }, 60_000);
});

describe('the lossless crop of a JPEG', () => {
    function pixels(bytes: Uint8Array) {
        const image = vips.Image.newFromBuffer(bytes);
        return {
            width: image.width,
            height: image.height,
            data: image.writeToMemory() as Uint8Array,
            bands: image.bands,
        };
    }

    /* The crop's pixels against the source's own at the same place: exact away from the cut edges. */
    function sameAsSource(
        source: Uint8Array,
        cut: Uint8Array,
        crop: { left: number; top: number; width?: number; height?: number },
        margin: number,
    ) {
        const a = pixels(source);
        const b = pixels(cut);
        let differ = 0;
        for (let y = margin; y < b.height - margin; y++)
            for (let x = margin; x < b.width - margin; x++)
                for (let band = 0; band < b.bands; band++) {
                    const mine = b.data[(y * b.width + x) * b.bands + band]!;
                    const theirs =
                        a.data[((y + crop.top) * a.width + x + crop.left) * a.bands + band]!;
                    if (mine !== theirs) differ++;
                }
        return differ;
    }

    for (const [name, crop] of [
        ['photo.jpg', { left: 32, top: 16, width: 128, height: 96 }],
        // Restart markers every five MCUs, cut mid-interval.
        ['restart.jpg', { left: 48, top: 32, width: 160, height: 160 }],
        // One component: an 8-pixel grid; the right and bottom edges the image's own.
        ['grey.jpg', { left: 40, top: 16, width: 160, height: 104 }],
        ['photo-444.jpg', { left: 8, top: 8, width: 104, height: 64 }],
    ] as const)
        it(`keeps ${name}’s pixels exactly, with nothing but its profile`, () => {
            const source = fixture(name);
            const cut = cropJpeg(source, crop, 1)!;
            expect(cut).not.toBeNull();
            const out = decode(cut);
            expect([out.image.width, out.image.height]).toEqual([crop.width, crop.height]);
            // A re-encode at any quality changes pixels inside; a whole-block crop changes none
            // (the chroma's smoothing at a cut edge may, within a block of it).
            expect(sameAsSource(source, cut, crop, 16)).toBe(0);
            for (const field of ['exif-data', 'xmp-data', 'iptc-data'])
                expect(out.has(field)).toBe(false);
            for (const canary of CANARIES) expect(contains(cut, canary)).toBe(false);
            const profile = decode(source).profile();
            if (profile)
                expect(Buffer.from(out.profile()!).equals(Buffer.from(profile))).toBe(true);
        });

    it('is the save’s path for a crop alone on the grid, and its thumbnail is of the crop', () => {
        const source = fixture('photo.jpg');
        const crop = { op: 'crop', left: 0, top: 96, width: 256, height: 96 } as const;
        const { made, lossless, thumbnail } = edit(source, [crop], 'jpeg');
        expect(lossless).toBe(true);
        expect(sameAsSource(source, made, crop, 16)).toBe(0);
        const small = decode(thumbnail!);
        expect([small.image.width, small.image.height]).toEqual([256, 96]);
    });

    it('cuts nowhere that would keep what was cropped away inside the file', () => {
        const source = fixture('photo.jpg');
        const grid = jpegGrid(source, 1)!;
        expect([grid.width, grid.height]).toEqual([16, 16]);
        // Off the grid on the left, or a right edge cutting a block: re-encoded instead.
        expect(cropJpeg(source, { left: 8, top: 0, width: 64, height: 64 }, 1)).toBeNull();
        expect(cropJpeg(source, { left: 0, top: 0, width: 100, height: 64 }, 1)).toBeNull();
        expect(onGrid(grid, { left: 0, top: 0, width: 100, height: 64 })).toBe(false);
        // A right edge at the image's own edge is no cut.
        expect(onGrid(grid, { left: 16, top: 0, width: 240, height: 64 })).toBe(true);
        // And through the save, an off-grid crop is still the crop asked, re-encoded.
        const { made, lossless } = edit(
            source,
            [{ op: 'crop', left: 8, top: 0, width: 64, height: 64 }],
            'jpeg',
        );
        expect(lossless).toBe(false);
        expect([decode(made).image.width, decode(made).image.height]).toEqual([64, 64]);
    });

    /*
     * The checkbox alone: every place a JPEG can carry something of the photo besides its picture and
     * its profile, each holding a marker that must be in no saved file.
     */
    it('writes no segment of the source’s: a marker in any of them is gone', () => {
        const source = fixture('photo.jpg');
        const marker = Buffer.from('HushMarker:51.507361');
        const segment = (kind: number, ...body: (string | number[])[]) => {
            const whole = Buffer.concat(
                body.map((part) =>
                    typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part),
                ),
            );
            const head = Buffer.from([0xff, kind, 0, 0]);
            head.writeUInt16BE(whole.length + 2, 2);
            return Buffer.concat([head, whole]);
        };
        const text = marker.toString('latin1');
        const adobe = [0, 100, 0, 0, 0, 0, 1];
        const unused = [0x03, ...marker, ...Array.from({ length: 64 - marker.length }, () => 1)];
        const planted = {
            'Adobe’s, longer than it is': segment(0xee, 'Adobe', adobe, text),
            'an unused table': segment(0xdb, unused),
            'a JFIF thumbnail': segment(0xe0, 'JFIF\0', [1, 1, 0, 0, 1, 0, 1, 1, 7], text),
            'a JFXX thumbnail': segment(0xe0, 'JFXX\0', [0x10], text),
            'a multi-picture index': segment(0xe2, 'MPF\0', text),
            'an APP2 of its own': segment(0xe2, text),
            'an APP of its own': segment(0xef, text),
            'a comment': segment(0xfe, text),
        };
        const places = Object.entries(planted).map(
            ([name, bytes]) =>
                [name, Buffer.concat([source.subarray(0, 2), bytes, source.subarray(2)])] as const,
        );
        for (const [name, bytes] of [
            ...places,
            ['after the picture', Buffer.concat([source, marker])] as const,
        ]) {
            expect(contains(new Uint8Array(bytes), text), name).toBe(true);
            const { made, lossless } = edit(new Uint8Array(bytes), [], 'jpeg', {
                removeDetails: true,
            });
            expect(lossless, name).toBe(true);
            expect(contains(made, text), name).toBe(false);
            expect(
                sameAsSource(source, made, { left: 0, top: 0, width: 256, height: 192 }, 0),
                name,
            ).toBe(0);
        }
    });

    /*
     * A profile says how long it is, and what a file holds after it is no part of it: every reader
     * passes it by, so a writer that copies the bytes whole carries it into the saved file.
     */
    it('writes the profile alone, never what follows it or what only claims to be one', () => {
        // make_details.py: a marker after the profile's end, or after one that says it is longer, or cuts its last tag.
        const profile = Buffer.from(fixture('details/profile.icc')).toString('latin1');
        const turn = { op: 'rotate', turns: 1 } as const;
        for (const [file, ops] of [
            ['jpg', []],
            ['jpg', [turn]],
            ['png', [turn]],
            ['webp', [turn]],
        ] as [string, EditOp[]][])
            for (const end of ['after', 'longer', 'cut']) {
                const name = `${end}.${file}, ${ops.length ? 'encoded' : 'as it is'}`;
                const source = fixture(`details/profile-${end}.${file}`);
                for (const removeDetails of ops.length ? [true, false] : [true]) {
                    const { made, lossless } = edit(source, ops, formatOf(`.${file}`), {
                        removeDetails,
                    });
                    // One that isn't a profile leaves the copying path, like any file it doesn't take.
                    expect(lossless, name).toBe(!ops.length && end === 'after');
                    const saved = decode(made).profile();
                    expect(saved && Buffer.from(saved).toString('latin1'), name).toBe(
                        end === 'after' ? profile : null,
                    );
                }
            }
    });

    it.each(['google', 'microvideo', 'samsung'])(
        'a %s motion photo is never written over: a save of it is its picture, without the video',
        (kind) => {
            const motion = new Uint8Array(readFileSync(join(ROOT, `convert/motion-${kind}.jpg`)));
            const apart = (bytes: Uint8Array) =>
                savedApart({ kind: 'jpeg', motion: isMotionPhoto(bytes) });
            expect(apart(motion)).toBe(true);
            const crop: EditOp = { op: 'crop', left: 0, top: 0, width: 16, height: 16 };
            for (const ops of [[], [crop], [{ op: 'flip', direction: 'horizontal' }]] as EditOp[][])
                for (const removeDetails of [false, true]) {
                    if (!ops.length && !removeDetails) continue;
                    const { made } = edit(motion, ops, 'jpeg', { removeDetails });
                    expect(isMotionPhoto(made)).toBe(false);
                    // What is saved from then on is a file of its own, and takes versions as any other.
                    expect(apart(made)).toBe(false);
                    expect(exifBlock(made) === null).toBe(removeDetails);
                }
        },
    );

    it('a HEIC is never written over either, and a still is', () => {
        expect(savedApart({ kind: 'heif', motion: false })).toBe(true);
        expect(savedApart({ kind: 'heif', motion: true })).toBe(true);
        const still = new Uint8Array(readFileSync(join(ROOT, 'convert/motion-off.jpg')));
        expect(savedApart({ kind: 'jpeg', motion: isMotionPhoto(still) })).toBe(false);
    });

    it('leaves progressive JPEGs and turned ones to the re-encode', () => {
        expect(
            cropJpeg(fixture('progressive.jpg'), { left: 0, top: 0, width: 64, height: 64 }, 1),
        ).toBeNull();
        expect(
            cropJpeg(fixture('photo.jpg'), { left: 0, top: 0, width: 64, height: 64 }, 6),
        ).toBeNull();
        const quadrants = new Uint8Array(readFileSync(join(ROOT, 'convert/quadrants.jpg')));
        const { lossless } = edit(
            quadrants,
            [{ op: 'crop', left: 0, top: 0, width: 16, height: 16 }],
            'jpeg',
        );
        expect(lossless).toBe(false);
    });

    it('gives up on a damaged stream rather than writing one', () => {
        const source = fixture('photo.jpg');
        const broken = source.slice(0, Math.floor(source.length * 0.6));
        expect(cropJpeg(broken, { left: 0, top: 0, width: 64, height: 64 }, 1)).toBeNull();
    });
});

describe('text that can’t be drawn', () => {
    it('fails the save rather than saving the picture without it', () => {
        const text = {
            op: 'text',
            x: 4,
            y: 4,
            text: 'Meet here',
            colour: 0xe53935,
            size: 16,
            angle: 0,
            mirrored: false,
        } as const;
        expect(() => engineOperations([text], { width: 96, height: 64 })).toThrow(EditRefused);
        expect(() => engineOperations([text], { width: 96, height: 64 })).toThrow('text');
        // Drawn when it can be.
        const drawn = {
            ink: () => ({ left: 0, top: 0, right: 70, bottom: 16 }),
            draw: (_: unknown, tile: { width: number; height: number }) => {
                const data = new Uint8Array(tile.width * tile.height * 4);
                data[3] = 255;
                return data;
            },
        };
        expect(engineOperations([text], { width: 96, height: 64 }, drawn).length).toBeGreaterThan(
            0,
        );
        expect(() =>
            engineOperations([text], { width: 96, height: 64 }, { ...drawn, draw: () => null }),
        ).toThrow('text');
    });
});

describe('where a text is drawn', () => {
    const size = { width: 96, height: 64 };
    const words = (x: number, y: number, angle: number): EditOp => ({
        op: 'text',
        x,
        y,
        text: 'long'.repeat(50),
        colour: 0xe53935,
        size: 10,
        angle,
        mirrored: false,
    });
    /* Whether the save asks for the pixel at (x, y) of a text whose letters are in `ink`. */
    const asksFor = (op: EditOp, [left, top, right, bottom]: number[], [x, y]: number[]) => {
        let asked = false;
        engineOperations([op], size, {
            ink: () => ({ left: left!, top: top!, right: right!, bottom: bottom! }),
            draw: (_, tile) => {
                asked ||=
                    x! >= tile.left &&
                    x! < tile.left + tile.width &&
                    y! >= tile.top &&
                    y! < tile.top + tile.height;
                return new Uint8Array(tile.width * tile.height * 4);
            },
        });
        return asked;
    };

    it('is wherever its letters are, however long it is and however it is turned', () => {
        // 1,200 pixels of letters on a picture 96 wide, its corner far off it.
        const letters = [0, 0, 1200, 10];
        expect(asksFor(words(1210, 22, 1800), letters, [20, 17])).toBe(true);
        expect(asksFor(words(-800, -796, 450), letters, [40, 48])).toBe(true);
        // Its end, short of the picture.
        expect(asksFor(words(-900, -896, 450), letters, [1, 1])).toBe(false);
    });

    it('is left of its corner and above its line where its letters are', () => {
        expect(asksFor(words(60, 40, 0), [-50, 0, 0, 10], [12, 44])).toBe(true);
        expect(asksFor(words(60, 40, 0), [0, -30, 20, 10], [62, 12])).toBe(true);
    });

    it('is anywhere where that can’t be told', () => {
        const whole = [NaN, 0, 10, 10];
        expect(asksFor(words(500, 500, 0), whole, [1, 1])).toBe(true);
    });
});

describe('a text with colours of its own', () => {
    it('keeps them in the saved file, and the rest of it its one colour, in the photo’s profile', () => {
        // Letters in the text's colour on the left half, an emoji's green on the right.
        const [letters, glyph] = [0x0071e3, 0x34c759];
        const text: TextDrawing = {
            ink: () => ({ left: 0, top: 0, right: 64, bottom: 64 }),
            draw: (_, tile) => {
                const data = new Uint8Array(tile.width * tile.height * 4);
                for (let i = 0; i < tile.width * tile.height; i++)
                    data.set(
                        [...colourRgb(tile.left + (i % tile.width) < 32 ? letters : glyph), 255],
                        i * 4,
                    );
                return data;
            },
        };
        const op: EditOp = {
            op: 'text',
            x: 0,
            y: 0,
            text: 'a🍏',
            colour: letters,
            size: 64,
            angle: 0,
            mirrored: false,
        };
        const fill = (left: number, colour: number): EditOp => ({
            op: 'redact',
            left,
            top: 0,
            width: 32,
            height: 64,
            colour,
        });
        for (const [name, format] of [
            ['photo.jpg', 'jpeg'],
            ['grid.png', 'png'],
            ['grey.png', 'png'],
        ] as const) {
            const pixel = (ops: EditOp[], x: number) => {
                const image = vips.Image.newFromBuffer(
                    edit(fixture(name), ops, format, { text }).made,
                );
                // Copied out whole: getpoint reads a view of the heap that is stale once it has grown.
                const bytes = (image.writeToMemory() as Uint8Array).slice();
                const at = (20 * image.width + x) * image.bands;
                return Array.from(bytes.slice(at, at + 3));
            };
            for (const x of [12, 52]) {
                const got = pixel([op], x);
                // The same colours as solid fills, which are converted to the photo's profile exactly.
                const want = pixel([fill(0, letters), fill(32, glyph)], x);
                got.forEach((value, band) =>
                    expect(
                        Math.abs(value - want[band]!),
                        `${name} at ${x}: ${got.join()}, not ${want.join()}`,
                    ).toBeLessThan(6),
                );
            }
        }
    });
});

describe('the list while editing', () => {
    it('holds no more than a save takes, and nothing invalid where it now is', () => {
        const flip = { op: 'flip', direction: 'horizontal' } as const;
        const size = { width: 10, height: 10 };
        const full = Array.from({ length: EDIT_MAX_OPERATIONS }, () => flip);
        expect(listFits(size, full)).toBe(true);
        expect(listFits(size, [...full, flip])).toBe(false);
        expect(listFits(size, [{ op: 'crop', left: 5, top: 0, width: 6, height: 10 }])).toBe(false);
    });
});

describe('a crop box kept to a JPEG’s block grid', () => {
    const grid = { width: 16, height: 16, imageWidth: 256, imageHeight: 192 };
    const size = { width: 256, height: 192 };
    const origin = { left: 0, top: 0 };

    it('moves each cut edge inward, so nothing cropped away comes back', () => {
        // A left edge at 7 px goes to 16, never back to 0; a right edge at 100 to 96.
        expect(snapCrop({ left: 7, top: 9, width: 93, height: 70 }, origin, grid, size)).toEqual({
            left: 16,
            top: 16,
            width: 80,
            height: 48,
        });
    });

    it('keeps an edge at the image’s own edge where it is', () => {
        expect(snapCrop({ left: 20, top: 0, width: 236, height: 192 }, origin, grid, size)).toEqual(
            {
                left: 32,
                top: 0,
                width: 224,
                height: 192,
            },
        );
    });

    it('leaves a box narrower than a block, or an image off the grid, as drawn', () => {
        expect(
            snapCrop({ left: 17, top: 0, width: 10, height: 64 }, origin, grid, size),
        ).toBeNull();
        expect(
            snapCrop({ left: 0, top: 0, width: 64, height: 64 }, { left: 8, top: 0 }, grid, size),
        ).toBeNull();
    });
});

describe('the screen’s copy', () => {
    it('is refused in words, before decoding, for a WebP its full-size decode wouldn’t fit', () => {
        // 4,600 x 4,000 (18 megapixels): libvips decodes a WebP whole, about 24 bytes a pixel.
        const big = vips.Image.black(4600, 4000, { bands: 3 }).writeToBuffer('.webp', { Q: 10 });
        const image = openBytes(vips, big, MAX);
        try {
            expect(() => image.preview(2048)).toThrow(ImageRefused);
        } finally {
            image.close();
        }
        // A small one is made.
        const small = openBytes(vips, fixture('photo.webp'), MAX);
        try {
            expect(small.preview(2048).bytes.byteLength).toBeGreaterThan(0);
        } finally {
            small.close();
        }
    }, 60_000);
});

describe('a chosen colour in a photo with a colour profile', () => {
    it('is the colour that was chosen, not its numbers in the photo’s wider space', () => {
        // photo.jpg is Display P3. A red of sRGB, read back as sRGB, is the same red, not a brighter one.
        const red = 0xe53935;
        const box = { left: 32, top: 32, width: 96, height: 96 };
        const line = { op: 'box', ...box, colour: red, stroke: 48, angle: 0 } as const;
        for (const op of [{ op: 'redact', ...box, colour: red } as const, line]) {
            const { made } = edit(fixture('photo.jpg'), [op], 'jpeg');
            const out = vips.Image.newFromBuffer(made).iccTransform('srgb', { embedded: true });
            const bytes = new Uint8Array(out.writeToMemory() as Uint8Array);
            const at = (64 * out.width + 40) * 3;
            const value = Array.from(bytes.subarray(at, at + 3));
            colourRgb(red).forEach((want, band) =>
                expect(
                    Math.abs(value[band]! - want),
                    `${op.op}: ${value.join()}`,
                ).toBeLessThanOrEqual(8),
            );
        }
    });
});

describe('a mark brought over or sent under the others, past a crop, a turn, a flip or a resize', () => {
    const size = { width: 400, height: 300 };
    const under: EditOp = {
        op: 'redact',
        left: 380,
        top: 0,
        width: 4,
        height: 4,
        colour: 0x808080,
    };
    const marks: EditOp[] = [
        { op: 'arrow', x1: 120, y1: 80, x2: 240, y2: 190, colour: 0xe53935, stroke: 8 },
        {
            op: 'box',
            left: 120,
            top: 90,
            width: 130,
            height: 60,
            colour: 0x0071e3,
            stroke: 10,
            angle: 330,
        },
        {
            op: 'highlight',
            points: [
                [110, 90],
                [180, 140],
                [250, 120],
            ],
            colour: 0x7c5cbf,
            stroke: 24,
            angle: 2_750,
        },
    ];
    const pixels = (ops: EditOp[]) => {
        const white = vips.Image.black(size.width, size.height, { bands: 3 }).linear(
            [0, 0, 0],
            [255, 255, 255],
        );
        const source = new Uint8Array(
            white.cast('uchar').copy({ interpretation: 'srgb' }).writeToBuffer('.png'),
        );
        const { image } = decode(edit(source, ops, 'png').made);
        return new Uint8Array(image.extractBand(0, { n: 3 }).writeToMemory() as Uint8Array);
    };
    const worst = (a: Uint8Array, b: Uint8Array) => {
        expect(a.length).toBe(b.length);
        let [most, far] = [0, 0];
        for (let i = 0; i < a.length; i++) {
            const off = Math.abs(a[i]! - b[i]!);
            most = Math.max(most, off);
            if (off > 48) far++;
        }
        return { most, far: far / a.length };
    };

    it('changes no pixel of it', () => {
        const between: EditOp[] = [
            { op: 'crop', left: 60, top: 40, width: 260, height: 220 },
            { op: 'rotate', turns: 1 },
            { op: 'flip', direction: 'horizontal' },
            { op: 'rotate', turns: 2 },
            { op: 'flip', direction: 'vertical' },
        ];
        for (const mark of marks) {
            const before = [mark, ...between, { ...under, left: 200, top: 250 } as EditOp];
            const after = reorderMark(size, before, 0, 'front')!;
            expect(after.ops).not.toEqual(before);
            const drawn = pixels(before);
            // Something is drawn, and it is all where it was.
            expect(worst(drawn, pixels(before.slice(1))).most).toBeGreaterThan(50);
            expect(worst(drawn, pixels(after.ops)).most, mark.op).toBeLessThanOrEqual(16);
        }
    });

    it('moves nothing past a resize but a stroke’s very edge', () => {
        for (const mark of marks) {
            const before: EditOp[] = [
                mark,
                { op: 'resize', width: 200, height: 150 },
                { ...under, left: 190 } as EditOp,
            ];
            const after = reorderMark(size, before, 0, 'front')!;
            expect(worst(pixels(before), pixels(after.ops)).far, mark.op).toBeLessThan(0.002);
        }
    });
});
