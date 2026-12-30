import { and, count, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import { mayDelete } from './deletes';
import { pathOf, walkAll, type Tx } from './drive';
import { heldBy } from './membership';
import { driveAddLinks, driveSentFiles } from './schema';

/*
 * What waits, sent through links that let people add files, where somebody deletes for good
 * (docs/editable-links-design.md 19): it goes with the folder, whoever made the link. So they are told how
 * many there are, from everybody's links, and send that back; a delete that would take more is refused whole,
 * and asked again with the number there is.
 */

/*
 * How many, and when the last of them came: the database's own text, to the microsecond and in UTC, so two compare as
 * text. Null where none waits. The moment tells one that came from one that was taken in, which leaves the number as
 * it was; the number tells those of a folder that was moved in, which may have come before.
 */
export type Waiting = { files: number; until: string | null };
export type WaitingIn = Waiting & { workspaceId: string };
export type WaitingFolder = WaitingIn & {
    nodeId: string;
    /* Itself first, then every folder above it, and which of those are in the Trash. */
    path: string[];
    trashed: string[];
};

/* By the folder its link is on. Not in one that was deleted for good, whose contents are still to follow. */
async function waitingFolders(tx: Tx, which: SQL): Promise<WaitingFolder[]> {
    const rows = await tx
        .select({
            workspaceId: driveAddLinks.workspaceId,
            nodeId: driveAddLinks.nodeId,
            files: count(),
            until: sql<string>`to_char(max(${driveSentFiles.receivedAt}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(driveSentFiles)
        .innerJoin(driveAddLinks, eq(driveAddLinks.id, driveSentFiles.linkId))
        .where(and(eq(driveSentFiles.status, 'waiting'), which))
        .groupBy(driveAddLinks.workspaceId, driveAddLinks.nodeId);
    if (!rows.length) return [];
    const walks = await walkAll(
        tx,
        rows.map(({ nodeId }) => nodeId),
    );
    return rows.flatMap((row) => {
        const walk = walks.get(row.nodeId);
        if (!walk || walk.purged) return [];
        const own = walk.node.trashed_at ? [row.nodeId] : [];
        return [{ ...row, path: pathOf(walk), trashed: [...own, ...walk.trashedAncestors] }];
    });
}

function together(workspaceId: string, folders: Waiting[]): WaitingIn {
    let files = 0;
    let until: string | null = null;
    for (const at of folders) {
        files += at.files;
        if (until === null || (at.until !== null && at.until > until)) until = at.until;
    }
    return { workspaceId, files, until };
}

/* What `userId` is told: for each folder with some that they may delete for good, in every drive they hold. */
export async function waitingCounts(userId: string) {
    return db.transaction(
        async (tx) => {
            const found = await waitingFolders(
                tx,
                inArray(driveSentFiles.workspaceId, heldBy(tx, userId)),
            );
            const told: WaitingFolder[] = [];
            for (const workspaceId of new Set(found.map((folder) => folder.workspaceId))) {
                const here = found.filter((folder) => folder.workspaceId === workspaceId);
                const ids = here.map(({ nodeId }) => nodeId);
                const theirs = await mayDelete(tx, workspaceId, userId, ids);
                told.push(...here.filter(({ nodeId }) => theirs.has(nodeId)));
            }
            return told;
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}

/*
 * A person's delete, as it goes: what they were told of, drive by drive (undefined from an app that says nothing),
 * and what is found to go with it. Looked at under each drive's lock, which every file that comes takes too, and
 * settled before the transaction commits.
 */
export type Asked = { told: WaitingIn[] | undefined; found: WaitingIn[] };
export const asked = (told: WaitingIn[] | undefined): Asked => ({ told, found: [] });

export async function lookAtDrives(tx: Tx, ask: Asked, workspaceIds: string[]) {
    if (!workspaceIds.length) return;
    const folders = await waitingFolders(tx, inArray(driveSentFiles.workspaceId, workspaceIds));
    for (const id of new Set(folders.map(({ workspaceId }) => workspaceId)))
        ask.found.push(
            together(
                id,
                folders.filter(({ workspaceId }) => workspaceId === id),
            ),
        );
}
/* Of these items and everything in them; `trash`: of all that is in the drive's Trash. */
export async function lookAtItems(
    tx: Tx,
    ask: Asked,
    workspaceId: string,
    which: ReadonlySet<string> | 'trash',
) {
    const folders = (await waitingFolders(tx, eq(driveSentFiles.workspaceId, workspaceId))).filter(
        ({ path, trashed }) =>
            which === 'trash' ? trashed.length > 0 : path.some((id) => which.has(id)),
    );
    if (folders.length) ask.found.push(together(workspaceId, folders));
}

/* More would go than they were told of: thrown, so the transaction leaves everything as it was. */
export class FilesWaitingError extends Error {
    /* An account's deletion that had stopped its plan by then. */
    planStopped = false;
    constructor(
        /* What waits now in what was to go, and nothing of anywhere else. */
        readonly waiting: WaitingIn[],
        readonly told: boolean,
    ) {
        super('More files wait than whoever deletes them was told of.');
        this.name = 'FilesWaitingError';
    }
}
export function settle({ told, found }: Asked) {
    const more = found.some(({ workspaceId, files, until }) => {
        const said = told?.find((one) => one.workspaceId.toLowerCase() === workspaceId);
        return !said || files > said.files || until! > (said.until ?? '');
    });
    if (more) throw new FilesWaitingError(found, told !== undefined);
}
