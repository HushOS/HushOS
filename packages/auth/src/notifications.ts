import { authRepository, notificationsRepository, recordLinkNotices } from '@hushos/db';
import type { NotificationData, NotificationKind } from '@hushos/db/schema';
import { notificationsEnv } from '@hushos/env/notifications';
import { log as serverLog } from '@hushos/logging';
import { authEnv } from '@hushos/env/auth';
import { allEnded } from './after-reply';
import { hash } from './internal';
import { pingRelay, RELAY_HANDLE_PATTERN } from './relay';
import { getSession } from './server';
import { AuthError } from './tokens';
import {
    isPushEndpoint,
    isSubscriptionKey,
    makeVapidKeys,
    sendWebPush,
    vapidKeys,
    type VapidKeys,
} from './webpush';

/*
 * Notifications (docs/devices-design.md 5). Each event is a row; a push only names it, and the
 * device fetches it over its own session. Pings for the apps go to the relay
 * (`PUSH_RELAY_URL`, docs/push-relay.md); browsers' go straight to their push service, signed
 * with this server's VAPID key (webpush.ts).
 *
 * On by default; with NOTIFICATIONS_ENABLED=false nothing is recorded and the routes answer 501.
 */

export { RELAY_HANDLE_PATTERN };

export function notificationsEnabled() {
    return notificationsEnv.NOTIFICATIONS_ENABLED;
}

/*
 * Records an event for one account and pings its registered devices. Callers send it after the
 * action, as they do the email: the action already happened, so nothing here is raised.
 */
export async function notify<K extends NotificationKind>(
    userId: string,
    kind: K,
    data: NotificationData[K],
    /* The one device the event is for: no other is pinged for it or handed it. */
    onlyDeviceId?: string | null,
) {
    if (!notificationsEnabled()) return null;
    const recorded = await notificationsRepository.recordEvent({
        userId,
        kind,
        data,
        onlyDeviceId,
    });
    return recorded && ping(recorded, kind);
}

/* Pings the account's devices for a security event that was stored with what it tells of. */
export async function pingStored(userId: string, id: string, kind: NotificationKind) {
    const targets = await notificationsRepository.securityTargets(userId);
    return ping({ id, class: 'security', ...targets }, kind);
}

