import { notificationsEnv } from '@hushos/env/notifications';

/*
 * Pings to the push relay (`PUSH_RELAY_URL`, docs/push-relay.md), which the web service sends for
 * notices and the worker for a Mac's folder.
 */

/* A relay handle as the apps hand it over: 32 bytes, Base64url without padding. */
export const RELAY_HANDLE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const PING_TIMEOUT_MS = 5_000;

/*
 * One ping. The relay answers every one alike and retries nothing. `id` names the event of a
 * notice; a push for a folder carries nothing, and its id goes no further than the relay.
 */
export async function pingHandle(
    relay: string,
    handle: string,
    id: string,
    eventClass: 'security' | 'other' | 'files',
) {
    const response = await fetch(`${relay}/v1/ping`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle, id, class: eventClass }),
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
        // The relay never redirects; one that did would be sent the handle again.
        redirect: 'error',
    });
    // Nothing to read: release the connection.
    await response.body?.cancel();
    if (response.status !== 202) throw new Error(`relay ${response.status}`);
}

/*
 * Pings each handle once. A ping that fails is a device that fetches the event with the rest when
 * it next wakes, so failures are counted for the caller's log and never raised.
 */
export async function pingRelay(handles: string[], id: string, eventClass: 'security' | 'other') {
    const relay = notificationsEnv.PUSH_RELAY_URL;
    if (!relay || !handles.length) return { sent: 0, failed: 0 };
    const results = await Promise.allSettled(
        handles.map((handle) => pingHandle(relay, handle, id, eventClass)),
    );
    const failed = results.filter((result) => result.status === 'rejected').length;
    return { sent: handles.length - failed, failed };
}
