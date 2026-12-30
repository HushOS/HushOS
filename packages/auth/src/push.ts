import { authRepository, notificationsRepository } from '@hushos/db';
import type { NotificationKind } from '@hushos/db/schema';
import { log as serverLog } from '@hushos/logging';
import { allEnded } from './after-reply';
import { pingRelay } from './relay';
import { makeVapidKeys, sendWebPush, vapidKeys, type VapidKeys } from './webpush';

/*
 * Pushing a recorded event to the devices it is for (docs/devices-design.md 5): the relay for the apps, a
 * browser's own push service for a browser. The web service does it for what a request brings, and the worker for
 * what time does (a family's stand-in, docs/groups-design.md 3.7), so nothing here reads the web's settings.
 */

/*
 * Pings the devices an event is for. One that isn't reached finds it with the rest as it wakes.
 * `appOrigin`: what a browser's push service is told of who sends (VAPID); without it browsers aren't pushed.
 */
export async function pingDevices(
    recorded: notificationsRepository.RecordedEvent,
    kind: NotificationKind,
    appOrigin: string | null,
) {
    const [pinged, pushed] = await allEnded([
        pingRelay(recorded.handles, recorded.id, recorded.class),
        appOrigin
            ? pushToBrowsers(appOrigin, recorded.webPush, recorded.id, recorded.class)
            : Promise.resolve({ sent: 0, failed: 0, gone: 0 }),
    ]);
    // The counts only: a relay or push service that answers badly is the operator's to see.
    if (pinged.failed || pushed.failed)
        serverLog.warn({
            message: 'Some notification pings failed.',
            notifications: { kind, relay: pinged, webPush: pushed },
        });
    return { id: recorded.id, ...pinged, webPush: pushed };
}

let vapid: Promise<VapidKeys> | undefined;
/* This server's VAPID keys, made and stored at first use (docs/devices-design.md 5). */
export function vapidKeysOnce() {
    vapid ??= authRepository
        .ensureServerSecret('webpush-vapid', () => JSON.stringify(makeVapidKeys()))
        .then((stored) =>
            vapidKeys(JSON.parse(stored) as { privateKey: string; publicKey: string }),
        )
        .catch((error: unknown) => {
            vapid = undefined;
            throw error;
        });
    return vapid;
}

/* Pushes the event id to each browser; a subscription its push service dropped is deleted. */
async function pushToBrowsers(
    appOrigin: string,
    targets: notificationsRepository.WebPushTarget[],
    id: string,
    eventClass: 'security' | 'other',
) {
    if (!targets.length) return { sent: 0, failed: 0, gone: 0 };
    const keys = await vapidKeysOnce();
    const outcomes = await allEnded(
        targets.map(async (target) => {
            const outcome = await sendWebPush(
                keys,
                appOrigin,
                target,
                id,
                eventClass === 'security' ? 'high' : 'normal',
            );
            if (outcome === 'gone')
                await notificationsRepository.dropWebSubscription(target.deviceId, target.endpoint);
            return outcome;
        }),
    );
    return {
        sent: outcomes.filter((o) => o === 'delivered').length,
        failed: outcomes.filter((o) => o === 'failed').length,
        gone: outcomes.filter((o) => o === 'gone').length,
    };
}
