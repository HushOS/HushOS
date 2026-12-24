import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import sodium from 'libsodium-wrappers';
import { deriveStoreKey } from '../account/device-store';
import { decryptKey, encryptKey } from '../primitives/aead';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import { base64urlLength, SIZES } from '../primitives/sizes';
import type { PhotoDetails, PhotoPair, PhotoSpot, PhotoTaken } from './photo-details';

export * from './photo-details';

/*
 * The sealed `photo` value (docs/photos-design.md 5.2): what a file's record says of the bytes it
 * stands for, so that every device can sort, place and compare files without fetching them. Every
 * new file has one, a photo or not, as the attribute PHOTO_ATTRIBUTE (drive.ts) beside its name. The twin of
 * crates/hushos-core/src/drive/photo.rs; crates/hushos-core/fixtures/photo-cases.json, written by a
 * third implementation, holds both to the same bytes.
 *
 * Text: "1." and 228 characters of base64url: a 24-byte nonce, then XChaCha20-Poly1305 of a body that
 * is always PHOTO_BODY_BYTES long. In a record with no other attribute that is 256 characters more,
 * one step of the record's padding, so the server learns of a name what it did before and nothing of
 * the value: not whether the file is a photo, nor whether it names a place.
 *
 * Key: subkey 3 of the version's content key under "hushphot", as the thumbnail's is subkey 1.
 * Associated data: ["hushos/drive/photo",1,workspaceId,objectId]. Bound to the stored object, not to
 * the node or the version: a copy inside a workspace is a new node and version over the same object
 * and content key, and the value has to open there. Every upload makes a new object and key, so a value
 * an older app carries over to a new version opens for nobody who has only that version.
 *
 * Body, big-endian. Zero always means "not known", so a field a later app adds is not known in an older
 * value, and a state this app doesn't know reads as not known. Whoever fills a field in starts from the
 * body as it was opened, so what it doesn't understand stays (refillPhoto).
 *
 *   0       layout, 1
 *   1       kind: 1 neither, 2 picture, 3 video
 *   2-3     marks: bit 0 edited
 *   4       taken: 1 the bytes have no time, 2 local time and offset, 3 local time alone, 4 UTC alone
 *   5-12    that time in milliseconds, as if the clock's reading were UTC's
 *   13-14   the offset, in minutes east
 *   15      place: 1 all of it read and none there, 2 a point
 *   16-23   latitude and longitude in millionths of a degree
 *   24-27   a video's length in milliseconds
 *   28      pair: 1 none, 2 a Live Photo's still, 3 its video, 4 a RAW, 5 its JPEG
 *   29-44   the pair's random id, the same in both halves
 *   45      fingerprint: 1 SHA-256 of the whole file
 *   46-77   the fingerprint
 *   78-93   the tag
 *   94-130  zero
 *
 * What it may say: only what the stored bytes themselves say. A time or a place is read from the bytes
 * that are sent, never taken from the phone's library or from the value of a file with other bytes, or a
 * photo would go on naming a place after someone removed it. So a cleaned copy's value is made from its
 * own bytes, and says nothing of what the original's did.
 * Pair ids pair files of one folder only: the same id elsewhere is a copy of the pair, or someone's trick.
 *
 * The fingerprint is a plain SHA-256: it lies under the content key and the file's own key, and whoever
 * holds those can read the file already. But anyone who can write to the file can seal any fingerprint
 * they like, and a backup that believed it would skip a photo that is nowhere. Nor does the record's
 * signature settle it: a key change signs every record again as whoever makes the change. Hence the
 * tag, HMAC-SHA-256 cut to 16 bytes over the workspace, the object and the whole body with the tag's
 * own bytes as zeros, under a key only the account that wrote it can derive. `own` means exactly "this
 * account sealed every byte of this for this object": a fingerprint counts as a match only with it, and
 * so does a time or a place where it matters who says so. Anybody else's change ends the tag, an honest
 * one too, and the file is then compared again. The key comes from the account's root, so new account
 * keys end every tag. The `backup` record keeps the keys before (photoTaggedBefore), which count for less.
 */

