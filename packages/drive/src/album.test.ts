import { describe, expect, test } from 'vitest';
import cases from '../../../crates/hushos-core/fixtures/album-cases.json';
import { coverOf, isAlbum, withAlbum, withCover } from './album';

type Attributes = Record<string, string>;
type Read = {
    name: string;
    attributes: Attributes;
    photos: string[];
    album: boolean;
    cover: string | null;
};
type Written = {
    name: string;
    write: string;
    photo?: string | null;
    attributes: Attributes;
    becomes?: Attributes;
};

const { read, written } = cases as unknown as { read: Read[]; written: Written[] };

/* The core reads and writes the same cases (drive/album.rs). */
describe('albums and covers, as the shared cases say', () => {
    test.each(read)('$name', ({ attributes, photos, album, cover }) => {
        const folder = { metadata: { attributes } };
        expect(isAlbum(folder)).toBe(album);
        expect(coverOf(folder, photos)).toBe(cover);
    });

    test.each(written)('$name', ({ write, photo = null, attributes, becomes }) => {
        const made = () =>
            write === 'album' ? withAlbum(attributes) : withCover(attributes, photo);
        if (becomes) expect(made()).toEqual(becomes);
        else expect(made).toThrow('Choose a photo.');
    });
});
