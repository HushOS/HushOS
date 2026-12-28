import { cachedConnection } from '@hushos/drive/connection';
import type { DBSchema, IDBPDatabase, OpenDBCallbacks } from 'idb';
import { within } from '@/lib/account/device-data';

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
 *
 * `patience`: how long an open is waited for. Tabs close theirs when a newer version asks
 * (`versionchange`), but one asleep never hears it, and the open then waits as long as that tab does.
 * The open goes on, and whoever asks once it is through gets it.
 */
export type SignedOutOf = { open(): boolean; generation(): number; signedOut(): void };
type Work<Schema extends DBSchema, T> = (db: IDBPDatabase<Schema>) => Promise<T>;

const BUSY = 'Device storage is busy in another tab.';

/* A connection closed under a write: refused before it began, or undone whole. */
const closedUnder = (error: unknown) =>
    error instanceof DOMException &&
    (error.name === 'InvalidStateError' || error.name === 'AbortError');

export function accountDatabase<Schema extends DBSchema>(
    name: string,
    version: number,
    upgrade: OpenDBCallbacks<Schema>['upgrade'],
    session?: SignedOutOf,
    patience?: number,
): (() => Promise<IDBPDatabase<Schema>>) & {
    writing(): <T>(work: Work<Schema, T>) => Promise<T>;
    /* The database as it is, or null when there is none: never makes one by asking. */
    existing(): Promise<IDBPDatabase<Schema> | null>;
} {
    const connection = cachedConnection<Schema>(name, version, upgrade, () => session?.signedOut());
    const signedIn = <T>(opening: () => Promise<T>) =>
        session && !session.open()
            ? Promise.reject<T>(new Error('This browser is signed out.'))
            : opening();
    const patiently = <T>(opening: Promise<T>) =>
        patience === undefined ? opening : within(opening, patience, BUSY);
    const open = () => signedIn(connection);
    return Object.assign(() => patiently(open()), {
        existing: () => patiently(signedIn(() => connection.existing())),
        writing() {
            const generation = session?.generation();
            const opening = open();
            opening.catch(() => {});
            return async <T>(work: Work<Schema, T>) => {
                let failed = true;
                try {
                    const db = await patiently(opening);
                    failed = false;
                    return await work(db);
                } catch (error) {
                    if (!failed && !closedUnder(error)) throw error;
                    // Still waiting for its turn: a second open would only wait behind it.
                    if (failed && error instanceof Error && error.message === BUSY) throw error;
                    if (session?.generation() !== generation) throw error;
                    connection.forget(opening);
                    return work(await patiently(open()));
                }
            };
        },
    });
}
