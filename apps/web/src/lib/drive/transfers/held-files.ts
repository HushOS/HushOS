import { passing } from '@hushos/drive/api';
import type { DriveNode, FolderListing } from '@hushos/drive/client';
import type { Dropped } from '@/lib/drive/transfers/dropped-files';

/*
 * Files given to a folder whose page still waits for it: its family's check is out, or this device
 * hasn't caught up. What was dropped is read there and then, and stays with the folder it was
 * dropped on, wherever the person goes meanwhile; nothing is sealed or sent before the folder's own
 * answer is in. Kept free of the drive client, so it is tested on its own.
 */

/* The folder on screen as files were given to it. */
export type HeldPlace = {
    folderId: string;
    /* In one of the family's folders, rather than one's own files or what others shared. */
    family: boolean;
    /* Which of them; null while the page is still finding out. */
    workspaceId: string | null;
};
/* The folder as it may be added to now, and what it holds. */
export type FolderReady = Pick<FolderListing, 'folder' | 'children'>;

/* The folder takes nothing, or couldn't be asked: nothing of what was given went up. */
export class NothingUploaded extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'NothingUploaded';
    }
}
/* No answer to go by yet, whatever its words: asked again until there is one, and told only if none comes. */
export class NotYet extends Error {
    constructor(message = TOOK_TOO_LONG) {
        super(message);
        this.name = 'NotYet';
    }
}
export const TOOK_TOO_LONG = 'This folder took too long to open. Try again.';
const ANOTHER_FOLDER = 'HushOS answered with a different folder.';

/*
 * The folder by an answer the server gives now, or null while it isn't open here yet. A family's is
 * looked for among the folders open here until its page has found it, and its family is checked
 * first: what a page draws before that is this device's own copy. The listing is asked for after the
 * check, and nothing at all once the files are nobody's (`wanted`). Throws for one that takes nothing.
 */
export async function folderNow(
    place: HeldPlace,
    drive: {
        /* The family folder a client open here has listed the folder in. */
        spaceOf: (folderId: string) => string | null;
        refusedNow: (
            workspaceId: string,
            wanted: () => boolean,
        ) => Promise<{ refused: string | null } | null>;
        list: (folderId: string, workspaceId: string | null) => Promise<FolderReady>;
        inShare: (folder: DriveNode) => boolean;
        /* Someone else's folder as it may be written now: throws where this person may not. */
        sharedNow: (folder: DriveNode) => Promise<FolderReady>;
        refuseWrite: (folder: DriveNode) => string | null;
        waitsForKeyChange: (folder: DriveNode) => boolean;
    },
    wanted: () => boolean = () => true,
): Promise<FolderReady | null> {
    let workspaceId: string | null = null;
    if (place.family) {
        workspaceId = place.workspaceId ?? drive.spaceOf(place.folderId);
        const answer = workspaceId && (await drive.refusedNow(workspaceId, wanted));
        if (!answer || !wanted()) return null;
        if (answer.refused) throw new NothingUploaded(answer.refused);
    }
    const listed = await drive.list(place.folderId, workspaceId);
    if (!wanted()) return null;
    const { folder } = listed;
    if (folder.id !== place.folderId || (workspaceId && folder.workspaceId !== workspaceId))
        throw new NothingUploaded(ANOTHER_FOLDER);
    // Its key changed since the check, or its owner has yet to pass on the new one.
    if (folder.openError) throw new NotYet(folder.openError);
    if (drive.inShare(folder)) return drive.sharedNow(folder);
    // A key change on its way to the folder is waited for in the queue, as for any upload.
    const refused = drive.refuseWrite(folder);
    if (refused && !drive.waitsForKeyChange(folder)) throw new NothingUploaded(refused);
    return listed;
}

const SAY_AFTER_MS = 1_000;
const GIVE_UP_MS = 60_000;
/* A folder that isn't open here yet is looked at again; a server that didn't answer is asked again later. */
const LOOK_AGAIN_MS = 250;
const ASK_AGAIN_MS = 5_000;

/* No answer, rather than a no. A family's requests say a server in trouble by its status alone. */
function unanswered(error: unknown) {
    const { status } = (error ?? {}) as { status?: unknown };
    const trouble = typeof status === 'number' && (status >= 500 || status === 429);
    return trouble || error instanceof NotYet || passing(error) !== null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/*
 * `gathered` handed to `add` once `look` finds the folder ready. A lock, a sign-out or another
 * account since (`holds` no longer) lets go of them without a word. Throws NothingUploaded when the
 * folder refuses them, or gives no answer in time.
 */
export async function addOnceReady<T>(
    gathered: Promise<Dropped>,
    {
        look,
        holds,
        onSession,
        say,
        add,
    }: {
        /* `wanted`: whether the answer is still waited for, to ask nothing more once it isn't. */
        look: (wanted: () => boolean) => Promise<FolderReady | null>;
        /* Whether the session the files were given in is still the one here. */
        holds: () => boolean;
        /* Told as `holds` may answer otherwise, by a lock or a sign-out in any tab; returns what stops that. */
        onSession: (listener: () => void) => () => void;
        /* Says that it waits; returns what takes that back. */
        say: () => () => void;
        add: (ready: FolderReady, dropped: Dropped) => Promise<T>;
    },
): Promise<T | undefined> {
    // Files that can't be read are told of below, once the folder has answered.
    gathered.catch(() => {});
    let waiting = true;
    let failed: unknown = new NothingUploaded(TOOK_TOO_LONG);
    const wanted = () => waiting && holds();
    const looking = async () => {
        while (wanted()) {
            let pause = LOOK_AGAIN_MS;
            try {
                const ready = await look(wanted);
                if (ready) return ready;
            } catch (error) {
                if (!unanswered(error)) throw error;
                failed = error;
                pause = ASK_AGAIN_MS;
            }
            await sleep(pause);
        }
        return null;
    };
    const found = looking();
    // One that fails after the wait is over is nobody's any more.
    found.catch(() => {});
    const stops: (() => void)[] = [];
    let ready: FolderReady | null;
    try {
        ready = await Promise.race([
            found,
            new Promise<null>((resolve) => {
                stops.push(
                    onSession(() => {
                        if (!holds()) resolve(null);
                    }),
                );
            }),
            new Promise<never>((_, reject) => {
                const late = setTimeout(() => reject(failed), GIVE_UP_MS);
                const notice = setTimeout(() => stops.push(say()), SAY_AFTER_MS);
                stops.push(() => {
                    clearTimeout(late);
                    clearTimeout(notice);
                });
            }),
        ]);
    } catch (error) {
        if (!holds() || isEmpty(await gathered)) return undefined;
        if (error instanceof NothingUploaded) throw error;
        throw new NothingUploaded(error instanceof Error ? error.message : TOOK_TOO_LONG, {
            cause: error,
        });
    } finally {
        waiting = false;
        for (const stop of stops) stop();
    }
    const dropped = await gathered;
    if (!ready || !holds() || isEmpty(dropped)) return undefined;
    return add(ready, dropped);
}

/* Only hidden files, or none: nothing to add, and nothing to say. */
export const isEmpty = (dropped: Dropped) => !dropped.files.length && !dropped.folders.length;
