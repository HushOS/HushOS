import type { DownloadItem } from '@hushos/drive/downloads';
import { MAKING_ROOM } from '@hushos/drive/making-room';
import type { UploadItem } from '@hushos/drive/transfers';

/*
 * The transfers panel's one headline (DESIGN.md, Transfers), from what is in
 * the list. An upload waiting out a family folder's key change moves nothing:
 * it is never counted as uploading, so the panel shows no progress, bytes or
 * Pause for it, and says what it waits for. Nor does one whose drive is making room.
 */

export const WAITING_FOR_CONNECTION = 'Waiting for a connection';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/* An upload held until a family folder's key change reaches its folder; it goes on by itself. */
export function waitsForKeyChange(item: Pick<UploadItem, 'status' | 'waitingFor'>) {
    return waits(item) && item.waitingFor !== MAKING_ROOM;
}
const waits = (item: Pick<UploadItem, 'status' | 'waitingFor'>) =>
    (item.status === 'preparing' || item.status === 'completing') && Boolean(item.waitingFor);
/* One whose drive has no room until earlier versions are cleared; it goes on by itself too. */
export function waitsForRoom(item: Pick<UploadItem, 'status' | 'waitingFor'>) {
    return waits(item) && item.waitingFor === MAKING_ROOM;
}

/* One that is on its way, and waits for nothing. */
export function movesNow(item: Pick<UploadItem, 'status' | 'waitingFor'>) {
    const under = ['preparing', 'uploading', 'completing'].includes(item.status);
    return under && !waits(item);
}

/* A paused one whose bytes are being opened or checked: it goes on by itself, so it waits. */
export function opensByItself(item: Pick<UploadItem, 'status' | 'opening'>) {
    return item.status === 'paused' && item.opening === true;
}

export type HeadlineMode =
    | 'offline'
    | 'moving'
    | 'waiting'
    | 'paused'
    | 'failed'
    | 'done'
    | 'cancelled';

/*
 * The line under a headline with nothing moving. A cancelled file isn't one still to come, so it isn't
 * counted; with every other one done, the headline has said it all.
 */
export function doneLine(items: readonly { status: string }[]): string | null {
    const done = items.filter((item) => item.status === 'done').length;
    const all = items.filter((item) => item.status !== 'cancelled').length;
    return done === all ? null : `${done} of ${plural(all, 'file')}`;
}

export function transferHeadline({
    uploads,
    downloads,
    downloadsActive,
    offline,
}: {
    uploads: readonly Pick<UploadItem, 'status' | 'waitingFor' | 'opening'>[];
    downloads: readonly Pick<DownloadItem, 'status'>[];
    /* The downloads engine's own count of those moving. */
    downloadsActive: number;
    offline: boolean;
}): { title: string; mode: HeadlineMode; uploading: number; moving: number; waiting: number } {
    const waiting = uploads.filter(waitsForKeyChange).length;
    const uploading = uploads.filter(movesNow).length;
    const moving = uploading + downloadsActive;
    const count = (status: string) =>
        uploads.filter((item) => item.status === status).length +
        downloads.filter((item) => item.status === status).length;
    const opening = uploads.filter(opensByItself).length;
    const paused = count('paused') - opening;
    const failed = count('failed');
    const doneUploads = uploads.filter((item) => item.status === 'done').length;
    const doneDownloads = downloads.filter((item) => item.status === 'done').length;
    const out = (title: string, mode: HeadlineMode) => ({
        title,
        mode,
        uploading,
        moving,
        waiting,
    });
    if (moving > 0 && offline) return out(WAITING_FOR_CONNECTION, 'offline');
    if (uploading && downloadsActive)
        return out(`Transferring ${plural(moving, 'file')}`, 'moving');
    if (uploading) return out(`Uploading ${plural(uploading, 'file')}`, 'moving');
    if (downloadsActive) return out(`Downloading ${plural(downloadsActive, 'file')}`, 'moving');
    if (waiting) return out(`${plural(waiting, 'file')} waiting for a folder update`, 'waiting');
    if (uploads.some(waitsForRoom)) return out(MAKING_ROOM, 'waiting');
    if (paused) return out(`${paused} paused`, 'paused');
    if (failed) return out(`${plural(failed, 'transfer')} didn’t finish`, 'failed');
    // Copies taken up again: being opened, or with others before them.
    const queued = count('queued') + opening;
    if (queued) return out(`${plural(queued, 'file')} waiting`, 'waiting');
    const cancelled = count('cancelled');
    if (cancelled && doneUploads + doneDownloads === 0)
        return out(`${plural(cancelled, 'transfer')} cancelled`, 'cancelled');
    if (doneDownloads === 0 && doneUploads > 0)
        return out(`${plural(doneUploads, 'file')} uploaded`, 'done');
    return out(`${plural(doneUploads + doneDownloads, 'transfer')} finished`, 'done');
}
