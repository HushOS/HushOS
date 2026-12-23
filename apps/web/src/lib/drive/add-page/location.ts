import { cleanKind } from '@/lib/images/clean-plan';
import { CONVERT_MAX_BYTES } from '@/lib/images/limits';
import { hasLocation } from '@/lib/images/location';
import { readPhotoInfo } from '@/lib/images/photo-info';
import { kindOf } from '@/lib/images/photo-value';
import { extensionOf } from '@/lib/viewers/previews';

/*
 * What "Leave out location" does with a file, before any of it is sent. A picture goes as it is only
 * when all of it was read and none of it can name a place; otherwise it is written again without its
 * details where the image module can (`cleanForSharing` uses the same kinds), and read again. The
 * rest is never sent quietly: it waits for the person, as every video does.
 */
export type LocationWork = 'as-it-is' | 'clean' | 'ask';

/* Pictures there is a reader for: any other, a RAW say, is asked about without being read. */
const READ = /^(?:png|jpe?g|jpe|jfif|gif|webp|avif|heic|heif)$/;
const isRead = ({ name, type }: { name: string; type: string }) =>
    cleanKind(name, type) !== null ||
    READ.test(extensionOf(name)) ||
    /^image\/(?:gif|avif)/i.test(type);

export async function locationWork(
    file: { name: string; type: string; size: number },
    read: () => Promise<Uint8Array>,
): Promise<LocationWork> {
    const kind = kindOf(file.name, file.type);
    if (kind !== 'picture' && kind !== 'video') return 'as-it-is';
    const film = kind === 'video' || /^video\//i.test(file.type);
    if (film || !isRead(file) || file.size > CONVERT_MAX_BYTES) return 'ask';
    if (await namesNoPlace(await read())) return 'as-it-is';
    return cleanKind(file.name, file.type) ? 'clean' : 'ask';
}

/*
 * Whether a picture is known to name no place. Info's reader answers that for JPEG, PNG, WebP and
 * HEIF: "perhaps" for all it doesn't know, whatever that is. `hasLocation` alone finds what is in the
 * usual places and says nothing of the rest; asked as well, for a GPS directory without a point.
 */
export async function namesNoPlace(bytes: Uint8Array) {
    if (hasLocation(bytes)) return false;
    if (isGif(bytes)) return gifNamesNoPlace(bytes);
    const read = (offset: number, length: number) =>
        Promise.resolve(bytes.subarray(offset, offset + length));
    // Its bytes are here already, so all of them may be read.
    const info = await readPhotoInfo({ size: bytes.length, read }, Infinity);
    return info.place === null;
}

const text = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
const isGif = (bytes: Uint8Array) => /^GIF8[79]a$/.test(text(bytes, 0, 6));

/* A GIF that is nothing but its pictures and how they play, to its last byte: no comment, no XMP, no other program's data. */
function gifNamesNoPlace(bytes: Uint8Array) {
    const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
    let at = 13 + table(bytes[10] ?? 0);
    /* Past a run of blocks, each with its length before it, to the empty one. */
    const pastBlocks = () => {
        while (bytes[at]) at += 1 + bytes[at]!;
        at += 1;
    };
    while (at < bytes.length) {
        const kind = bytes[at]!;
        if (kind === 0x3b) return at + 1 === bytes.length;
        if (kind === 0x2c) {
            at += 10 + table(bytes[at + 9] ?? 0) + 1;
            pastBlocks();
        } else if (kind === 0x21) {
            const plays = /^(?:NETSCAPE2\.0|ANIMEXTS1\.0)$/.test(text(bytes, at + 3, 11));
            if (bytes[at + 1] !== 0xf9 && !(bytes[at + 1] === 0xff && plays)) return false;
            at += 2;
            pastBlocks();
        } else return false;
    }
    return false;
}
