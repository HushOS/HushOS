import { cachedConnection } from '@hushos/drive/connection';
import type { DBSchema, IDBPDatabase, OpenDBCallbacks } from 'idb';

/*
 * A database of an account's own that only a sign-out deletes (lib/account/device-data.ts): the
 * families', the contact and family guards', the drafts'. One connection, kept as the tree
 * mirror's is. `session` (lib/account/device-session.ts) keeps it deleted: a sign-out in another
 * tab reaches this one as the deletion itself, whether or not it heard the announcement, and from
 * either on nothing opens it, which would make it again, until someone signs in here.
 *
 * Work that waits before it writes (a seal in the worker) writes through the connection it began
 * with: one a sign-out closed writes nowhere, even once the next account signed in.
 */
export type SignedOutOf = { open(): boolean; signedOut(): void };

export function accountDatabase<Schema extends DBSchema>(
    name: string,
    version: number,
    upgrade: OpenDBCallbacks<Schema>['upgrade'],
    session?: SignedOutOf,
): () => Promise<IDBPDatabase<Schema>> {
    const open = cachedConnection<Schema>(name, version, upgrade, () => session?.signedOut());
    return async () => {
        if (session && !session.open()) throw new Error('This browser is signed out.');
        return open();
    };
}
