import { DriveApiError, type WaitingTold } from '@hushos/drive/api';

/* The server's refusals `files-waiting` of several requests, as one: each link once, as said last. */
export const refusedTogether = (waiting: WaitingTold[]) =>
    new DriveApiError('More files came in.', 'files-waiting', 409, {
        waiting: [...new Map(waiting.map((link) => [link.linkId, link])).values()],
    });
