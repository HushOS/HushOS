import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, createTestAccount, lockObserver, resetDatabase } from '../test/helpers';
import * as auth from './auth';
import { db } from './client';
import * as notifications from './notifications';
import {
    accountDevices,
    folderRegistrations,
    notificationEvents,
    notificationRegistrations,
    sessions,
    users,
    workspaces,
} from './schema';

/*
 * Notifications (docs/devices-design.md 5): what each account's devices are pinged for and can
 * fetch. Every rule here is one a person would notice broken: a ping to a device they removed, a
 * stranger's event on their screen, a notice they turned off, or none at all for a security one.
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

const handle = (letter: string) => letter.repeat(43);
const shared = (granterUserId: string, shareId: string) =>
    ({ granterUserId, shareId, role: 'viewer' }) as const;

async function device(userId: string) {
    const [row] = await db
        .insert(accountDevices)
        .values({ userId })
        .returning({ id: accountDevices.id });
    return row!.id;
}

async function registered(letter: string) {
    const account = await createTestAccount();
    const deviceId = await device(account.userId);
    await notifications.putRegistration({
        userId: account.userId,
        deviceId,
        target: { handle: handle(letter) },
    });
    return { ...account, deviceId };
}

describe('pings', () => {
    test('a security notice reaches every live device of that account and no other', async () => {
        const owner = await registered('A');
        const second = await device(owner.userId);
        await notifications.putRegistration({
            userId: owner.userId,
            deviceId: second,
            target: { handle: handle('B') },
        });
        await registered('C');
        const sent = await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' });
        expect(sent!.class).toBe('security');
        expect(sent!.handles.sort()).toEqual([handle('A'), handle('B')]);
    });

    test('a removed device is never pinged', async () => {
        const owner = await registered('A');
        const removed = await device(owner.userId);
        await notifications.putRegistration({
            userId: owner.userId,
            deviceId: removed,
            target: { handle: handle('B') },
        });
        await db
            .update(accountDevices)
            .set({ revokedAt: new Date() })
            .where(eq(accountDevices.id, removed));
        const sent = await notifications.recordEvent({
            userId: owner.userId,
            kind: 'device-removed',
        });
        expect(sent!.handles).toEqual([handle('A')]);
        // And the cleanup job drops its registration.
        expect(await notifications.dropRevokedRegistrations()).toBe(1);
    });

    test('an event for one device pings that device only, and no other is handed it', async () => {
        const owner = await registered('A');
        // Two more of the account's devices, each registered: the one the event is for, and another.
        const [chosen, other] = [await device(owner.userId), await device(owner.userId)];
        for (const [deviceId, letter] of [
            [chosen, 'B'],
            [other, 'C'],
        ] as const)
            await notifications.putRegistration({
                userId: owner.userId,
                deviceId,
                target: { handle: handle(letter) },
            });
        const sent = await notifications.recordEvent({
            userId: owner.userId,
            kind: 'approval-request',
            onlyDeviceId: chosen,
        });
        // A security notice goes to every device; this one names its device, and goes there alone.
        expect(sent!.handles).toEqual([handle('B')]);
        const listed = async (deviceId: string) =>
            (await notifications.listPending(owner.userId, deviceId)).events.map(({ id }) => id);
        expect(await listed(chosen)).toEqual([sent!.id]);
        for (const deviceId of [owner.deviceId, other]) {
            expect(await listed(deviceId)).toEqual([]);
            // Not by its id either, should the id reach it another way.
            expect(await notifications.getEvent(owner.userId, sent!.id, deviceId)).toBeNull();
        }
        expect((await notifications.getEvent(owner.userId, sent!.id, chosen))?.id).toBe(sent!.id);
        // An event for the account still reaches all three.
        const all = await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' });
        expect([...all!.handles].sort()).toEqual([handle('A'), handle('B'), handle('C')].sort());
        expect(await listed(other)).toEqual([all!.id]);
        // The device goes, and its event with it.
        await db.delete(accountDevices).where(eq(accountDevices.id, chosen));
        expect(
            await db.select().from(notificationEvents).where(eq(notificationEvents.id, sent!.id)),
        ).toEqual([]);
    });

    test('signing a device out ends its registration', async () => {
        const owner = await registered('A');
        const tokenHash = Buffer.alloc(32, 7);
        await db.execute(
            `insert into sessions (user_id, device_id, token_hash, expires_at, credential_version)
             values ('${owner.userId}', '${owner.deviceId}', '\\x${tokenHash.toString('hex')}', now() + interval '1 day', 1)`,
        );
        await auth.signOutDevice(tokenHash);
        expect(
            await db
                .select()
                .from(notificationRegistrations)
                .where(eq(notificationRegistrations.deviceId, owner.deviceId)),
        ).toEqual([]);
    });

    test('an `other` ping waits while one from the last minute is unfetched, and a list reopens it', async () => {
        const owner = await registered('A');
        const t0 = new Date();
        const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
        const record = (seconds: number) =>
            notifications.recordEvent({
                userId: owner.userId,
                kind: 'family-waiting',
                data: { groupId: owner.workspaceId, waitingUserId: owner.userId },
                now: at(seconds),
            });
        expect((await record(0))!.handles).toEqual([handle('A')]);
        expect((await record(30))!.handles).toEqual([]);
        // A fetch by id alone does not answer the ping: the device has not seen the rest.
        const waiting = await record(40);
        await notifications.getEvent(owner.userId, waiting!.id, owner.deviceId);
        expect((await record(50))!.handles).toEqual([]);
        // A minute after the ping, the next goes anyway.
        expect((await record(61))!.handles).toEqual([handle('A')]);
        // A list answers it at once.
        await notifications.listPending(owner.userId, owner.deviceId);
        expect((await record(62))!.handles).toEqual([handle('A')]);
    });

    test('a security notice is never held back by an open `other` ping', async () => {
        const owner = await registered('A');
        const now = new Date();
        await notifications.recordEvent({
            userId: owner.userId,
            kind: 'family-waiting',
            data: { groupId: owner.workspaceId, waitingUserId: owner.userId },
            now,
        });
        const sent = await notifications.recordEvent({
            userId: owner.userId,
            kind: 'password-attempts',
            now: new Date(now.getTime() + 1000),
        });
        expect(sent!.handles).toEqual([handle('A')]);
    });
});

describe('settings', () => {
    test('saving one toggle leaves the other as another device set it', async () => {
        const { userId } = await createTestAccount();
        // The first save makes the row: the toggle it doesn't name stays at its default.
        expect(await notifications.putSettings(userId, { family: false })).toEqual({
            shared: true,
            family: false,
        });
        expect(await notifications.putSettings(userId, { shared: false })).toEqual({
            shared: false,
            family: false,
        });
        expect(await notifications.getSettings(userId)).toEqual({ shared: false, family: false });
        // The phones name both.
        await notifications.putSettings(userId, { shared: true, family: true });
        expect(await notifications.getSettings(userId)).toEqual({ shared: true, family: true });
    });

    test('each toggle turns off its own kinds only; security notices cannot be turned off', async () => {
        const owner = await registered('A');
        const sharer = await createTestAccount();
        const share = () =>
            notifications.recordEvent({
                userId: owner.userId,
                kind: 'shared',
                data: shared(sharer.userId, sharer.workspaceId),
            });
        const invite = () =>
            notifications.recordEvent({
                userId: owner.userId,
                kind: 'family-invitation',
                data: { groupId: sharer.workspaceId, invitationId: sharer.workspaceId },
            });
        expect(await notifications.getSettings(owner.userId)).toEqual({
            shared: true,
            family: true,
        });
        await notifications.putSettings(owner.userId, { shared: false, family: true });
        expect(await share()).toBeNull();
        expect(await invite()).not.toBeNull();
        await notifications.putSettings(owner.userId, { shared: true, family: false });
        expect(await share()).not.toBeNull();
        expect(await invite()).toBeNull();
        await notifications.putSettings(owner.userId, { shared: false, family: false });
        for (const kind of ['new-device', 'device-removed', 'password-attempts'] as const)
            expect(
                await notifications.recordEvent({ userId: owner.userId, kind, data: {} }),
            ).not.toBeNull();
    });
});

describe('fetching', () => {
    test('another account’s event is never found, by id or in a list', async () => {
        const owner = await registered('A');
        const stranger = await registered('B');
        const event = await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' });
        expect(
            await notifications.getEvent(stranger.userId, event!.id, stranger.deviceId),
        ).toBeNull();
        expect(
            (await notifications.listPending(stranger.userId, stranger.deviceId)).events,
        ).toEqual([]);
        expect((await notifications.getEvent(owner.userId, event!.id, owner.deviceId))?.kind).toBe(
            'new-device',
        );
    });

    test('a device’s list starts at its registration and hands each event once, oldest first', async () => {
        const owner = await createTestAccount();
        const deviceId = await device(owner.userId);
        await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' });
        await notifications.putRegistration({
            userId: owner.userId,
            deviceId,
            target: { handle: handle('A') },
        });
        expect((await notifications.listPending(owner.userId, deviceId)).events).toEqual([]);
        await notifications.recordEvent({ userId: owner.userId, kind: 'device-removed' });
        await notifications.recordEvent({ userId: owner.userId, kind: 'password-attempts' });
        const first = await notifications.listPending(owner.userId, deviceId);
        expect(first.events.map((event) => event.kind)).toEqual([
            'device-removed',
            'password-attempts',
        ]);
        expect((await notifications.listPending(owner.userId, deviceId)).events).toEqual([]);
        // A new handle keeps the device's place.
        await notifications.putRegistration({
            userId: owner.userId,
            deviceId,
            target: { handle: handle('B') },
        });
        expect((await notifications.listPending(owner.userId, deviceId)).events).toEqual([]);
    });

    test('two events stored at once: a list read in between passes neither over', async () => {
        const owner = await registered('A');
        const { userId, deviceId } = owner;
        const listed = async () =>
            (await notifications.listPending(userId, deviceId)).events.map(({ kind }) => kind);
        const observer = lockObserver();
        try {
            // The first has its number and has not committed; the second is stored beside it.
            let second: Promise<unknown> | undefined;
            let done = false;
            await db.transaction(async (tx) => {
                await notifications.storeSecurityEvent(tx, {
                    userId,
                    kind: 'backup-code-used',
                    data: { left: 9 },
                });
                second = notifications
                    .recordEvent({ userId, kind: 'new-device' })
                    .finally(() => (done = true));
                await vi.waitFor(async () => {
                    if (!done) expect(await observer.waitingOn('users')).toBe(true);
                }, 10_000);
                expect(await listed()).toEqual([]);
            });
            await second;
            expect(await listed()).toEqual(['backup-code-used', 'new-device']);
        } finally {
            await observer.end();
        }
    });

    test('an event that waited for the account comes after the one that held it', async () => {
        const owner = await registered('A');
        const { userId, deviceId } = owner;
        const listed = async () =>
            (await notifications.listPending(userId, deviceId)).events.map(({ kind }) => kind);
        const observer = lockObserver();
        const stored = Promise.withResolvers<void>();
        const seen = Promise.withResolvers<void>();
        try {
            let waiting: Promise<void> | undefined;
            await db.transaction(async (tx) => {
                // As a backup code's use holds it.
                await tx.select().from(users).where(eq(users.id, userId)).for('update');
                waiting = db.transaction(async (other) => {
                    await notifications.storeSecurityEvent(other, {
                        userId,
                        kind: 'new-device',
                        data: {},
                    });
                    stored.resolve();
                    await seen.promise;
                });
                // Whatever it waits in: the lock, or the insert's own look at the account.
                await vi.waitFor(
                    async () => expect(await observer.waitingOn('')).toBe(true),
                    10_000,
                );
                await notifications.storeSecurityEvent(tx, {
                    userId,
                    kind: 'backup-code-used',
                    data: { left: 9 },
                });
            });
            await stored.promise;
            // Stored and not committed: what a device lists now must not pass it.
            expect(await listed()).toEqual(['backup-code-used']);
            seen.resolve();
            await waiting;
            expect(await listed()).toEqual(['new-device']);
        } finally {
            seen.resolve();
            await observer.end();
        }
    });

    test('an event past 30 days is gone, and the purge deletes every one', async () => {
        const owner = await registered('A');
        for (let i = 0; i < 5; i++)
            await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' });
        const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
        await db.update(notificationEvents).set({ createdAt: old });
        const [one] = await db
            .select({ id: notificationEvents.id })
            .from(notificationEvents)
            .limit(1);
        expect(await notifications.getEvent(owner.userId, one!.id, owner.deviceId)).toBeNull();
        expect(await notifications.purgeExpiredEvents(2)).toBe(5);
        expect(await db.select().from(notificationEvents)).toEqual([]);
    });
});

describe('registrations', () => {
    test('another account cannot take over a device’s registration or delete it', async () => {
        const owner = await registered('A');
        const stranger = await createTestAccount();
        await notifications.putRegistration({
            userId: stranger.userId,
            deviceId: owner.deviceId,
            target: { handle: handle('Z') },
        });
        expect(await notifications.deleteRegistration(stranger.userId, owner.deviceId)).toBe(false);
        const sent = await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' });
        expect(sent!.handles).toEqual([handle('A')]);
        expect(await notifications.deleteRegistration(owner.userId, owner.deviceId)).toBe(true);
    });

    test('a handle must be a relay handle', async () => {
        const owner = await createTestAccount();
        const deviceId = await device(owner.userId);
        await expect(
            notifications.putRegistration({
                userId: owner.userId,
                deviceId,
                target: { handle: 'short' },
            }),
        ).rejects.toThrow();
    });
});

describe('web push', () => {
    const subscription = {
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        p256dh: 'B'.repeat(87),
        auth: 'C'.repeat(22),
    };

    test('a browser is pushed to with its subscription; a device switching kinds keeps one', async () => {
        const owner = await createTestAccount();
        const deviceId = await device(owner.userId);
        await notifications.putRegistration({
            userId: owner.userId,
            deviceId,
            target: { webPush: subscription },
        });
        const sent = await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' });
        expect(sent!.handles).toEqual([]);
        expect(sent!.webPush).toEqual([{ deviceId, ...subscription }]);
        // Now reached through the relay: the subscription is gone with it.
        await notifications.putRegistration({
            userId: owner.userId,
            deviceId,
            target: { handle: handle('A') },
        });
        const again = await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' });
        expect(again!.handles).toEqual([handle('A')]);
        expect(again!.webPush).toEqual([]);
    });

    test('a browser is pushed each event, which it would never show otherwise, and holds up no app after it', async () => {
        const owner = await createTestAccount();
        const [browser, phone] = [await device(owner.userId), await device(owner.userId)];
        const register = (deviceId: string, target: notifications.PushTarget) =>
            notifications.putRegistration({ userId: owner.userId, deviceId, target });
        await register(browser, { webPush: subscription });
        await register(phone, { handle: handle('A') });
        const share = async () => {
            const data = shared(randomUUID(), randomUUID());
            const sent = await notifications.recordEvent({ ...owner, kind: 'shared', data });
            return [sent!.webPush.length, sent!.handles.length];
        };
        expect(await share()).toEqual([1, 1]);
        expect(await share()).toEqual([1, 0]);
        // The same installation, reached as an app from now on: nothing was held against it.
        await register(browser, { handle: handle('B') });
        expect(await share()).toEqual([0, 1]);
        // And the other way round, though its last ping as an app is still open.
        await register(phone, { webPush: subscription });
        expect(await share()).toEqual([1, 0]);
    });

    test('a subscription its push service dropped is deleted, and only that one', async () => {
        const owner = await createTestAccount();
        const deviceId = await device(owner.userId);
        await notifications.putRegistration({
            userId: owner.userId,
            deviceId,
            target: { webPush: subscription },
        });
        await notifications.dropWebSubscription(
            deviceId,
            'https://fcm.googleapis.com/fcm/send/other',
        );
        expect(
            (await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' }))!
                .webPush,
        ).toHaveLength(1);
        await notifications.dropWebSubscription(deviceId, subscription.endpoint);
        expect(
            (await notifications.recordEvent({ userId: owner.userId, kind: 'new-device' }))!
                .webPush,
        ).toEqual([]);
    });

    test('the table refuses a subscription that is not one, and a row that is both or neither', async () => {
        const owner = await createTestAccount();
        const deviceId = await device(owner.userId);
        for (const bad of [
            { ...subscription, endpoint: 'http://fcm.googleapis.com/x' },
            { ...subscription, p256dh: 'short' },
            { ...subscription, auth: 'C'.repeat(30) },
        ])
            await expect(
                notifications.putRegistration({
                    userId: owner.userId,
                    deviceId,
                    target: { webPush: bad },
                }),
            ).rejects.toThrow();
        await expect(
            db.insert(notificationRegistrations).values({
                deviceId,
                userId: owner.userId,
                handle: handle('A'),
                webEndpoint: subscription.endpoint,
                webP256dh: subscription.p256dh,
                webAuth: subscription.auth,
            }),
        ).rejects.toThrow();
        await expect(
            db.insert(notificationRegistrations).values({ deviceId, userId: owner.userId }),
        ).rejects.toThrow();
    });
});

/*
 * The HushOS folder in a Mac's Finder: told that its drive changed, once, and again when it
 * changes again, however it was changed. A Mac that isn't told shows old files until its app is
 * opened; one that is told too often is throttled by Apple, and then not told at all.
 */
