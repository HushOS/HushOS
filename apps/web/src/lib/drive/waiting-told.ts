import { DriveApiError, type WaitingIn, type WaitingTold } from '@hushos/drive/api';

/*
 * What somebody is told waits, sent through links, in what they are about to delete for good, drive by drive:
 * sent back with the delete, which the server refuses where more does (@hushos/drive/api, WaitingTold).
 */

/* Folders' counts put together, one for each drive. The latest moment, as text (they compare as text). */
export function byDrive(folders: WaitingIn[]): WaitingIn[] {
    const drives = new Map<string, WaitingIn>();
    for (const { workspaceId, files, until } of folders) {
        const so = drives.get(workspaceId);
        drives.set(workspaceId, {
            workspaceId,
            files: (so?.files ?? 0) + files,
            until: so?.until && (!until || so.until > until) ? so.until : until,
        });
    }
    return [...drives.values()];
}
export function toldIn(told: WaitingIn[], workspaceId: string): WaitingTold {
    const { files, until } = told.find((one) => one.workspaceId === workspaceId) ?? {
        files: 0,
        until: null,
    };
    return { files, until };
}
/* The server's refusal, of several requests. */
export const refusedTogether = (waiting: WaitingIn[]) =>
    new DriveApiError('More files came in.', 'files-waiting', 409, { waiting: byDrive(waiting) });
