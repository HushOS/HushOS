import { cachedConnection } from '@hushos/drive/connection';
import type { DBSchema, IDBPDatabase, OpenDBCallbacks } from 'idb';

/*
 * A database of an account's own that only a sign-out deletes (lib/account/device-data.ts): the
 * families', the contact and family guards', the drafts'. One connection, kept as the tree
 * mirror's is. `session` (lib/account/device-session.ts) keeps it deleted: a sign-out in another
 * tab reaches this one as the deletion itself, whether or not it heard the announcement, and from
 * either on nothing opens it, which would make it again, until someone signs in here.
 *
 * Work that waits before it writes (a seal in the worker) begins with `writing`, and writes through the
 * connection it began with: one a sign-out closed writes nowhere, even once the next account signed
 * in. One the browser closed by itself meanwhile (WebKit does) is tried once more on a fresh one, as
 * long as no sign-out came between: nothing of the first try was kept, and a draft sealed at a lock
 * has no other chance.
 */
export type SignedOutOf = { open(): boolean; generation(): number; signedOut(): void };
type Work<Schema extends DBSchema, T> = (db: IDBPDatabase<Schema>) => Promise<T>;

/* A connection closed under a write: refused before it began, or undone whole. */
const closedUnder = (error: unknown) =>
    error instanceof DOMException &&
    (error.name === 'InvalidStateError' || error.name === 'AbortError');

export function accountDatabase<Schema extends DBSchema>(
    name: string,
    version: number,
    upgrade: OpenDBCallbacks<Schema>['upgrade'],
    session?: SignedOutOf,
): (() => Promise<IDBPDatabase<Schema>>) & {
    writing(): <T>(work: Work<Schema, T>) => Promise<T>;
} {
    const connection = cachedConnection<Schema>(name, version, upgrade, () => session?.signedOut());
    const open = () =>
        session && !session.open()
            ? Promise.reject<IDBPDatabase<Schema>>(new Error('This browser is signed out.'))
            : connection();
    return Object.assign(open, {
        writing() {
            const generation = session?.generation();
            const opening = open();
            opening.catch(() => {});
            return async <T>(work: Work<Schema, T>) => {
                let failed = true;
                try {
                    const db = await opening;
                    failed = false;
                    return await work(db);
                } catch (error) {
                    if (!failed && !closedUnder(error)) throw error;
                    if (session?.generation() !== generation) throw error;
                    connection.forget(opening);
                    return work(await open());
                }
            };
        },
    });
}
