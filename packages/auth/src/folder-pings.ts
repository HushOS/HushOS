import { randomUUID } from 'node:crypto';
import { notificationsRepository } from '@hushos/db';
import { notificationsEnv } from '@hushos/env/notifications';
import { pingHandle } from './relay';

/* Pings sent to the relay at once. */
const AT_ONCE = 20;
/* How many such batches in one run, so the worker's next one isn't put off for ever. */
const ROUNDS = 25;

/* Whether this server tells a Mac that its folder changed: the same two settings as for notices. */
export function folderPingsOn() {
    return notificationsEnv.NOTIFICATIONS_ENABLED && notificationsEnv.PUSH_RELAY_URL !== null;
}

/*
 * Tells every Mac whose drive changed since it was last told (docs/push-relay.md, `files`). Run
 * every few seconds by the worker, which finds a change however it was made: no write has to
 * remember to say so. One the relay didn't take, or whose worker stopped, is told again after the
 * half minute: only what the relay took is marked told.
 */
export async function pingChangedFolders() {
    const relay = notificationsEnv.PUSH_RELAY_URL;
    if (!folderPingsOn() || !relay) return { sent: 0, failed: 0 };
    let sent = 0;
    let failed = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
        // Only as many as go now: held while others are sent, one would be taken again meanwhile.
        const due = await notificationsRepository.takeFolderPings(new Date(), AT_ONCE);
        const results = await Promise.allSettled(
            due.map((ping) => pingHandle(relay, ping.handle, randomUUID(), 'files')),
        );
        const taken = due.filter((_, index) => results[index]!.status === 'fulfilled');
        await notificationsRepository.folderPingsTaken(taken);
        sent += taken.length;
        failed += due.length - taken.length;
        // None left, or a relay that takes none: the rest wait for the next run.
        if (due.length < AT_ONCE || taken.length === 0) break;
    }
    return { sent, failed };
}
