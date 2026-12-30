import { apiClient, unwrap } from '@/lib/platform/api-client';
import { unlockedNow } from '@/lib/auth/auth-view';
import { pinTrust } from '@hushos/crypto/pins';
import { readSettingsForWrite } from '@/lib/trust/contacts';
import { shownName } from '@/lib/trust/shown-name';
import { canManage, firstName } from '@/lib/families/families-shell';
import { pinOf } from '@/lib/families/family-pin';
import { takeoverTime } from '@/lib/families/takeover-time';
import { groupsApi } from '@/lib/groups/api';

/*
 * Web Push in this browser (docs/devices-design.md 5). The push service worker (public/push-sw.js)
 * receives only an event id; it asks an open tab, and this tab fetches the event over its session
 * and writes the words from what it can read. A locked tab says nothing more than the worker's
 * generic text.
 */

const SW_SCRIPT = '/push-sw.js';
const SW_SCOPE = '/hushos-push/';

export function webPushSupported() {
    return (
        typeof window !== 'undefined' &&
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        'Notification' in window
    );
}

async function registration() {
    return navigator.serviceWorker.register(SW_SCRIPT, { scope: SW_SCOPE });
}

function keyBytes(base64url: string) {
    const text = atob(base64url.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

/*
 * Set when this account turned Web Push on in this browser, `hushos.web-push:<userId>`, and
 * wiped with the rest of the account's data at sign-out (lib/account/device-data.ts). Only then does an
 * app start renew the subscription: a subscription left behind never enrols another account.
 */
export const WEB_PUSH_PREFIX = 'hushos.web-push:';

function wanted(userId: string) {
    try {
        return localStorage.getItem(WEB_PUSH_PREFIX + userId) === 'on';
    } catch {
        return false;
    }
}

/* Sent on this page whenever this browser's notifications are turned on or off, so the offer to turn them on can go. */
export const WEB_PUSH_CHANGED = 'web-push-changed';

function setWanted(userId: string, on: boolean) {
    // Turned on or off here, from the offer or Account's switch: the person decided, so the offer goes.
    dismissWebPushAsk(userId);
    try {
        if (on) localStorage.setItem(WEB_PUSH_PREFIX + userId, 'on');
        else localStorage.removeItem(WEB_PUSH_PREFIX + userId);
    } catch {
        // Storage refused: the switch still works for this page; it is not renewed later.
    }
    window.dispatchEvent(new Event(WEB_PUSH_CHANGED));
}

/*
 * Set when this account closed the app's offer to turn notifications on in this browser, or the
 * offer's Turn on failed (a browser with no push service): `hushos.web-push-ask:<userId>`, wiped
 * with the account's data at sign-out (lib/account/device-data.ts). The offer is then never made again.
 */
export const WEB_PUSH_ASK_PREFIX = 'hushos.web-push-ask:';

export function webPushAskDismissed(userId: string) {
    try {
        return localStorage.getItem(WEB_PUSH_ASK_PREFIX + userId) === 'dismissed';
    } catch {
        // Storage refused: never offered, rather than offered on every page.
        return true;
    }
}

export function dismissWebPushAsk(userId: string) {
    try {
        localStorage.setItem(WEB_PUSH_ASK_PREFIX + userId, 'dismissed');
    } catch {
        // Storage refused: the offer goes for this page; webPushAskDismissed then says it is.
    }
}

/*
 * Whether to offer turning notifications on in this browser: a browser that can, whose permission
 * isn't blocked, not subscribed for this account, on a server with notifications on, and an
 * offer this account hasn't closed here. Browsers penalise permission prompts no click asked for,
 * so the offer is a line with a button (components/account/notifications-ask.tsx), never the prompt itself.
 */
export async function shouldOfferWebPush(userId: string) {
    // Allowed already (for another account, or before a sign-out) is offered too: the offer only turns on from a click.
    if (!webPushSupported() || Notification.permission === 'denied') return false;
    if (webPushAskDismissed(userId)) return false;
    if (await webPushOn(userId)) return false;
    return (await notificationSettings()) !== null;
}

/* Whether this account has notifications on in this browser, and the browser still allows them. */
export async function webPushOn(userId: string) {
    if (!webPushSupported() || Notification.permission !== 'granted' || !wanted(userId))
        return false;
    const found = await navigator.serviceWorker.getRegistration(SW_SCOPE);
    return Boolean(await found?.pushManager.getSubscription());
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array) {
    if (!a || a.byteLength !== b.length) return false;
    const view = new Uint8Array(a);
    return view.every((byte, at) => byte === b[at]);
}

/*
 * This browser's subscription, made with this server's current key: one made with an older key
 * would be refused by the push service on every send, so it is replaced.
 */
async function currentSubscription(sw: ServiceWorkerRegistration) {
    const { publicKey } = await unwrap(apiClient().notifications['web-push-key'].get());
    const key = keyBytes(publicKey);
    const existing = await sw.pushManager.getSubscription();
    // Kept when its key is this one, or cannot be read: replacing it on every start would fail
    // where a browser allows subscribing only from a click.
    const held = existing?.options?.applicationServerKey;
    if (existing && (!held || sameBytes(held, key))) return existing;
    await existing?.unsubscribe();
    try {
        return await sw.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    } catch (error) {
        // The browser's push service refused or doesn't exist (Chromium says "Registration failed -
        // push service error"; browsers built without Google's services have none): say so plainly.
        if (error instanceof DOMException && error.name === 'AbortError')
            throw new Error('This browser can’t show notifications while HushOS is closed.');
        throw error;
    }
}

async function register(subscription: PushSubscription) {
    const json = subscription.toJSON();
    await unwrap(
        apiClient().notifications.registration.put({
            kind: 'webpush',
            subscription: {
                endpoint: subscription.endpoint,
                keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' },
            },
        }),
    );
}

/*
 * Asks the browser's permission (only from a click, as browsers require), subscribes with this
 * server's key and hands the subscription to the server for this device. When the server does
 * not take it, the subscription goes too, so the switch never reads on with nothing behind it.
 */
export async function turnOnWebPush(userId: string) {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted')
        throw new Error('Notifications are blocked for HushOS in this browser’s settings.');
    const subscription = await currentSubscription(await registration());
    try {
        await register(subscription);
    } catch (error) {
        await subscription.unsubscribe().catch(() => {});
        throw error;
    }
    setWanted(userId, true);
}

/*
 * Hands the server this browser's subscription again, renewed if the push service or the server's
 * key changed it: on every app start and when the worker says the subscription changed. The
 * server drops a subscription its push service calls gone, so without this one rotation would
 * end notifications here while the switch still read on. Only for an account that turned them on
 * here; a subscription the push service ended without a new one is made again.
 */
async function refreshWebPush(userId: string) {
    if (!webPushSupported() || Notification.permission !== 'granted' || !wanted(userId)) return;
    await register(await currentSubscription(await registration()));
}

export async function turnOffWebPush(userId: string) {
    setWanted(userId, false);
    const found = await navigator.serviceWorker.getRegistration(SW_SCOPE);
    await (await found?.pushManager.getSubscription())?.unsubscribe();
    await unwrap(apiClient().notifications.registration.delete({}));
}

/*
 * `about`: what a notice is about, for those that can come many at a time. The next one about the
 * same takes the place of the one still showing (public/push-sw.js).
 */
type Notice = { title: string; body: string; url: string; about?: string };

/*
 * Two-step sign-in's notices (docs/two-step-design.md 7): each says what its email's subject
 * says, and never names a device or a method anyone named. The phones write the same words
 * (crates/hushos-core/src/account/notifications.rs, `push_notice`).
 */
const TWO_STEP_NOTICES = {
    'two-step-on': ['Two-step sign-in', 'Two-step sign-in is on.'],
    'two-step-off': ['Two-step sign-in', 'Two-step sign-in is off.'],
    'two-step-app-added': ['Two-step sign-in', 'An authenticator app was added.'],
    'two-step-app-removed': ['Two-step sign-in', 'An authenticator app was removed.'],
    'backup-codes-made': ['Backup codes', 'New backup codes were made.'],
    'phrase-used': ['Recovery phrase', 'Your recovery phrase was used as your second step.'],
    'phrase-replaced': ['Recovery phrase', 'Your recovery phrase was replaced.'],
    'password-reset': ['Password reset', 'Your password was reset with your recovery phrase.'],
    'account-key-rotated': ['Account key', 'Your account key was rotated.'],
    'step-failed': [
        'Sign-in attempt',
        'Someone used your password but didn’t pass the second step.',
    ],
    'change-step-failed': [
        'Change attempt',
        'Someone tried to change your account but didn’t pass the second step.',
    ],
    'totp-frozen': [
        'Authenticator app paused',
        'Your authenticator app is paused on devices HushOS doesn’t recognise.',
    ],
    'two-step-key-added': ['Two-step sign-in', 'A passkey or security key was added.'],
    'two-step-key-removed': ['Two-step sign-in', 'A passkey or security key was removed.'],
    'key-counter': ['Security key', 'One of your security keys may have been copied.'],
    'two-step-device-added': ['Two-step sign-in', 'Approve on another device is on.'],
    'two-step-device-removed': ['Two-step sign-in', 'Approve on another device is off.'],
} as const;
/* Where a tapped two-step notice opens: the account's two-step settings and security activity. */
const TWO_STEP_URL = '/app/settings/security#two-step';

/* How many backup codes are left, as a sentence. */
function backupCodesLeft(left: number) {
    if (left === 0) return 'None are left.';
    return left === 1 ? '1 is left.' : `${left} are left.`;
}

/*
 * What this tab says of an event. The words name people and families, and take a request or several to
 * write: whoever locked HushOS or signed out meanwhile gets the worker's generic line, whatever the kind.
 */
async function wordsFor(id: string) {
    const userId = unlockedNow();
    if (!userId) return null;
    const notice = await noticeFor(userId, id);
    return unlockedNow() === userId ? notice : null;
}

/* The words for an event, from what this tab can read; the sender only when checked. */
async function noticeFor(userId: string, id: string): Promise<Notice | null> {
    const notification = await readNotice(id);
    switch (notification.kind) {
        case 'new-device':
            return {
                title: 'New sign-in',
                body: 'A new device signed in to your account.',
                url: '/app/settings/devices',
            };
        case 'device-removed':
            return {
                title: 'Device removed',
                body: 'A device was removed from your account.',
                url: '/app/settings/devices',
            };
        case 'devices-removed':
            return {
                title: 'Devices removed',
                body:
                    notification.data.count === 1
                        ? '1 device was removed from your account.'
                        : `${notification.data.count} devices were removed from your account.`,
                url: '/app/settings/devices',
            };
        case 'password-attempts':
            return {
                title: 'Password attempts',
                body: 'Someone kept trying to confirm your password.',
                url: '/app/settings/devices',
            };
        case 'two-step-on':
        case 'two-step-off':
        case 'two-step-app-added':
        case 'two-step-app-removed':
        case 'backup-codes-made':
        case 'phrase-used':
        case 'phrase-replaced':
        case 'password-reset':
        case 'account-key-rotated':
        case 'step-failed':
        case 'change-step-failed':
        case 'totp-frozen':
        case 'two-step-key-added':
        case 'two-step-key-removed':
        case 'two-step-device-added':
        case 'two-step-device-removed':
        case 'key-counter': {
            const [title, body] = TWO_STEP_NOTICES[notification.kind];
            return { title, body, url: TWO_STEP_URL };
        }
        // Another device is asking this one to approve (docs/two-step-design.md 12). The prompt
        // names no device and no place: the account page shows those, where it is answered.
        case 'approval-request':
            return {
                title: 'Confirm it’s you',
                body: 'Is it you? Open HushOS to answer.',
                url: '/app/settings/devices',
            };
        case 'backup-code-used':
            return {
                title: 'Backup codes',
                body: `A backup code was used. ${backupCodesLeft(notification.data.left)}`,
                url: TWO_STEP_URL,
            };
        case 'shared': {
            // Named only from a contact this person checked themselves. A first-seen pin's
            // name is whatever the sharer called themselves, so a stranger's words never show.
            const { settings } = await readSettingsForWrite(userId);
            const pinned = pinOf(settings.contacts, notification.data.granterUserId);
            const checked =
                pinned !== null &&
                !pinned.pin.trustedVia &&
                (await pinTrust(pinned.pin)) === 'verified';
            const sender = checked ? shownName(pinned.pin.name) : null;
            return {
                title: 'Shared with you',
                body: `${sender ?? 'Someone'} shared something with you.`,
                url: '/app/shared',
                about: `shared:${sender ? notification.data.granterUserId : ''}`,
            };
        }
        case 'family-invitation':
            return {
                title: 'Family invitation',
                body: 'You’re invited to join a family.',
                url: '/app/family',
                about: 'family-invitation',
            };
        // A tap opens Let them in for whoever waits (the oldest, on events that name nobody).
        case 'family-waiting':
            return {
                title: 'Family',
                body: 'Someone is waiting to join your family.',
                url: familyWaitingUrl(notification.data.groupId, notification.data.waitingUserId),
                about: `family-waiting:${notification.data.groupId}`,
            };
        // Links that let people add files: the folder, whose name this tab could read but a lock screen
        // needn't show.
        case 'link-files':
            return {
                title: 'New files',
                body: 'New files came through a link.',
                url: await linkFolderUrl(notification.data),
                about: 'link-files',
            };
        case 'link-quarter':
            return {
                title: 'Storage',
                body: 'A link has used a quarter of the storage.',
                url: await linkFolderUrl(notification.data),
                about: 'link-quarter',
            };
        case 'link-half':
            return {
                title: 'Storage',
                body: 'A link has used half of the storage.',
                url: await linkFolderUrl(notification.data),
                about: 'link-half',
            };
        case 'link-full':
            return {
                title: 'Storage',
                body: 'A link had no room for a file.',
                url: await linkFolderUrl(notification.data),
                about: 'link-full',
            };
        case 'stand-in-named':
        case 'takeover-asked':
        case 'takeover-asked-family':
        case 'takeover-soon':
        case 'takeover-stopped':
        case 'takeover-ready':
        case 'takeover-done':
        case 'takeover-done-family':
            return takeoverNotice(userId, notification);
    }
}

/* Sent on this page when a notice says something of a family's stand-in: `detail`, the family. */
export const TAKEOVER_NEWS = 'takeover-news';

type TakeoverNotice = Extract<
    Awaited<ReturnType<typeof readNotice>>,
    { kind: 'stand-in-named' | `takeover-${string}` }
>;
const readNotice = async (id: string) =>
    (await unwrap(apiClient().notifications({ id }).get())).notification;

/*
 * A family's stand-in (docs/groups-design.md 3.7, "Who is told"). The event names nobody: the family and the
 * stand-in are called what its list of members says now, and with either missing there are no words. By the
 * kind, never by what this person is in the family by now: one sent again keeps the kind it was recorded with.
 *
 * A push can arrive a day late. What it asks of somebody is said only while the family's own answer still has
 * that take-over, with the time from there, in this browser's own time zone; "now manages" only of somebody
 * who does. Otherwise there are no words, and the browser's general line leaves a newer notice on screen.
 */
async function takeoverNotice(userId: string, notification: TakeoverNotice) {
    const { groupId } = notification.data;
    // Another account by now: it is no news for that one.
    if (unlockedNow() !== userId) return null;
    window.dispatchEvent(new CustomEvent(TAKEOVER_NEWS, { detail: groupId }));
    const { group, members, takeover } = await groupsApi.group(groupId);
    const family = shownName(group.name);
    if (!family) return null;
    const says = (body: string): Notice => ({
        title: 'Family',
        body,
        url: '/app/family',
        // What came of it takes the place of the asking still on screen.
        about: `takeover:${groupId}`,
    });
    switch (notification.kind) {
        case 'stand-in-named':
            return says(`You’re the stand-in for ${family}.`);
        case 'takeover-ready':
            // Due as this was recorded: one asked for again since is due 30 days later. A day either way is no
            // matter, as the two times come from two of the server's clocks.
            return takeover?.userId === userId &&
                Date.parse(takeover.readyAt) - Date.parse(notification.createdAt) < 24 * 3_600_000
                ? says(`You can take over ${family} now.`)
                : null;
    }
    const { standInUserId } = notification.data;
    const self = standInUserId === userId;
    const standIn = members.find((member) => member.userId === standInUserId);
    const sam = shownName(firstName(standIn?.name ?? ''));
    if (!sam) return null;
    /* The family's take-over, if it is still the one asked for by `readyAt` (the day can move on). */
    const still = (readyAt: string) =>
        takeover?.userId === standInUserId && Date.parse(takeover.readyAt) >= Date.parse(readyAt)
            ? takeover
            : null;
    switch (notification.kind) {
        case 'takeover-asked':
        case 'takeover-soon': {
            const runs = still(notification.data.readyAt);
            if (!runs) return null;
            const from = takeoverTime(runs.readyAt);
            return says(
                self
                    ? `You asked to take over ${family}. You can from ${from}.`
                    : `${sam} asked to take over ${family}. Open HushOS to stop this. Otherwise ${sam} can from ${from}.`,
            );
        }
        case 'takeover-asked-family':
            return still(notification.data.readyAt)
                ? says(`${sam} asked to take over ${family}.`)
                : null;
        case 'takeover-stopped':
            return says(`${sam}’s takeover was stopped.`);
        case 'takeover-done':
        case 'takeover-done-family':
            if (standIn?.state !== 'active' || !canManage(standIn.roles)) return null;
            return says(self ? `You now manage ${family}.` : `${sam} now manages ${family}.`);
    }
}

/*
 * The family page with Let them in open for `waitingUserId` in family `groupId`, or for whoever
 * has waited longest when the event names nobody (recorded before it did). Someone let in
 * meanwhile is simply not there to open, and an event about another family than the one the
 * account is in opens nothing: the page shows as it is.
 */
export function familyWaitingUrl(groupId: string, waitingUserId: string | undefined) {
    return `/app/family?letIn=${waitingUserId ?? 'next'}&group=${groupId}`;
}

/* The folder a link is on: a family's opens on the family's page, one of one's own under My files. */
export async function linkFolderUrl({
    workspaceId,
    nodeId,
}: {
    workspaceId: string;
    nodeId: string;
}) {
    const { driveClient, groupOfSpace } = await import('@/lib/drive/drive');
    if (groupOfSpace(workspaceId)) return `/app/family/folders/${nodeId}`;
    // A family folder that isn't open here yet: Home, not a page of My files that can't show it.
    return workspaceId === driveClient.drawnWorkspace?.workspaceId
        ? `/app/drive/f/${nodeId}`
        : '/app';
}

/* Sent on this page when the person tapped a notice and this tab opens what it is about. */
export const NOTICE_TAPPED = 'notice-tapped';

/* The account this page answers for, and its router; the listener reads them when a message comes. */
let answering: { userId: string; open: (url: string) => void } | null = null;
/*
 * Answers the push worker from this tab: the words for a push, opening what a tapped notice is
 * about (through `open`, the app's router), and renewing the subscription. The listener is added
 * once per page; a later call only changes whom it answers for.
 */
export function answerPushes(userId: string, open: (url: string) => void) {
    if (!webPushSupported()) return;
    const first = answering === null;
    answering = { userId, open };
    void refreshWebPush(userId).catch(() => {});
    if (!first) return;
    navigator.serviceWorker.addEventListener('message', (event) => {
        const now = answering;
        if (!now) return;
        const data = event.data as { type?: string; id?: string; url?: string } | null;
        if (data?.type === 'push-open') {
            window.dispatchEvent(new Event(NOTICE_TAPPED));
            if (typeof data.url === 'string' && data.url.startsWith('/app')) now.open(data.url);
            return;
        }
        if (data?.type === 'push-resubscribe') {
            void refreshWebPush(now.userId).catch(() => {});
            return;
        }
        const port = event.ports[0];
        if (data?.type !== 'push-notice' || typeof data.id !== 'string' || !port) return;
        void wordsFor(data.id)
            .catch(() => null)
            .then((notice) => port.postMessage(notice));
    });
}

/* The notification settings, or null when this server has notifications off. */
export async function notificationSettings() {
    const { data, error } = await apiClient().notifications.settings.get();
    if (error) {
        const code = (error.value as { code?: string } | undefined)?.code;
        if (code === 'off') return null;
        throw new Error('Notification settings could not be read.');
    }
    return data.settings;
}

/* Saves the settings given; answers with both. */
export async function saveNotificationSettings(settings: { shared?: boolean; family?: boolean }) {
    return (await unwrap(apiClient().notifications.settings.put(settings))).settings;
}
