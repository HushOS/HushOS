import type { UploadSession } from '@hushos/drive/transfers';
import { authClient } from '@/lib/auth/auth-client';
import { onSignedOutElsewhere } from '@/lib/account/device-data';

type AuthStore = {
    subscribe(
        listener: (
            state: { unlockedUserId: string | null },
            previous: { unlockedUserId: string | null },
        ) => void,
    ): () => void;
};

/*
 * Whether this tab may start work that writes what the device keeps for an account, and for
 * which session. A sign-out, in this tab or heard from another, shuts it and moves the
 * generation on; only a sign-in opens it again: the account unlocking anew, which after a
 * sign-out takes a new session (there is no saved unlock left to restore). Work that runs a
 * while before it writes (a copy reading its bytes, a move) takes the generation as it starts
 * and is refused when a sign-out came in between, even if someone signed in again since.
 */
export function createDeviceSession(store: AuthStore): UploadSession & {
    signedOut(): void;
    unlocks(): number;
    onSignedOut(listener: () => void): () => void;
} {
    const listeners = new Set<() => void>();
    let generation = 0;
    let open = true;
    let unlocks = 0;
    store.subscribe((state, previous) => {
        if (state.unlockedUserId !== previous.unlockedUserId) unlocks++;
        if (!open && state.unlockedUserId && state.unlockedUserId !== previous.unlockedUserId)
            open = true;
    });
    return {
        open: () => open,
        generation: () => generation,
        /* Moves on at every lock and every unlock: an upload outlives those, a confirmed deletion doesn't (`holdSession`). */
        unlocks: () => unlocks,
        signedOut() {
            generation++;
            open = false;
            for (const listener of listeners) listener();
        },
        /*
         * Told of every sign-out, however this tab heard of it: what a module keeps of the account in
         * memory goes. Returns what stops that, for work that ends sooner.
         */
        onSignedOut: (listener) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
    };
}

/*
 * The session as it is now, held: the answer says whether it is still the one here. A sign-out that
 * starts (in any tab), a lock, or anyone signing in since ends it for good: the same person
 * unlocking again doesn't revive it.
 */
export function holdSession(
    session: UploadSession & { unlocks(): number },
    account: () => string | null,
) {
    const generation = session.generation();
    const unlocks = session.unlocks();
    const held = account();
    return () =>
        held !== null &&
        session.open() &&
        session.generation() === generation &&
        session.unlocks() === unlocks &&
        account() === held;
}

export const deviceSession = createDeviceSession(authClient.store);
export const sessionNow = () =>
    holdSession(deviceSession, () => authClient.store.getState().unlockedUserId);
onSignedOutElsewhere(() => deviceSession.signedOut());
