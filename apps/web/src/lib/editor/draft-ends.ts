import type { DBSchema } from 'idb';
import { accountDatabase, type SignedOutOf } from '@/lib/account/account-database';
import { deviceSession } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';

/*
 * The drafts' database (drafts.ts), and what the end of a family does to it. The sync alone says
 * that a family ended (lib/groups/sync.ts); this is told, and no screen or editor decides it.
 *
 * `ends` holds how many times the family of each folder has ended for this account. The number
 * goes up in the transaction that deletes the folder's drafts, and a draft is written in one that
 * reads it: kept only while the number is the one its editor opened under. So whatever another tab
 * still holds (an editor open, a seal on its way, all of it asleep since) writes nothing back, with
 * nothing to tell that tab. `stay` is the stay in the family (lib/groups/store.ts) that ended last:
 * the same end told of again, after a stop or in another tab, deletes nothing kept since. A tab takes a folder's number from its own checks: read before the check
 * asks the server, and held once that check accepted the family. Let in again, the next such check
 * holds the new number, and editors opened from then on keep drafts again.
 *
 * A family whose number is in doubt (it couldn't be read, or an end found earlier isn't finished)
 * keeps no new draft, offers none, and loses none. One's own files, and files shared by somebody
 * outside a family, are no check's to hold: their editor goes by the number it finds as it opens (a
 * file of a family once left can be shared with somebody again).
 *
 * Kept apart from drafts.ts, which the families' layer must not bring along: it reads this at every check.
 */
export const DRAFTS_DATABASE = 'hushos-drafts';
const DATABASE_VERSION = 3;
/* An open waits this long: a tab of an earlier release that is asleep can hold an upgrade up for good. */
const PATIENCE_MS = 3_000;

/* Which editor session wrote a stored draft, and its how-many-th write. */
export type DraftOwner = { session: string; revision: number };
type Row = { key: string; record: string };
/* `workspace`: the worker's tag of the file's workspace; absent on drafts from before it was kept. */
type Meta = {
    key: string;
    userId: string;
    savedAt: number;
    size: number;
    workspace?: string;
} & DraftOwner;
/* By account and the worker's tag of the folder's workspace. */
type End = { key: string; ends: number; stay: string };
interface Schema extends DBSchema {
    drafts: { key: string; value: Row };
    meta: { key: string; value: Meta; indexes: { userId: string } };
    ends: { key: string; value: End };
}

/* The numbers as they were read, by row, and the stays that ended last; null while in doubt. */
export type EndsRead = { ends: ReadonlyMap<string, number>; stays: ReadonlySet<string> } | null;
/* A folder's number as this tab holds it: null in doubt, undefined where no check holds one. */
export type EndsHeld = (userId: string, workspaceId: string) => number | null | undefined;

export const endKey = (userId: string, tag: string) => `${userId.toLowerCase()}:${tag}`;

export type DraftEnds = ReturnType<typeof createDraftEnds>;

