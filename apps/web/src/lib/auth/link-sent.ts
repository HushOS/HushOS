import type { SignupIntent } from '@hushos/auth/protocol';

/*
 * The address a sign-up or password-reset email was sent to, kept for this tab
 * only (sessionStorage), so the next page can name it and send another; with a
 * sign-up's code, this tab's handle for it. It never goes in the URL. It goes
 * once the code is used here, or a link for the same address and purpose in this
 * tab or in another one the email opened (they hear of it on a BroadcastChannel),
 * and at sign-out (lib/account/device-data.ts).
 */

export const LINK_SENT_KEY = 'hushos-link-sent';
const CHANNEL = 'hushos-link-used';

export type Sent = {
    email: string;
    purpose: 'register' | 'recover';
    intent?: SignupIntent;
    /* This tab's half of the emailed code; without it, only the link will do. */
    handle?: string;
};
/* What a link was for. */
type Used = Pick<Sent, 'email' | 'purpose'>;

const listeners = new Set<() => void>();
const changed = () => {
    for (const listener of listeners) listener();
};

function channel() {
    try {
        return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL);
    } catch {
        return null;
    }
}

/* Goes from this tab alone: its code was used here. Another tab's address and handle are its own. */
export function dropSent() {
    try {
        sessionStorage.removeItem(LINK_SENT_KEY);
    } catch {
        /* Nothing kept. */
    }
    changed();
}

export function rememberSent(value: Sent) {
    try {
        sessionStorage.setItem(LINK_SENT_KEY, JSON.stringify(value));
    } catch {
        /* Without storage the inbox page just says "your inbox". */
    }
    changed();
}

/*
 * Another email was asked for: call with what is held now, then keep its answer with what this
 * returns. Only the last one asked for is kept, whichever answer comes last and wherever in the
 * tab it was asked: an older email's handle would make the newest code a wrong one.
 */
let asked = 0;
export function askingAgain(from: Sent) {
    const mine = ++asked;
    return (to: Sent) => mine === asked && replaceSent(from, to);
}

/*
 * Kept only while this tab still holds `from`: by the time an answer comes the person may have
 * gone on to another address.
 */
export function replaceSent(from: Sent, to: Sent) {
    if (readSent() !== JSON.stringify(from)) return false;
    rememberSent(to);
    return true;
}

/* As it is stored, so useSyncExternalStore can compare it. */
export function readSent(): string | null {
    try {
        return sessionStorage.getItem(LINK_SENT_KEY);
    } catch {
        return null;
    }
}

export function sentIn(raw: string | null, purpose?: Sent['purpose']): Sent | null {
    try {
        const parsed = raw ? (JSON.parse(raw) as Sent) : null;
        return parsed && (!purpose || parsed.purpose === purpose) ? parsed : null;
    } catch {
        return null;
    }
}

/* The server answers with the address in lower case, whatever was typed. */
function dropUsed(used: Partial<Used> | null) {
    const sent = sentIn(readSent());
    if (sent?.purpose === used?.purpose && sent?.email.toLowerCase() === used?.email?.toLowerCase())
        dropSent();
}

/*
 * A link was used: its address goes here and in every other tab of this browser that waits for
 * it. A tab waiting for another address, or for the other kind of link, keeps its own: with it
 * would go the handle its emailed code needs.
 */
export function forgetSent(used: Used) {
    dropUsed(used);
    const sender = channel();
    try {
        sender?.postMessage({ email: used.email, purpose: used.purpose });
    } catch {
        /* Other tabs keep theirs until they close or sign out. */
    } finally {
        sender?.close();
    }
}

// Any tab that ever showed the sign-up or reset form hears a link used elsewhere, wherever it is now.
if (typeof window !== 'undefined') {
    const receiver = channel();
    if (receiver) receiver.onmessage = ({ data }) => dropUsed(data as Partial<Used> | null);
    // Back from the browser's cache a page shows what it held when it was left: read it again.
    window.addEventListener('pageshow', (event) => {
        if (event.persisted) changed();
    });
}

/* For useSyncExternalStore: the inbox page follows a link used in another tab. */
export function subscribeSent(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}
