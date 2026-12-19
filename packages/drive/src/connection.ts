import { openDB, type DBSchema, type IDBPDatabase, type OpenDBCallbacks } from 'idb';

/*
 * One IndexedDB connection, opened on first use and kept, which lets go whenever it can no
 * longer serve: another tab (or this one) deleting or upgrading the database, the browser
 * closing it on its own (WebKit does when its storage process goes away), or an open that
 * failed. The next call opens a fresh one. A late event from a connection already replaced
 * never drops its successor. `forget` lets go of one a caller found refusing work (WebKit can
 * close one without telling it): the next call opens a fresh one; the old one still closes
 * itself for another tab's deletion. `existing` is the database as it is, or null when there is
 * none, and never makes one: for reads, clearing, and what must not bring back one that was deleted.
 * `deleted` is told when the database is deleted from under the connection kept.
 */
export function cachedConnection<Schema extends DBSchema>(
    name: string,
    version: number | undefined,
    upgrade: OpenDBCallbacks<Schema>['upgrade'],
    deleted?: () => void,
): (() => Promise<IDBPDatabase<Schema>>) & {
    forget(stale: Promise<IDBPDatabase<Schema>>): void;
    existing(): Promise<IDBPDatabase<Schema> | null>;
} {
    let database: Promise<IDBPDatabase<Schema>> | undefined;
    /* Connections already let go of: one closed as it opened is never kept. */
    const closed = new WeakSet<object>();
    function connect(made: OpenDBCallbacks<Schema>['upgrade']) {
        const opening: Promise<IDBPDatabase<Schema>> = openDB<Schema>(name, version, {
            upgrade: made,
            blocking(_current, next, event) {
                (event.target as IDBDatabase).close();
                closed.add(opening);
                if (database === opening) database = undefined;
                if (next === null) deleted?.();
            },
            terminated() {
                closed.add(opening);
                if (database === opening) database = undefined;
            },
        });
        return opening;
    }
    const get = () => {
        if (database) return database;
        const opening = connect(upgrade);
        database = opening;
        opening.catch(() => {
            if (database === opening) database = undefined;
        });
        return opening;
    };
    return Object.assign(get, {
        forget(stale: Promise<IDBPDatabase<Schema>>) {
            if (database === stale) database = undefined;
        },
        async existing(): Promise<IDBPDatabase<Schema> | null> {
            if (database) return database;
            let none = false;
            const opening = connect((db, from, to, tx, event) => {
                if (from !== 0) return upgrade?.(db, from, to, tx, event);
                // Undone, the browser makes no database, and the open fails.
                none = true;
                tx.done.catch(() => {});
                tx.abort();
            });
            try {
                await opening;
            } catch (error) {
                if (none) return null;
                throw error;
            }
            if (closed.has(opening)) return this.existing();
            // Opened by another call meanwhile: one connection is kept.
            if (database) (await opening).close();
            else database = opening;
            return database;
        },
    });
}

/* Whether there is a database by this name, where the browser may not list them: asked without making it. */
export async function databaseExists(name: string) {
    const db = await cachedConnection(name, undefined, undefined).existing();
    db?.close();
    return db !== null;
}
