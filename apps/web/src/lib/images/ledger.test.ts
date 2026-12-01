import { describe, expect, it } from 'vitest';
import { ConvertLedger, LedgerBroken } from './ledger';
import { THUMBNAIL } from './protocol';

/*
 * What a worker taken over by a hostile image could try to hand the save path, and the page's
 * refusal of each: the results must be the images' own, in order, of the asked type.
 */

const names = ['IMG_0001.HEIC', 'beach.png'];
const ledger = (resizing = false) => new ConvertLedger(names, 'jpeg', resizing, 65_536);

describe('the conversion ledger', () => {
    it('takes each image’s thumbnail, then the image under its converted name', () => {
        const book = ledger();
        expect(book.take(THUMBNAIL, 'image/webp', 1000)).toEqual({ kind: 'thumbnail', index: 0 });
        expect(book.take('IMG_0001.jpg', 'image/jpeg', 5)).toMatchObject({
            kind: 'image',
            index: 0,
            name: 'IMG_0001.jpg',
            resized: false,
        });
        expect(book.complete).toBe(false);
        book.take(THUMBNAIL, 'image/webp', 0);
        book.take('beach.jpg', 'image/jpeg', 5);
        expect(book.complete).toBe(true);
    });

    it('takes “(resized)” only when a size was asked for', () => {
        expect(() => {
            const book = ledger(false);
            book.take(THUMBNAIL, 'image/webp', 1);
            book.take('IMG_0001 (resized).jpg', 'image/jpeg', 5);
        }).toThrow(LedgerBroken);
        const book = ledger(true);
        book.take(THUMBNAIL, 'image/webp', 1);
        expect(book.take('IMG_0001 (resized).jpg', 'image/jpeg', 5)).toMatchObject({
            resized: true,
        });
    });

    it.each([
        ['another file’s name', [THUMBNAIL, 'image/webp', 1], ['beach.jpg', 'image/jpeg', 5]],
        ['a name of its own', [THUMBNAIL, 'image/webp', 1], ['../../etc.jpg', 'image/jpeg', 5]],
        ['another type', [THUMBNAIL, 'image/webp', 1], ['IMG_0001.jpg', 'text/html', 5]],
        ['the image before its thumbnail', ['IMG_0001.jpg', 'image/jpeg', 5]],
        ['a thumbnail past its bytes', [THUMBNAIL, 'image/webp', 65_537]],
        ['a thumbnail of another type', [THUMBNAIL, 'image/svg+xml', 10]],
    ] as [string, ...[string, string, number][]][])('refuses %s', (_, ...results) => {
        const book = ledger();
        expect(() => {
            for (const [name, mime, size] of results) book.take(name, mime, size);
        }).toThrow(LedgerBroken);
    });

    it('refuses a result past the last image', () => {
        const book = ledger();
        book.take(THUMBNAIL, 'image/webp', 1);
        book.take('IMG_0001.jpg', 'image/jpeg', 1);
        book.take(THUMBNAIL, 'image/webp', 1);
        book.take('beach.jpg', 'image/jpeg', 1);
        expect(() => book.take(THUMBNAIL, 'image/webp', 1)).toThrow(LedgerBroken);
    });
});