export const PHOTO_VALUE_VERSION = 1;
const LAYOUT = 1;
const PREFIX = `${PHOTO_VALUE_VERSION}.`;
const SEALED_BYTES = SIZES.photo[PHOTO_VALUE_VERSION];
const NONCE_BYTES = 24;
export const PHOTO_BODY_BYTES = SEALED_BYTES - NONCE_BYTES - 16;
const TAG_AT = 78;
const TAG_BYTES = 16;
const TAG_LABEL = 'hushos/photo-tag/v1';
const BEFORE_LABEL = 'hushos/drive/photo-key-before';

const KINDS: PhotoDetails['kind'][] = ['unknown', 'other', 'picture', 'video'];
const TIMES = ['unknown', 'none', 'local', 'local-no-offset', 'utc'] as const;
const PLACES = ['unknown', 'none', 'at'] as const;
const PAIRS = ['unknown', 'none', 'live-still', 'live-video', 'raw', 'raw-jpeg'] as const;
const EDITED = 1;
/* What a Date can hold; and the farthest a clock is from UTC, 18 hours. */
const TIME_MAX = 8_640_000_000_000_000;
const OFFSET_MAX = 18 * 60;
const LATITUDE_MAX = 90_000_000;
const LONGITUDE_MAX = 180_000_000;
const LENGTH_MAX = 0xffffffff;

