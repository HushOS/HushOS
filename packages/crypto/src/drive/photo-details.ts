/* What a file's record says of its bytes (photo.ts seals it), apart from the cryptography: the page reads and fills it in. */

export type PhotoTaken =
    | { state: 'unknown' }
    /* The bytes were read, and have no time. */
    | { state: 'none' }
    /* What the camera's clock said, in milliseconds as if that were UTC, and how far it was from UTC. */
    | { state: 'local'; at: number; offsetMinutes: number }
    | { state: 'local-no-offset'; at: number }
    /* The moment itself, with nothing of what a clock there said: how most videos keep it. */
    | { state: 'utc'; at: number };
export type PhotoSpot =
    /* Not read far enough, or something there isn't understood: it may name a place. */
    | { state: 'unknown' }
    /* All of it read and understood, and no place in it. */
    | { state: 'none' }
    | { state: 'at'; latitudeE6: number; longitudeE6: number };
export type PhotoPair =
    | { state: 'unknown' | 'none' }
    /* `id`: 16 random bytes in lowercase hex. */
    | { state: 'live-still' | 'live-video' | 'raw' | 'raw-jpeg'; id: string };
export type PhotoDetails = {
    /* `other`: neither a picture nor a video. */
    kind: 'unknown' | 'other' | 'picture' | 'video';
    edited: boolean;
    taken: PhotoTaken;
    place: PhotoSpot;
    /* A video's; null for not known. */
    lengthMs: number | null;
    pair: PhotoPair;
    /* SHA-256 of the whole file, base64url; null for not known, which is never equal to anything. */
    fingerprint: string | null;
};
export const UNKNOWN_PHOTO: PhotoDetails = {
    kind: 'unknown',
    edited: false,
    taken: { state: 'unknown' },
    place: { state: 'unknown' },
    lengthMs: null,
    pair: { state: 'unknown' },
    fingerprint: null,
};
