import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserCannotDecode, decodeInBrowser, dropAlpha } from './browser-decode';
import { heifExtras } from './heif';

/*
 * The browser's decoder allocates the whole picture before anyone can look at its size, so the
 * size must be read from the file first: a HEIC or BMP that declares more pixels than the cap, or
 * whose size can't be read at all, never reaches `createImageBitmap`.
 */

const fixture = (name: string) =>
    new Uint8Array(
        readFileSync(join(__dirname, '../../../../../e2e/fixtures/images/convert', name)),
    );

/* The HEIC fixture with its spatial extents (`ispe`) rewritten to 20,000 x 20,000. */
function heicDeclaring(width: number, height: number) {
    const bytes = fixture('quadrants.heic').slice();
    const at = Buffer.from(bytes).indexOf('ispe');
    const view = new DataView(bytes.buffer);
    view.setUint32(at + 8, width);
    view.setUint32(at + 12, height);
    return bytes;
}

/* A BMP header declaring 30,000 x 30,000 over a few bytes. */
function bmpDeclaring(width: number, height: number) {
    const bytes = new Uint8Array(64);
    const view = new DataView(bytes.buffer);
    bytes.set([0x42, 0x4d]);
    view.setUint32(14, 40, true);
    view.setInt32(18, width, true);
    view.setInt32(22, height, true);
    return bytes;
}

const decoder = vi.fn(() => Promise.reject(new Error('decoded')));

afterEach(() => {
    decoder.mockClear();
    vi.unstubAllGlobals();
});

describe('decoding through the browser', () => {
    it.each([
        ['a HEIC', heicDeclaring(20_000, 20_000), true],
        ['a BMP', bmpDeclaring(30_000, 30_000), false],
    ])('refuses %s past the cap by its header, never decoding it', async (_, bytes, heif) => {
        vi.stubGlobal('createImageBitmap', decoder);
        await expect(
            decodeInBrowser(bytes, heif, 100_000_000, () => new Uint8Array()),
        ).rejects.toThrow('too-many-pixels');
        expect(decoder).not.toHaveBeenCalled();
    });

    it('refuses a file whose size can’t be read, never decoding it', async () => {
        vi.stubGlobal('createImageBitmap', decoder);
        const headless = fixture('quadrants.heic').slice(0, 200);
        await expect(
            decodeInBrowser(headless, true, 100_000_000, () => new Uint8Array()),
        ).rejects.toMatchObject({ reason: 'damaged' });
        expect(decoder).not.toHaveBeenCalled();
    });

    it('hands an image within the cap to the decoder', async () => {
        vi.stubGlobal('createImageBitmap', decoder);
        await expect(
            decodeInBrowser(heicDeclaring(48, 64), true, 100_000_000, () => new Uint8Array()),
        ).rejects.toBeInstanceOf(BrowserCannotDecode);
        expect(decoder).toHaveBeenCalledTimes(1);
    });
});

describe('an opaque image', () => {
    it('is made RGB in the buffer it was read into, never a second full-size copy', () => {
        const pixels = 5;
        const rgba = new Uint8Array(pixels * 4);
        for (let i = 0; i < pixels; i++) rgba.set([i * 10, i * 10 + 1, i * 10 + 2, 255], i * 4);
        const rgb = dropAlpha(rgba, pixels);
        // 48 MP read back is 195 MB: a second 146 MB array beside it is what this avoids.
        expect(rgb.buffer).toBe(rgba.buffer);
        expect([...rgb]).toEqual([0, 1, 2, 10, 11, 12, 20, 21, 22, 30, 31, 32, 40, 41, 42]);
    });
});

/*
 * The browser as WebKit is: a HEIC decoded upright, drawn on an OffscreenCanvas whose 2D context
 * can't say which space it draws in (no getContextAttributes), read back in the space asked for,
 * or, where `honours` is false, in sRGB whatever was asked.
 */
function browser(honours: boolean) {
    vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => ({ width: 48, height: 64, close: () => {} })),
    );
    vi.stubGlobal(
        'OffscreenCanvas',
        class {
            constructor(
                public width: number,
                public height: number,
            ) {}
            getContext() {
                return {
                    clearRect: () => {},
                    drawImage: () => {},
                    getImageData: (
                        _x: number,
                        _y: number,
                        w: number,
                        h: number,
                        options?: { colorSpace?: string },
                    ) => ({
                        data: new Uint8ClampedArray(w * h * 4).fill(255),
                        colorSpace: honours ? (options?.colorSpace ?? 'srgb') : 'srgb',
                    }),
                };
            }
        },
    );
}

describe('a Display P3 HEIC the browser decodes', () => {
    const heic = fixture('quadrants.heic');
    const p3 = () => new Uint8Array([1, 2, 3]);

    it('carries its own profile when its pixels come back in Display P3', async () => {
        browser(true);
        const pixels = await decodeInBrowser(heic, true, 100_000_000, p3);
        expect([pixels.width, pixels.height, pixels.bands]).toEqual([48, 64, 3]);
        expect(Buffer.from(pixels.icc!).equals(Buffer.from(heifExtras(heic).icc!))).toBe(true);
    });

    it('carries none when the browser hands them back in sRGB', async () => {
        browser(false);
        const pixels = await decodeInBrowser(heic, true, 100_000_000, p3);
        expect(pixels.icc).toBeNull();
    });
});