export type PhotoContext = { workspaceId: string; objectId: string };
/* The account whose tag is written, or asked about. */
export type PhotoOwner = { userId: string; accountKey: Uint8Array<ArrayBuffer> };
export type OpenedPhoto =
    /*
     * `own`: this account sealed exactly this, every byte of it, for this very object. A value without a
     * fingerprint is tagged as well, so whoever asks "is this file already there?" needs both: `own`, and
     * a fingerprint that isn't null.
     */
    | { state: 'open'; details: PhotoDetails; own: boolean }
    /* A later app's: nothing in it is known here, and it is never written over. */
    | { state: 'later' }
    /* Another version's, or not a value at all: as if there were none. */
    | { state: 'unopened' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAIR_ID = /^(?!0{32})[0-9a-f]{32}$/;
const ascii = (parts: unknown[]) => new TextEncoder().encode(JSON.stringify(parts));

function checkContext({ workspaceId, objectId }: PhotoContext) {
    if (!UUID.test(workspaceId)) throw new CryptoError('Invalid workspace id.');
    if (!UUID.test(objectId)) throw new CryptoError('Invalid object id.');
}
const inside = (value: number, most: number) => Number.isInteger(value) && Math.abs(value) <= most;
const timeHolds = (taken: PhotoTaken) =>
    !('at' in taken) ||
    (inside(taken.at, TIME_MAX) &&
        (taken.state !== 'local' || inside(taken.offsetMinutes, OFFSET_MAX)));
const placeHolds = (place: PhotoSpot) =>
    place.state !== 'at' ||
    (inside(place.latitudeE6, LATITUDE_MAX) && inside(place.longitudeE6, LONGITUDE_MAX));

/*
 * `body` with what `details` knows written into it; what it doesn't know, and every byte this app has no
 * field for, stays.
 */
function write(body: Uint8Array, details: PhotoDetails) {
    const { kind, edited, taken, place, lengthMs, pair, fingerprint } = details;
    const invalid = () => new CryptoError('Invalid photo details.');
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const state = (known: readonly string[], value: string) => {
        const at = known.indexOf(value);
        if (at < 0) throw invalid();
        return at;
    };
    if (state(KINDS, kind)) body[1] = state(KINDS, kind);
    if (edited) view.setUint16(2, view.getUint16(2) | EDITED);
    if (state(TIMES, taken.state)) {
        if (!timeHolds(taken)) throw invalid();
        body[4] = state(TIMES, taken.state);
        view.setBigInt64(5, 'at' in taken ? BigInt(taken.at) : 0n);
        view.setInt16(13, taken.state === 'local' ? taken.offsetMinutes : 0);
    }
    if (state(PLACES, place.state)) {
        if (!placeHolds(place)) throw invalid();
        body[15] = state(PLACES, place.state);
        view.setInt32(16, place.state === 'at' ? place.latitudeE6 : 0);
        view.setInt32(20, place.state === 'at' ? place.longitudeE6 : 0);
    }
    if (lengthMs !== null) {
        if (!Number.isInteger(lengthMs) || lengthMs < 0 || lengthMs > LENGTH_MAX) throw invalid();
        view.setUint32(24, lengthMs);
    }
    if (state(PAIRS, pair.state)) {
        if ('id' in pair && !PAIR_ID.test(pair.id)) throw invalid();
        body[28] = state(PAIRS, pair.state);
        body.fill(0, 29, 45);
        if ('id' in pair) body.set(hexToBytes(pair.id), 29);
        else if (body[28]! > 1) throw invalid();
    }
    if (fingerprint !== null) {
        body[45] = 1;
        body.set(decode(fingerprint, 32), 46);
    }
}

function read(body: Uint8Array): PhotoDetails {
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const unknown = { state: 'unknown' } as const;
    // Past what a number holds exactly it is out of range either way, so the rounding decides nothing.
    const at = Number(view.getBigInt64(5));
    const times: PhotoTaken[] = [
        unknown,
        { state: 'none' },
        { state: 'local', at, offsetMinutes: view.getInt16(13) },
        { state: 'local-no-offset', at },
        { state: 'utc', at },
    ];
    const places: PhotoSpot[] = [
        unknown,
        { state: 'none' },
        { state: 'at', latitudeE6: view.getInt32(16), longitudeE6: view.getInt32(20) },
    ];
    const taken = times[body[4]!] ?? unknown;
    const place = places[body[15]!] ?? unknown;
    const id = bytesToHex(body.subarray(29, 45));
    const role = PAIRS[body[28]!] ?? 'unknown';
    const pair: PhotoPair =
        role === 'unknown' || role === 'none'
            ? { state: role }
            : PAIR_ID.test(id)
              ? { state: role, id }
              : unknown;
    return {
        kind: KINDS[body[1]!] ?? 'unknown',
        edited: (view.getUint16(2) & EDITED) !== 0,
        taken: timeHolds(taken) ? taken : unknown,
        place: placeHolds(place) ? place : unknown,
        lengthMs: view.getUint32(24) || null,
        pair,
        fingerprint: body[45] === 1 ? encode(body.subarray(46, 78)) : null,
    };
}

/*
 * The key `owner`'s tags are made with, which leads back to nothing: not to the account key it comes from.
 * A new account key ends every tag, so the sealed `backup` record keeps the ones before (`old-key`).
 */
export function photoTagKey(owner: PhotoOwner) {
    const userId = owner.userId.toLowerCase();
    if (!UUID.test(userId) || owner.accountKey.length !== 32)
        throw new CryptoError('Invalid account key.');
    return deriveStoreKey(owner.accountKey, JSON.stringify([TAG_LABEL, userId]));
}

/*
 * For a browser that replaces the account key: the key `old`'s tags were made with, for the page to hold until
 * the record can take it (`driveKeepPhotoKey`). Sealed under the account key that comes after it, so it opens
 * only once the account has that one: a replacement that never went through can't put the key in use in the record.
 */
export async function sealPhotoKeyBefore(
    old: PhotoOwner,
    nextAccountKey: PhotoOwner['accountKey'],
) {
    const tagKey = await photoTagKey(old);
    const userId = old.userId.toLowerCase();
    const key = await beforeKey(userId, nextAccountKey);
    try {
        const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
        const sealed = await encryptKey(tagKey, key, nonce, ascii([BEFORE_LABEL, userId]));
        return encode(new Uint8Array([...nonce, ...sealed]));
    } finally {
        tagKey.fill(0);
        key.fill(0);
    }
}
/* That key again, or null where `now` isn't the account it was sealed for, with the key that came next. */
export async function openPhotoKeyBefore(sealed: string, now: PhotoOwner) {
    const userId = now.userId.toLowerCase();
    const key = await beforeKey(userId, now.accountKey);
    try {
        const bytes = decode(sealed, NONCE_BYTES + 32 + 16);
        const context = ascii([BEFORE_LABEL, userId]);
        return await decryptKey(
            bytes.subarray(NONCE_BYTES),
            key,
            bytes.subarray(0, NONCE_BYTES),
            context,
        );
    } catch (error) {
        if (error instanceof CryptoError) return null;
        throw error;
    } finally {
        key.fill(0);
    }
}
const beforeKey = (userId: string, accountKey: PhotoOwner['accountKey']) =>
    deriveStoreKey(accountKey, JSON.stringify([BEFORE_LABEL, userId]));

function tagOf(body: Uint8Array, key: Uint8Array, ctx: PhotoContext) {
    if (key.length !== 32) throw new CryptoError('Invalid photo tag key.');
    const whole = body.slice().fill(0, TAG_AT, TAG_AT + TAG_BYTES);
    try {
        const said = [
            'hushos/drive/photo-tag',
            PHOTO_VALUE_VERSION,
            ctx.workspaceId,
            ctx.objectId,
            encode(whole),
        ];
        return hmac(sha256, key, ascii(said)).slice(0, TAG_BYTES);
    } finally {
        whole.fill(0);
    }
}
async function putTag(body: Uint8Array, owner: PhotoOwner, ctx: PhotoContext) {
    const key = await photoTagKey(owner);
    try {
        body.set(tagOf(body, key, ctx), TAG_AT);
    } finally {
        key.fill(0);
    }
}
async function own(body: Uint8Array, owner: PhotoOwner, ctx: PhotoContext) {
    const key = await photoTagKey(owner);
    try {
        return isTagged(body, key, ctx);
    } finally {
        key.fill(0);
    }
}
function isTagged(body: Uint8Array, key: Uint8Array, ctx: PhotoContext) {
    const tag = tagOf(body, key, ctx);
    // Every byte looked at, whichever differs.
    return tag.reduce((differs, byte, at) => differs | (byte ^ body[TAG_AT + at]!), 0) === 0;
}

const contextOf = (ctx: PhotoContext) =>
    ascii(['hushos/drive/photo', PHOTO_VALUE_VERSION, ctx.workspaceId, ctx.objectId]);
async function photoKey(contentKey: Uint8Array) {
    await sodium.ready;
    if (contentKey.length !== 32) throw new CryptoError('Invalid content key.');
    return new Uint8Array(sodium.crypto_kdf_derive_from_key(32, 3, 'hushphot', contentKey));
}
async function sealBody(
    body: Uint8Array,
    contentKey: Uint8Array,
    ctx: PhotoContext,
    nonce: Uint8Array,
) {
    const key = await photoKey(contentKey);
    try {
        const sealed = new Uint8Array(SEALED_BYTES);
        sealed.set(nonce);
        sealed.set(await encryptKey(body, key, nonce, contextOf(ctx)), NONCE_BYTES);
        return PREFIX + encode(sealed);
    } finally {
        key.fill(0);
        body.fill(0);
    }
}
/* The body, `later` for one a later app sealed, or null for one that isn't this object's. */
async function openBody(value: string, contentKey: Uint8Array, ctx: PhotoContext) {
    // Before the value is looked at, as in the core: a wrong key is a mistake whatever it says.
    if (contentKey.length !== 32) throw new CryptoError('Invalid content key.');
    if (/^[1-9]\d*\./.test(value) && !value.startsWith(PREFIX)) return 'later' as const;
    if (value.length !== PREFIX.length + base64urlLength(SEALED_BYTES) || !value.startsWith(PREFIX))
        return null;
    const key = await photoKey(contentKey);
    try {
        const sealed = decode(value.slice(PREFIX.length), SEALED_BYTES);
        const nonce = sealed.subarray(0, NONCE_BYTES);
        const body = await decryptKey(sealed.subarray(NONCE_BYTES), key, nonce, contextOf(ctx));
        if (body[0] === LAYOUT) return body;
        body.fill(0);
        return 'later' as const;
    } catch (error) {
        if (error instanceof CryptoError) return null;
        throw error;
    } finally {
        key.fill(0);
    }
}

/*
 * The value for a new object, tagged as `owner`'s. `owner` null is for a writer without an account's
 * keys: the value is then nobody's. `nonce` is the shared cases' only.
 */
export async function sealPhoto(
    details: PhotoDetails,
    contentKey: Uint8Array,
    ctx: PhotoContext,
    owner: PhotoOwner | null,
    nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES)),
) {
    checkContext(ctx);
    const body = new Uint8Array(PHOTO_BODY_BYTES);
    body[0] = LAYOUT;
    write(body, details);
    if (owner) await putTag(body, owner, ctx);
    return sealBody(body, contentKey, ctx, nonce);
}

