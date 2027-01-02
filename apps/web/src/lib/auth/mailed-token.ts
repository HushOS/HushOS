import { useEffect, useSyncExternalStore } from 'react';

/*
 * The one-time token of a mailed invitation, `#invite=<token>`: after the `#`, so it never reaches
 * a server log. The page that opens it keeps it in the tab (sessionStorage, under a name of that
 * page's own) and takes it out of the address.
 */

const fromHash = () => /(?:^#|&)invite=([A-Za-z0-9_-]+)/.exec(window.location.hash)?.[1] ?? null;

/* The token from the address, or the one this tab kept: read only, so it can be a snapshot. */
function readToken(name: MailedToken) {
    const inHash = fromHash();
    if (inHash) return inHash;
    try {
        return window.sessionStorage.getItem(name);
    } catch {
        return null;
    }
}

/* Keeps the token in this tab and takes it out of the address bar and history. */
function keepToken(name: MailedToken) {
    const inHash = fromHash();
    if (!inHash) return;
    try {
        window.sessionStorage.setItem(name, inHash);
        window.history.replaceState(
            window.history.state,
            '',
            window.location.pathname + window.location.search,
        );
    } catch {
        /* No storage: the token stays in the address, where it was. */
    }
}

const subscribe = (onChange: () => void) => {
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
};

/* `undefined` on the server and while hydrating: only the browser has the fragment. */
export function useMailedToken(name: MailedToken) {
    const token = useSyncExternalStore(
        subscribe,
        () => readToken(name),
        () => undefined,
    );
    useEffect(() => keepToken(name), [name, token]);
    return token;
}

export function forgetMailedToken(name: MailedToken) {
    try {
        window.sessionStorage.removeItem(name);
    } catch {
        /* Nothing kept. */
    }
}

export type MailedToken = 'hushos.invite' | 'hushos.affiliate-invite';