/* Pings the devices an event is for. One that isn't reached finds it with the rest as it wakes. */
async function ping(recorded: notificationsRepository.RecordedEvent, kind: NotificationKind) {
    const [pinged, pushed] = await allEnded([
        pingRelay(recorded.handles, recorded.id, recorded.class),
        pushToBrowsers(recorded.webPush, recorded.id, recorded.class),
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
function vapidKeysOnce() {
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
                authEnv.APP_ORIGIN,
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

/* GET /api/notifications/web-push-key: the public key a browser subscribes with. */
export async function getWebPushKey(sessionToken: string | null) {
    await requireAccount(sessionToken);
    return { publicKey: (await vapidKeysOnce()).publicKey };
}

/*
 * An invitation to a family, to the account its address belongs to (if any). The push says only
 * that there is one: the family's name is the inviter's words, and anyone can invite any address,
 * so they never reach the lock screen.
 */
export async function notifyFamilyInvitation(email: string, groupId: string, invitationId: string) {
    if (!notificationsEnabled()) return;
    const userId = await notificationsRepository.accountIdByEmail(email.trim().toLowerCase());
    if (userId) await notify(userId, 'family-invitation', { groupId, invitationId });
}

/* Someone accepted an invitation and waits to be let in: each member who can let them in is told. */
export async function notifyFamilyWaiting(groupId: string, waitingUserId: string) {
    if (!notificationsEnabled()) return;
    const holders = await notificationsRepository.memberHoldersOf(groupId);
    await allEnded(
        holders
            .filter((userId) => userId !== waitingUserId)
            .map((userId) => notify(userId, 'family-waiting', { groupId, waitingUserId })),
    );
}

/*
 * What there is to say about links that let people add files, of any of them: so what a process that
 * stopped left unsaid goes with the next (packages/db/src/link-notices.ts).
 */
export async function notifyAboutLinks() {
    if (!notificationsEnabled()) return;
    await recordLinkNotices((events) => allEnded(events.map((event) => ping(event, event.kind))));
}

/* ------------------------------------------------------------------------- */
/* The routes (/api/notifications)                                            */
/* ------------------------------------------------------------------------- */

function requireEnabled() {
    if (!notificationsEnabled())
        throw new AuthError('Notifications are not available on this server.', 501);
}

/* The signed-in device: notifications are per device, so a session without one has nothing here. */
async function requireDevice(sessionToken: string | null) {
    requireEnabled();
    const session = await getSession(sessionToken);
    if (!session) throw new AuthError('Sign in to manage notifications.', 401);
    if (!session.device)
        throw new AuthError('Set up this device before turning on notifications.', 409);
    return { userId: session.user.id, deviceId: session.device.id };
}

/* PUT /api/notifications/registration: this device's relay handle, replacing any it had. */
export type PushRegistration =
    | { kind: 'relay'; handle: string }
    | {
          kind: 'webpush';
          subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
      };

export async function registerForNotifications(
    sessionToken: string | null,
    registration: PushRegistration,
) {
    const { userId, deviceId } = await requireDevice(sessionToken);
    if (registration.kind === 'relay') {
        if (!RELAY_HANDLE_PATTERN.test(registration.handle))
            throw new AuthError('That is not a push handle.');
        await notificationsRepository.putRegistration({
            userId,
            deviceId,
            target: { handle: registration.handle },
        });
    } else {
        const { endpoint } = registration.subscription;
        // Base64url without padding, as some browsers send it padded.
        const keys = {
            p256dh: registration.subscription.keys.p256dh.replace(/=+$/, ''),
            auth: registration.subscription.keys.auth.replace(/=+$/, ''),
        };
        // Only the browsers' own push services: else this server would post wherever a client said.
        if (!isPushEndpoint(endpoint))
            throw new AuthError('This browser’s push service isn’t one HushOS can reach.');
        if (
            !/^[A-Za-z0-9_-]{87}$/.test(keys.p256dh) ||
            !/^[A-Za-z0-9_-]{22}$/.test(keys.auth) ||
            !isSubscriptionKey(keys.p256dh, keys.auth)
        )
            throw new AuthError('That is not a push subscription.');
        await notificationsRepository.putRegistration({
            userId,
            deviceId,
            target: { webPush: { endpoint, p256dh: keys.p256dh, auth: keys.auth } },
        });
    }
    return { registered: true as const };
}

/* DELETE /api/notifications/registration: no more pushes to this device. */
export async function unregisterForNotifications(sessionToken: string | null) {
    const { userId, deviceId } = await requireDevice(sessionToken);
    return { removed: await notificationsRepository.deleteRegistration(userId, deviceId) };
}

/*
 * PUT /api/notifications/folder: where this Mac is told that the account's own drive changed, for
 * the HushOS folder in its Finder. Apart from the notices' registration: it shows nothing, and a
 * Mac has one whether or not its person wants notices.
 */
export async function registerFolder(sessionToken: string | null, handle: string) {
    const { userId, deviceId } = await requireDevice(sessionToken);
    // Nobody would ever be pinged, and the app would think its folder is kept up to date.
    if (!relayUrl()) throw new AuthError('Notifications are not available on this server.', 501);
    if (!RELAY_HANDLE_PATTERN.test(handle)) throw new AuthError('That is not a push handle.');
    const kept = await notificationsRepository.putFolderRegistration({
        userId,
        deviceId,
        handle,
        tokenHash: hash(sessionToken!),
    });
    if (!kept) throw new AuthError('Sign in to manage notifications.', 401);
    return { registered: true as const };
}

/* DELETE /api/notifications/folder: no more word of changes to this Mac. */
export async function unregisterFolder(sessionToken: string | null) {
    const { userId, deviceId } = await requireDevice(sessionToken);
    return { removed: await notificationsRepository.deleteFolderRegistration(userId, deviceId) };
}

/* An event as a device reads it: each kind with its own data. */
export type NotificationView = {
    [K in NotificationKind]: { id: string; kind: K; data: NotificationData[K]; createdAt: string };
}[NotificationKind];

function eventView(event: notificationsRepository.NotificationEvent): NotificationView {
    return {
        id: event.id,
        kind: event.kind,
        data: event.data,
        createdAt: event.createdAt.toISOString(),
    } as NotificationView;
}

/* GET /api/notifications/:id: the event a push named. Any other id, or one past 30 days, is 404. */
export async function getNotification(sessionToken: string | null, id: string) {
    const { userId, deviceId } = await requireDevice(sessionToken);
    const event = await notificationsRepository.getEvent(userId, id, deviceId);
    if (!event) throw new AuthError('This notification is gone.', 404);
    return { notification: eventView(event) };
}

/* GET /api/notifications: what this device has not been handed yet, oldest first. */
export async function listNotifications(sessionToken: string | null) {
    const { userId, deviceId } = await requireDevice(sessionToken);
    const { events, more } = await notificationsRepository.listPending(userId, deviceId);
    return { notifications: events.map(eventView), more };
}

/* The signed-in account, for what is the account's rather than one device's. */
async function requireAccount(sessionToken: string | null) {
    requireEnabled();
    const session = await getSession(sessionToken);
    if (!session) throw new AuthError('Sign in to manage notifications.', 401);
    return session.user.id;
}

/*
 * The relay this server pings (`PUSH_RELAY_URL`), or null when it sends the apps none: a phone
 * registers with it, and hides "On this phone" when there is none, since nothing would arrive.
 */
function relayUrl() {
    return notificationsEnv.PUSH_RELAY_URL;
}

/*
 * GET and PUT /api/notifications/settings: the toggles (security notices are not among them),
 * the relay the apps register with, and whether a Mac's folder can be told of changes through it
 * (absent from a server before that, which a Mac then gives no token for).
 */
export async function getNotificationSettings(sessionToken: string | null) {
    const userId = await requireAccount(sessionToken);
    return {
        settings: await notificationsRepository.getSettings(userId),
        relay: relayUrl(),
        folder: relayUrl() !== null,
    };
}

export async function putNotificationSettings(
    sessionToken: string | null,
    settings: { shared?: boolean; family?: boolean },
) {
    const userId = await requireAccount(sessionToken);
    return {
        settings: await notificationsRepository.putSettings(userId, settings),
        relay: relayUrl(),
        folder: relayUrl() !== null,
    };
}
