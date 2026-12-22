import { serverSeal } from './server-seal';

/*
 * A grantee's change-feed cursor: the owner's workspace change sequence it has
 * read up to, sealed so the grantee learns nothing from it. A bare sequence
 * number would tell a grantee how busy the owner's drive is outside the share;
 * sealed under a key only the server holds, with a fresh nonce every time, two
 * cursors say nothing about how far apart they are. The share id is bound in
 * as associated data, so a cursor from one share is refused on another, and
 * any change to a cursor fails to open.
 *
 * Without OPAQUE_SERVER_SETUP the key is one process's (server-seal.ts), and a cursor from another
 * process is refused like a tampered one, which a client answers by starting the feed over.
 */
const INFO = 'hushos/drive/share-feed-cursor/v1';
const BODY_BYTES = 8;
export const SHARE_CURSOR_PATTERN = /^[A-Za-z0-9_-]{48}$/;

const cursors = serverSeal(INFO, BODY_BYTES);
const context = (shareId: string) => Buffer.from(`${INFO}:${shareId.toLowerCase()}`, 'utf8');

export function sealShareCursor(shareId: string, changeSeq: number) {
    if (!Number.isSafeInteger(changeSeq) || changeSeq < 0) throw new Error('Invalid sequence.');
    const body = Buffer.alloc(BODY_BYTES);
    body.writeBigUInt64BE(BigInt(changeSeq));
    return cursors.seal(body, context(shareId));
}

/* The sequence a cursor sealed for this share holds, or null for anything else. */
export function openShareCursor(shareId: string, cursor: string): number | null {
    if (!SHARE_CURSOR_PATTERN.test(cursor)) return null;
    const value = cursors.open(cursor, context(shareId))?.readBigUInt64BE();
    return value !== undefined && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}