export function createDraftEnds(
    /* What the worker files a workspace's drafts under: only the unlocked account can work it out. */
    tagOf: (userId: string, workspaceId: string) => Promise<string>,
    name = DRAFTS_DATABASE,
    session?: SignedOutOf,
    patience = PATIENCE_MS,
) {
    const open = accountDatabase<Schema>(
        name,
        DATABASE_VERSION,
        (db, from) => {
            if (from < 2) {
                // Version 1 kept the time beside each record; nothing of it was released.
                if (db.objectStoreNames.contains('drafts')) db.deleteObjectStore('drafts');
                db.createObjectStore('drafts', { keyPath: 'key' });
                db.createObjectStore('meta', { keyPath: 'key' }).createIndex('userId', 'userId');
            }
            if (from < 3) db.createObjectStore('ends', { keyPath: 'key' });
        },
        session,
        patience,
    );
    const held = new Map<string, number | null>();
    /* The folders this tab holds a number of, by family: it knows them still when another tab let go of all else. */
    const families = new Map<string, { groupId: string; folders: Set<string> }>();
    // A sign-out deletes the database, numbers and all: what was held before it counts for nothing.
    const at = (userId: string, workspaceId: string) =>
        `${session?.generation() ?? 0}:${userId}:${workspaceId}`.toLowerCase();
    return {
        open,
        /* Every number kept for the account. Makes no database by asking. */
        async read(userId: string): Promise<EndsRead> {
            const rows = (await (await open.existing())?.getAll('ends')) ?? [];
            const mine = rows.filter(({ key }) => key.startsWith(endKey(userId, '')));
            return {
                ends: new Map(mine.map(({ key, ends }) => [key, ends])),
                stays: new Set(mine.map(({ stay }) => stay)),
            };
        },
        /*
         * The folders of a family a check accepted, at the numbers read before it asked. Until those
         * are in, a folder no check has held yet is in doubt.
         */
        async hold(
            userId: string,
            groupId: string,
            workspaceIds: readonly string[],
            read: EndsRead,
        ) {
            if (!workspaceIds.length) return;
            const family = at(userId, groupId);
            const mine = families.get(family) ?? { groupId, folders: new Set<string>() };
            families.set(family, mine);
            for (const id of workspaceIds) mine.folders.add(id);
            for (const id of workspaceIds)
                if (!held.has(at(userId, id))) held.set(at(userId, id), null);
            for (const id of workspaceIds) {
                // Most accounts have none, and nothing is asked of the worker for them.
                const ends = read?.ends.size
                    ? read.ends.get(endKey(userId, await tagOf(userId, id)))
                    : 0;
                // Let go of while this waited: the number is from before that end.
                if (families.get(family) !== mine) return;
                held.set(at(userId, id), read && (ends ?? 0));
            }
        },
        /*
         * The family of these folders ended, in this stay: their drafts go, whoever wrote them, and none
         * begun before is kept. Once a stay, whatever is told again. Rejects when it couldn't be done,
         * with nothing changed.
         */
        async end(userId: string, workspaceIds: readonly string[], stay: string) {
            if (!workspaceIds.length) return;
            const write = open.writing();
            const tags = new Set(
                await Promise.all(workspaceIds.map((workspaceId) => tagOf(userId, workspaceId))),
            );
            await write(async (db) => {
                const transaction = db.transaction(['drafts', 'meta', 'ends'], 'readwrite');
                const ends = transaction.objectStore('ends');
                const metas = transaction.objectStore('meta');
                const due = new Map<string, number>();
                for (const tag of tags) {
                    const row = await ends.get(endKey(userId, tag));
                    if (row?.stay !== stay) due.set(tag, (row?.ends ?? 0) + 1);
                }
                const rows = await metas.index('userId').getAll(userId.toLowerCase());
                const gone = rows.filter(({ workspace }) => workspace && due.has(workspace));
                await Promise.all([
                    ...gone.flatMap(({ key }) => [
                        metas.delete(key),
                        transaction.objectStore('drafts').delete(key),
                    ]),
                    ...[...due].map(([tag, count]) =>
                        ends.put({ key: endKey(userId, tag), ends: count, stay }),
                    ),
                    transaction.done,
                ]);
            });
            // Not a folder of a family of this account's until a check says so again.
            for (const id of workspaceIds) held.delete(at(userId, id));
        },
        /* The families this tab holds numbers of. */
        holds: (userId: string) =>
            [...families].flatMap(([key, { groupId }]) =>
                key.startsWith(at(userId, '')) ? [groupId] : [],
            ),
        /* This tab heard that the family ended, whichever tab deleted its drafts: nobody's until a check says so again. */
        letGo(userId: string, groupId: string) {
            const key = at(userId, groupId);
            for (const id of families.get(key)?.folders ?? []) held.delete(at(userId, id));
            families.delete(key);
        },
        /* What an editor opening now writes under, whatever a later check holds. */
        opened(): EndsHeld {
            const numbers = new Map(held);
            return (userId, workspaceId) => numbers.get(at(userId, workspaceId));
        },
    };
}

let shared: DraftEnds | undefined;
/* This browser's. */
export const draftEnds = () =>
    (shared ??= createDraftEnds(
        async (userId, workspaceId) =>
            (await authClient.rpc('driveDraftWorkspaceTag', { userId, workspaceId })).tag,
        DRAFTS_DATABASE,
        deviceSession,
    ));
