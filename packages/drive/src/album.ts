/*
 * A photo album: a folder that says it is one. Both of what makes it so are in the folder's sealed
 * attributes, beside its colour (colour.ts): `album`, always "1", and `cover`, the id of the photo on its
 * front. So whoever can open the folder sees them, whoever may rename it may change them, the server learns
 * neither, and an app from before albums carries both along and shows a folder.
 *
 * A cover is only ever a choice among the photos in the album. One that isn't there now (deleted, moved out,
 * the id of another folder's photo, a copy of the album by an app that doesn't know covers) stands for
 * nothing, and the newest photo is on the front until it comes back. A new version of the photo has the same
 * id. (The Rust core keeps the twin of these rules, crates/hushos-core/src/drive/album.rs, and both are held
 * to crates/hushos-core/fixtures/album-cases.json.)
 */

export const ALBUM_ATTRIBUTE = 'album';
export const COVER_ATTRIBUTE = 'cover';
const ALBUM = '1';
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Attributes = Readonly<Record<string, string>>;
type Described = { metadata?: { attributes?: Attributes } | null };

export const isAlbum = (folder: Described) =>
    folder.metadata?.attributes?.[ALBUM_ATTRIBUTE] === ALBUM;

/* The photo somebody chose; null for none, or for what is no id. Whether it is in the album is `coverOf`'s. */
export function chosenCover(folder: Described): string | null {
    const id = folder.metadata?.attributes?.[COVER_ATTRIBUTE];
    return id !== undefined && ID.test(id) ? id : null;
}

/* The photo on the album's front, of those in it, the newest first; null for an album without any. */
export function coverOf(folder: Described, photos: readonly string[]): string | null {
    const chosen = chosenCover(folder);
    return chosen !== null && photos.includes(chosen) ? chosen : (photos[0] ?? null);
}

/* A folder's attributes as an album's, and with a cover, or none: every other one is kept as it is. */
export const withAlbum = (attributes: Attributes = {}): Record<string, string> => ({
    ...attributes,
    [ALBUM_ATTRIBUTE]: ALBUM,
});
export function withCover(attributes: Attributes = {}, photo: string | null) {
    const { [COVER_ATTRIBUTE]: _, ...others } = attributes;
    if (photo === null) return others;
    const id = photo.toLowerCase();
    if (!ID.test(id)) throw new Error('Choose a photo.');
    return { ...others, [COVER_ATTRIBUTE]: id };
}