/* Never throws for the value itself: one that doesn't open says nothing about the file it is on. */
export async function openPhoto(
    value: string,
    contentKey: Uint8Array,
    ctx: PhotoContext,
    owner: PhotoOwner | null,
): Promise<OpenedPhoto> {
    checkContext(ctx);
    const body = await openBody(value, contentKey, ctx);
    if (body === 'later') return { state: 'later' };
    if (!body) return { state: 'unopened' };
    try {
        return {
            state: 'open',
            details: read(body),
            own: owner !== null && (await own(body, owner, ctx)),
        };
    } finally {
        body.fill(0);
    }
}

/*
 * Whether one of `keys`, the ones the account had before (backupPhotoKeys), made this value's tag. That is
 * less than `own`: whoever has had one of those account keys can make its tags for good, and somebody may
 * have, or it wouldn't have been replaced. So it counts only where nobody but this person can change the
 * file, or where the signature on its version is this person's own.
 */
export async function photoTaggedBefore(
    value: string,
    contentKey: Uint8Array,
    ctx: PhotoContext,
    keys: readonly Uint8Array[],
) {
    checkContext(ctx);
    const body = await openBody(value, contentKey, ctx);
    if (body === 'later' || !body) return false;
    try {
        return keys.some((key) => isTagged(body, key, ctx));
    } finally {
        body.fill(0);
    }
}

/*
 * `value` with what `known` knows filled in and everything else in it as it was, what a later app
 * wrote included. Null when nothing may be written over it (a later app's) or it isn't this object's:
 * the second is sealed anew instead (sealPhoto). Only what was `owner`'s own before is after: filling in
 * someone else's value must not make the time or the place they wrote one's own. That takes a new value,
 * from the file's bytes.
 */
export async function refillPhoto(
    value: string,
    known: PhotoDetails,
    contentKey: Uint8Array,
    ctx: PhotoContext,
    owner: PhotoOwner | null,
) {
    checkContext(ctx);
    const body = await openBody(value, contentKey, ctx);
    if (body === 'later' || !body) return null;
    const mine = owner !== null && (await own(body, owner, ctx));
    const before = encode(body);
    write(body, known);
    if (mine) await putTag(body, owner, ctx);
    else if (encode(body) !== before) body.fill(0, TAG_AT, TAG_AT + TAG_BYTES);
    return sealBody(body, contentKey, ctx, crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}
