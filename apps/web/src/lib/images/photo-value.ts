import type { PhotoDetails, PhotoSpot, PhotoTaken } from '@hushos/crypto/photo-details';
import { UNKNOWN_PHOTO } from '@hushos/crypto/photo-details';
import { needsDate } from '@hushos/crypto/photo-index';
import { PHOTO_READ_MAX, type ReadPhoto } from '@hushos/drive/transfers';
import { extensionOf, previewKindOf } from '@/lib/viewers/previews';
import type { PhotoInfo } from './photo-info';

/*
 * What a new file's record says of it (docs/photos-design.md 5.2), from its own bytes alone: the same
 * reading Info shows. A video's time and place, and a RAW's, aren't read on the web yet: not known. Its length
 * comes with its thumbnail (lib/viewers/thumbnails.ts).
 * The phones' twin is crates/hushos-core/src/tools/photo_said.rs; e2e/fixtures/images/said.json holds both.
 */
export const readPhoto: ReadPhoto = async ({ name, type }, bytes) => {
    const { fingerprint: _, ...nothing } = UNKNOWN_PHOTO;
    const kind = kindOf(name, type);
    if (!bytes || kind !== 'picture') return { ...nothing, kind };
    // Fetched when a picture is first added: most pages never read one.
    const { readPhotoInfo } = await import('./photo-info');
    const size = bytes.reduce((total, part) => total + part.byteLength, 0);
    const info = await readPhotoInfo({
        size,
        read: async (offset, length) => slice(bytes, offset, Math.min(length, size - offset)),
    });
    return { ...nothing, kind, taken: takenOf(info), place: placeOf(info) };
};

/*
 * How many of the files just uploaded the Photos page won't have: pictures without a date taken, in no format a camera writes
 * (packages/crypto/src/drive/photo-index.ts). `name`: the one each goes under. A larger one goes up unread, so without its date.
 */
export async function leftOutOfPhotos(files: readonly { file: File; name: string }[]) {
    let count = 0;
    for (const { file, name } of files) {
        if (kindOf(name, file.type) !== 'picture' || !needsDate(name, file.type)) continue;
        if (file.size > PHOTO_READ_MAX) {
            count++;
            continue;
        }
        const { readPhotoInfo } = await import('./photo-info');
        // A file that can't be read fails its upload, which says so.
        const info = await readPhotoInfo({
            size: file.size,
            read: async (offset, length) =>
                new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
        }).catch(() => null);
        if (info && takenOf(info).state === 'unknown') count++;
    }
    return count;
}

/* That, in words; null where nothing was left out. The phones': photos_left_out in crates/hushos-core. */
export function leftOutWords(count: number) {
    if (!count) return null;
    return count === 1
        ? '1 photo has no date, so it’ll only show in My files.'
        : `${count} photos have no date, so they’ll only show in My files.`;
}

/*
 * What browsers give no type for, some or all of them, and the viewer can't always show: a picture or a
 * video all the same. An iPhone's HEIC is one on Windows and Linux.
 */
const names = (list: string) => new Set(list.split(' '));
const PICTURES = names(
    'heic heif hif jpe jfif jxl tif tiff psd dng cr2 cr3 crw nef nrw arw srf sr2 raf orf rw2 pef srw x3f raw rwl iiq 3fr erf',
);
const VIDEOS = names('avi mkv 3gp 3g2 mts m2ts mpg mpeg wmv flv');
export function kindOf(name: string, type: string): PhotoDetails['kind'] {
    const kind = previewKindOf(name, type);
    const extension = extensionOf(name);
    if (kind === 'image' || PICTURES.has(extension)) return 'picture';
    if (kind === 'video' || VIDEOS.has(extension)) return 'video';
    // A transport stream's type is TypeScript's too, and a file nobody names the type of may be anything.
    if (type.toLowerCase().startsWith('video/') || (kind === 'none' && !type)) return 'unknown';
    return 'other';
}

function takenOf({ taken, takenOffset }: PhotoInfo): PhotoTaken {
    // The reader doesn't say whether it read all there is, so no time found is not "it has none".
    const at = taken === null ? NaN : Date.parse(`${taken}Z`);
    if (Number.isNaN(at)) return { state: 'unknown' };
    const [, sign, hours, minutes] = /^([+-])(\d\d):(\d\d)$/.exec(takenOffset ?? '') ?? [];
    if (!sign) return { state: 'local-no-offset', at };
    const offset = Number(hours) * 60 + Number(minutes);
    if (offset > 18 * 60) return { state: 'local-no-offset', at };
    return { state: 'local', at, offsetMinutes: sign === '-' && offset ? -offset : offset };
}

function placeOf({ place, offMap }: PhotoInfo): PhotoSpot {
    if (place === null) return { state: 'none' };
    // In another map's datum the same numbers are somewhere else.
    if (place === 'unread' || offMap) return { state: 'unknown' };
    return { state: 'at', latitudeE6: place.latitudeE6, longitudeE6: place.longitudeE6 };
}

/* `length` bytes from `offset`, copied together from the parts that hold them. */
function slice(parts: Uint8Array[], offset: number, length: number) {
    const out = new Uint8Array(Math.max(0, length));
    let start = 0;
    for (const part of parts) {
        const from = Math.max(offset, start);
        const to = Math.min(offset + out.length, start + part.byteLength);
        if (from < to) out.set(part.subarray(from - start, to - start), from - offset);
        start += part.byteLength;
    }
    return out;
}
