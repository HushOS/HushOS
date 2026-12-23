import { cleanSenderName } from '@hushos/crypto/short-text';

/*
 * The name somebody types on a link's page (docs/editable-links-design.md, "A name the sender
 * types"). It stays in this browser only while "Remember my name" is ticked, for these pages alone.
 */
const STORAGE = 'hushos.sender-name';

/* What is wrong with it as typed, or ''. */
export function nameError(typed: string) {
    try {
        cleanSenderName(typed);
        return '';
    } catch (error) {
        return error instanceof Error ? error.message : 'Try another name.';
    }
}
/* The name that goes with a file; null for none, and for one that can't be sent. */
export const nameToSend = (typed: string) => (nameError(typed) ? null : cleanSenderName(typed));

export function rememberedName() {
    try {
        return nameToSend(localStorage.getItem(STORAGE) ?? '');
    } catch {
        return null;
    }
}
/* Null forgets it. */
export function rememberName(name: string | null) {
    try {
        if (name) localStorage.setItem(STORAGE, name);
        else localStorage.removeItem(STORAGE);
    } catch {
        /* Private windows and blocked storage just don't remember. */
    }
}
