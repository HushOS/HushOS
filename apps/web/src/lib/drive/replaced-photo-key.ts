/*
 * After this browser replaced the account key: the key photo tags were made with before, until it is in the
 * `backup` record (backup-here.ts). Without it there, phones compare those photos by their content once more.
 * Sealed by the crypto worker under the account's new key, so it stays while locked; a sign-out deletes it.
 * Apart from backup-here.ts, which needs the auth client this one is given to.
 */

export function keepReplacedPhotoKey(userId: string, sealed: string) {
    try {
        localStorage.setItem(`hushos.photo-key-before:${userId}`, sealed);
    } catch {
        // Storage refused (full, private browsing): those photos are compared by their content.
    }
}
export function replacedPhotoKey(userId: string) {
    try {
        return localStorage.getItem(`hushos.photo-key-before:${userId}`);
    } catch {
        return null;
    }
}
/* Unless a later replacement left its own in the meantime. */
export function dropReplacedPhotoKey(userId: string, sealed: string) {
    if (replacedPhotoKey(userId) === sealed)
        localStorage.removeItem(`hushos.photo-key-before:${userId}`);
}
