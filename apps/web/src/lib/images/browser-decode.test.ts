import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserCannotDecode, decodeInBrowser } from './browser-decode';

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