describe('a Mac’s folder', () => {
    const start = new Date('2026-12-04T10:00:00Z');
    const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);

    async function mac(letter: string) {
        const account = await createTestAccount();
        const deviceId = await device(account.userId);
        const tokenHash = randomBytes(32);
        await db.insert(sessions).values({
            userId: account.userId,
            deviceId,
            tokenHash,
            credentialVersion: 1,
            expiresAt: new Date(Date.now() + 3_600_000),
        });
        const put = (to: string) =>
            notifications.putFolderRegistration({
                userId: account.userId,
                deviceId,
                handle: handle(to),
                tokenHash,
            });
        expect(await put(letter)).toBe(true);
        return { ...account, deviceId, tokenHash, put };
    }
    /* What every write to a drive does to its counter, whatever it changed there. */
    async function change(workspaceId: string, by = 1) {
        await db.transaction(async (tx) => {
            await tx.execute(sql`set local hushos.numbers_by_hand = 'on'`);
            await tx
                .update(workspaces)
                .set({ changeSeq: sql`${workspaces.changeSeq} + ${by}` })
                .where(eq(workspaces.id, workspaceId));
        });
    }
    /* A worker's round with a relay that takes everything. */
    async function told(now: Date) {
        const pings = await notifications.takeFolderPings(now, 20);
        await notifications.folderPingsTaken(pings);
        return pings.map((ping) => ping.handle).sort();
    }

    test('is told of a change once, and nobody else is', async () => {
        const owner = await mac('A');
        await mac('B');
        expect(await told(at(0))).toEqual([]);
        await change(owner.workspaceId);
        expect(await told(at(1))).toEqual([handle('A')]);
        expect(await told(at(100))).toEqual([]);
    });

    test('is told of a drive that keeps changing once each half minute, the last change included', async () => {
        const owner = await mac('A');
        await change(owner.workspaceId);
        expect(await told(at(0))).toEqual([handle('A')]);
        // Three hundred files copied in.
        await change(owner.workspaceId, 300);
        expect(await told(at(5))).toEqual([]);
        expect(await told(at(29))).toEqual([]);
        expect(await told(at(30))).toEqual([handle('A')]);
        expect(await told(at(90))).toEqual([]);
    });

    test('is told again when the relay never took it, or the worker stopped, and once only then', async () => {
        const owner = await mac('A');
        await change(owner.workspaceId);
        // Taken on, and never heard of again.
        const lost = await notifications.takeFolderPings(at(0), 20);
        expect(lost).toHaveLength(1);
        expect(await told(at(10))).toEqual([]);
        expect(await told(at(30))).toEqual([handle('A')]);
        expect(await told(at(90))).toEqual([]);
        // A worker's late word of an older push takes nothing back.
        await change(owner.workspaceId);
        expect(await told(at(120))).toEqual([handle('A')]);
        await notifications.folderPingsTaken(lost);
        expect(await told(at(180))).toEqual([]);
    });

    /* Signed out everywhere by a password change or a recovery while its PUT was on the way. */
    test('a session that ended registers nothing', async () => {
        const owner = await mac('A');
        await db.delete(sessions).where(eq(sessions.userId, owner.userId));
        await db.delete(folderRegistrations);
        expect(await owner.put('B')).toBe(false);
        expect(await db.select().from(folderRegistrations)).toEqual([]);
    });

    test('two workers never both tell it', async () => {
        const owner = await mac('A');
        await change(owner.workspaceId);
        const both = await Promise.all(
            Array.from({ length: 5 }, () => notifications.takeFolderPings(at(0), 20)),
        );
        expect(both.flat()).toHaveLength(1);
    });

    test('a removed Mac is told nothing, and its registration goes', async () => {
        const owner = await mac('A');
        await db
            .update(accountDevices)
            .set({ revokedAt: new Date() })
            .where(eq(accountDevices.id, owner.deviceId));
        await change(owner.workspaceId);
        expect(await told(at(0))).toEqual([]);
        expect(await notifications.dropRevokedRegistrations()).toBe(1);
        expect(await db.select().from(folderRegistrations)).toEqual([]);
    });

    /* Something may have changed between Finder's last look and the registration. */
    test('a handle new here is told once at once, and registering it again tells nothing', async () => {
        const owner = await mac('A');
        await change(owner.workspaceId);
        const before = await notifications.takeFolderPings(at(0), 20);
        expect(await owner.put('C')).toBe(true);
        // What the old one was told, the new one wasn't.
        await notifications.folderPingsTaken(before);
        expect(await told(at(1))).toEqual([handle('C')]);
        // Every start of the app.
        expect(await owner.put('C')).toBe(true);
        expect(await told(at(90))).toEqual([]);
    });

    /* Run out, or ended by a suspension, which removes no device: it could ask nothing when told. */
    test('a Mac whose session is over is told nothing', async () => {
        const [expiring, suspended] = [await mac('A'), await mac('B')];
        await db.delete(sessions).where(eq(sessions.userId, suspended.userId));
        await change(expiring.workspaceId);
        await change(suspended.workspaceId);
        expect(await told(new Date())).toEqual([handle('A')]);
        await change(expiring.workspaceId);
        expect(await told(new Date(Date.now() + 7_200_000))).toEqual([]);
    });

    test('only as many as asked for are held, who has waited longest first', async () => {
        const macs = [await mac('A'), await mac('B'), await mac('C')];
        for (const { workspaceId } of macs) await change(workspaceId);
        const first = await notifications.takeFolderPings(at(0), 2);
        expect(first).toHaveLength(2);
        const rest = await notifications.takeFolderPings(at(1), 2);
        expect([...first, ...rest].map((ping) => ping.handle).sort()).toEqual(
            ['A', 'B', 'C'].map(handle),
        );
    });
});
