import { KEY_CHANGE_PENDING, OLDER_FOLDER_KEY, OLDER_WORKSPACE_KEY } from '@hushos/crypto/protocol';

/*
 * The crypto worker refuses a write in a family folder a key change has not
 * reached yet with KEY_CHANGE_PENDING (docs/groups-design.md 2.10), a sentence
 * both twins match exactly and so can't be reworded where it is thrown. Uploads
 * wait it out ("Updating this folder…"); anything else (a new folder, a
 * rename, a move or copy) says it in the person's words, with what to do.
 * Kept free of the drive client so the families pages and the join page can
 * use it too.
 */
export const KEY_CHANGE_WAIT = 'This folder is being updated. Try again in a moment.';

/* The worker's sentences for a key change this device hasn't followed yet, on a write and on opening. */
export const KEY_CHANGES = [KEY_CHANGE_PENDING, OLDER_WORKSPACE_KEY, OLDER_FOLDER_KEY];

/* A worker's sentence as the person reads it: only the exact key-change refusals are reworded. */
export function keyChangeWords(message: string) {
    return KEY_CHANGES.includes(message) ? KEY_CHANGE_WAIT : message;
}
