import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const setting = vi.hoisted(() => ({ on: true }));
vi.mock('@hushos/env/versions', () => ({
    versionsEnv: {
        get DRIVE_KEEP_VERSIONS_ENABLED() {
            return setting.on;
        },
    },
}));
vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: { BILLING_PROVIDER: 'polar' },
}));

import { deletesAccount } from '../test/accounts';
import {
    behindRow,
    closeDatabase,
    deleteTestAccount,
    resetDatabase,
    setTestMember,
} from '../test/helpers';
import {
    ago,
    currentOf,
    familyPays,
    personPays,
    restore,
    setVersion,
    waited,
} from '../test/keep-versions';
import { rowOf, type Item } from '../test/kept-device';
import * as signed from '../test/signed';
import {
    add,
    DAY,
    dueAgain,
    familyWith,
    fileOf,
    GIB,
    heldBy,
    MIB,
    owed,
    person,
    save,
    setStorage,
    storageOf,
    thereIs,
    told,
    type Place,
} from '../test/space';
import { getStorageAllowance } from './auth';
import { db } from './client';
import * as drive from './drive';
import * as groups from './groups';
import { makeRoom } from './make-room';
import { driveRoom } from './schema';

/*
 * What earlier versions may keep out of a drive: nothing (docs/version-history-design.md 3). Each test has a drive
 * of a few MiB, or a family's of a few GiB, and asks what is let in, what an upload is told, and who owes room for it.
 */
/* Until so many others wait for a lock. */
async function waiting(count: number) {
    for (let tries = 0; tries < 300; tries++) {
        const { rows } = await db.execute<{ waiting: number }>(sql`
            select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`);
        if (rows[0]!.waiting >= count) return;
        await new Promise((again) => setTimeout(again, 10));
    }
    throw new Error('Too few of them waited.');
}

beforeEach(async () => {
    setting.on = true;
    await resetDatabase();
});
afterAll(closeDatabase);

/* A drive of 10 MiB that is full: a file of 1, and six more earlier versions of it of 1, 1, 1, 2, 2 and 2. */
async function fullOfVersions() {
    const own = await person(10n * MIB);
    const file = await fileOf(
        own,
        [1n, 1n, 1n, 2n, 2n, 2n, 1n].map((size) => size * MIB),
    );
    expect(await heldBy(own)).toEqual({ used: 10, present: 1, reserved: 0 });
    return { own, ...file };
}
async function copyOf(own: Place, item: Item) {
    const [epoch, id] = [(await drive.allocateKeyEpochs(own.workspaceId, 1))!.from, randomUUID()];
    const done = await signed.copyFile({
        workspaceId: own.workspaceId,
        userId: own.userId,
        sourceNodeId: item.id,
        sourceVersionId: await currentOf(item),
        node: {
            id,
            parentId: own.base.id,
            envelopes: {
                keyEpoch: epoch,
                parentKeyEpoch: own.base.epoch,
                keyEnvelope: randomBytes(72),
                metadataEnvelope: randomBytes(100),
            },
        },
        version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
    });
    return done.status;
}

describe('an upload', () => {
    test('that earlier versions are in the way of is let in, and they make room, the longest ago replaced first', async () => {
        const { own, item, earlier } = await fullOfVersions();
        expect(await told(add(own, 3n * MIB))).toBe('done');
        expect(await heldBy(own)).toEqual({ used: 13, present: 4, reserved: 0 });
        expect(await owed()).toMatchObject([
            { workspaceId: own.workspaceId, groupId: null, keepTo: 10n * MIB, wanted: null },
        ]);
        expect(await makeRoom(60_000)).toMatchObject({ purged: 3, failed: 0, wrong: 0 });
        expect(await heldBy(own)).toEqual({ used: 10, present: 4, reserved: 0 });
        expect(await thereIs(item)).toEqual(earlier.slice(3));
        // There is room, so nobody owes any.
        await makeRoom(60_000);
        expect(await owed()).toEqual([]);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('of a copy, too', async () => {
        const { own, item } = await fullOfVersions();
        expect(await copyOf(own, item)).toBe('ok');
        expect(await heldBy(own)).toEqual({ used: 11, present: 2, reserved: 0 });
        expect(await owed()).toHaveLength(1);
        await setStorage(own, { baseQuotaBytes: 5n * MIB });
        expect(await copyOf(own, item)).toBe('making-room');
        expect(await owed()).toMatchObject([{ wanted: MIB }]);
    });

    test('is refused where the server keeps one version, as ever, and nobody is asked to make room', async () => {
        const { own, item, earlier } = await fullOfVersions();
        setting.on = false;
        expect(await told(add(own, 1n))).toBe('over-quota');
        expect(await copyOf(own, item)).toBe('over-quota');
        expect((await getStorageAllowance(own.userId))!.availableBytes).toBe('0');
        expect(await owed()).toEqual([]);
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier);
    });

    test('has room made for it once it is stored, however often the worker comes before that', async () => {
        const { own, item, earlier } = await fullOfVersions();
        const upload = await own.upload({ into: own.base, size: MIB });
        expect(await makeRoom(60_000)).toMatchObject({ looked: 1, purged: 0 });
        await upload.finish();
        expect(await makeRoom(60_000)).toMatchObject({ looked: 1, purged: 1 });
        expect(await thereIs(item)).toEqual(earlier.slice(1));
    });

    test('is refused where the files themselves leave no room, with what they do leave', async () => {
        const own = await person(10n * MIB);
        await fileOf(own, [2n * MIB, 6n * MIB]);
        expect((await getStorageAllowance(own.userId))!.availableBytes).toBe(String(4n * MIB));
        // What is being uploaded counts, too.
        await own.upload({ into: own.base, size: 3n * MIB });
        expect((await getStorageAllowance(own.userId))!.availableBytes).toBe(String(MIB));
        expect(await told(add(own, MIB + 1n))).toBe('over-quota');
        expect(await told(add(own, MIB))).toBe('done');
    });

    test('waits once the drive holds twice its space, and goes on when protected versions made way', async () => {
        const own = await person(10n * MIB);
        const { item, earlier } = await fileOf(own, [3n * MIB, 4n * MIB, 3n * MIB]);
        for (const id of earlier)
            await setVersion(id, { guardUntil: sql`now() + interval '20 days'` });
        await setStorage(own, { baseQuotaBytes: 6n * MIB });
        // Beside 3 of the file: 7 of earlier versions, all of them protected.
        expect(await told(add(own, 2n * MIB))).toBe('done');
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier);
        expect(await heldBy(own)).toEqual({ used: 12, present: 5, reserved: 0 });
        expect(await told(add(own, MIB))).toBe('making-room');
        expect(await owed()).toMatchObject([{ keepTo: 6n * MIB, wanted: MIB }]);
        await makeRoom(60_000);
        // Of the two that were the file for as long, the one replaced longer ago.
        expect(await thereIs(item)).toEqual(earlier.slice(1));
        expect(await told(add(own, MIB))).toBe('done');
    });

    /* A drive of 10 MiB that holds twice that, all of it protected but the files, of `live` MiB. */
    async function atTheCeiling(live: bigint) {
        const own = await person(40n * MIB);
        const sizes = Array.from({ length: Number(20n - live) }, () => MIB);
        const { item, earlier } = await fileOf(own, [...sizes, live * MIB]);
        for (const id of earlier)
            await setVersion(id, { guardUntil: sql`now() + interval '20 days'` });
        await setStorage(own, { baseQuotaBytes: 10n * MIB });
        return { own, item, earlier };
    }
    test('takes no protected version once it is in, only what it waited for', async () => {
        const { own, item, earlier } = await atTheCeiling(2n);
        expect(await told(add(own, MIB))).toBe('making-room');
        expect(await makeRoom(60_000)).toMatchObject({ purged: 1 });
        expect(await told(add(own, MIB))).toBe('done');
        expect(await makeRoom(60_000)).toMatchObject({ looked: 1, purged: 0 });
        expect(await thereIs(item)).toEqual(earlier.slice(1));
    });
    test('nor where it got in before the worker came', async () => {
        const { own, item, earlier } = await atTheCeiling(2n);
        expect(await told(add(own, MIB))).toBe('making-room');
        await drive.discardVersion(own.workspaceId, earlier[0]!, own.userId);
        expect(await told(add(own, MIB))).toBe('done');
        expect(await owed()).toMatchObject([{ wanted: null, wantedAt: null }]);
        expect(await makeRoom(60_000)).toMatchObject({ purged: 0 });
        expect(await thereIs(item)).toEqual(earlier.slice(1));
    });
    test('is forgotten once there was room for it, though something else is still being uploaded', async () => {
        const { own, earlier } = await atTheCeiling(2n);
        expect(await told(add(own, 2n * MIB))).toBe('making-room');
        for (const id of earlier.slice(0, 11))
            await drive.discardVersion(own.workspaceId, id, own.userId);
        await own.upload({ into: own.base, size: MIB });
        expect(await owed()).toMatchObject([{ wanted: 2n * MIB }]);
        expect(await makeRoom(60_000)).toMatchObject({ looked: 1, purged: 0 });
        expect(await owed()).toMatchObject([{ wanted: null }]);
    });
    test('isn’t kept waiting by a larger one that nobody asks for any more', async () => {
        const own = await person(40n * MIB);
        await add(own, 4n * MIB);
        const grows = await fileOf(own, [4n * MIB, MIB]);
        const full = await fileOf(
            own,
            Array.from({ length: 11 }, () => MIB),
        );
        for (const id of [...grows.earlier, ...full.earlier])
            await setVersion(id, { guardUntil: sql`now() + interval '20 days'` });
        await setStorage(own, { baseQuotaBytes: 10n * MIB });
        expect(await heldBy(own)).toEqual({ used: 20, present: 6, reserved: 0 });
        expect(await told(add(own, 3n * MIB))).toBe('making-room');
        // The files grow by what was there already, and three more have no room beside them.
        expect(await told(restore(own, grows.item, grows.earlier[0]!))).toBe('done');
        const heard: string[] = [];
        for (let minute = 0; minute < 3; minute++) {
            heard.push(await told(add(own, MIB)));
            await makeRoom(60_000);
        }
        expect(heard).toEqual(['making-room', 'making-room', 'done']);
    });

    test('has room made for the largest that waits, whichever asked last', async () => {
        const own = await person(20n * MIB);
        const eight = Array.from({ length: 8 }, () => MIB);
        const { item, earlier } = await fileOf(own, [...eight, 3n * MIB]);
        for (const id of earlier)
            await setVersion(id, { guardUntil: sql`now() + interval '20 days'` });
        await setStorage(own, { baseQuotaBytes: 6n * MIB });
        expect(await told(add(own, 3n * MIB))).toBe('making-room');
        const [first] = await owed();
        expect(await told(add(own, 2n * MIB))).toBe('making-room');
        // The time is the larger one's own, or a smaller one's tries would keep it there when nobody asks for it.
        expect(await owed()).toMatchObject([{ wanted: 3n * MIB, wantedAt: first!.wantedAt }]);
        await makeRoom(60_000);
        expect(await thereIs(item)).toHaveLength(6);
        expect(await told(add(own, 3n * MIB))).toBe('done');
    });

    test('was let in by the space there was, which is what its drive keeps, though it has less by the time room is made', async () => {
        const own = await person(10n * MIB);
        const sizes = [2n, 2n, 2n, 2n, 1n, 1n].map((size) => size * MIB);
        const { item, earlier } = await fileOf(own, sizes, [60, 50, 40, 30, 20]);
        expect(await told(add(own, MIB))).toBe('done');
        await setStorage(own, { baseQuotaBytes: 7n * MIB });
        expect(await told(add(own, MIB))).toBe('done');
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier.slice(1));
    });

    test('that waited and asked no more costs nothing', async () => {
        const own = await person(9n * MIB);
        const { item, earlier } = await fileOf(own, [7n * MIB, 2n * MIB]);
        await setVersion(earlier[0]!, { guardUntil: sql`now() + interval '20 days'` });
        await setStorage(own, { baseQuotaBytes: 5n * MIB });
        expect(await told(add(own, 2n * MIB))).toBe('making-room');
        // Nor one that would be refused by now: the files have less room.
        await setStorage(own, { baseQuotaBytes: 3n * MIB });
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier);
        await setStorage(own, { baseQuotaBytes: 5n * MIB });
        expect(await told(add(own, 2n * MIB))).toBe('making-room');
        await db.execute(
            sql`update drive_room set look_at = now(), wanted_at = now() - interval '61 minutes'`,
        );
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier);
    });
});

describe('a restore', () => {
    /* 10 MiB: a file of 1 that was 6, beside another file of so many. */
    async function shrunk(other: bigint) {
        const own = await person(100n * MIB);
        const file = await fileOf(own, [6n * MIB, MIB]);
        await add(own, other * MIB);
        await setStorage(own, { baseQuotaBytes: 10n * MIB });
        return { own, ...file };
    }
    test('needs room for what the file grows by, whichever way it is done', async () => {
        const fits = await shrunk(4n);
        expect(await told(restore(fits.own, fits.item, fits.earlier[0]!))).toBe('done');
        expect(await heldBy(fits.own)).toEqual({ used: 11, present: 10, reserved: 0 });
        const no = await shrunk(5n);
        expect(await told(restore(no.own, no.item, no.earlier[0]!))).toBe('over-quota');
        const swap = () => drive.restoreVersion(no.own.workspaceId, no.earlier[0]!, no.own.userId);
        expect((await swap()).status).toBe('over-quota');
        expect(await thereIs(no.item)).toEqual(no.earlier);
        // As ever where a server keeps one version, which has room for both.
        setting.on = false;
        expect((await swap()).status).toBe('ok');
    });
    test('to a smaller one is never refused, however full the drive', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await fileOf(own, [MIB, 6n * MIB]);
        await add(own, 3n * MIB);
        await setStorage(own, { baseQuotaBytes: 2n * MIB });
        expect(await told(restore(own, item, earlier[0]!))).toBe('done');
        expect(await heldBy(own)).toMatchObject({ present: 4 });
    });
});

describe('after a plan ended', () => {
    /* 10 MiB of space, that was 50 until a moment ago, and a file of 2 beside its earlier versions. */
    async function paidOnce(...earlierSizes: bigint[]) {
        const own = await person(10n * MIB);
        await personPays(own.userId, {
            until: new Date(Date.now() + 30 * DAY),
            quotaBytes: 40n * MIB,
        });
        const file = await fileOf(own, [...earlierSizes.map((size) => size * MIB), 2n * MIB]);
        await personPays(own.userId, null);
        return { own, ...file };
    }
    test('its earlier versions stay as far as its space went, and are in nobody’s way', async () => {
        const { own, item, earlier } = await paidOnce(20n, 15n);
        expect(await told(add(own, 9n * MIB))).toBe('over-quota');
        expect(await told(add(own, 8n * MIB))).toBe('done');
        await makeRoom(60_000);
        expect(await owed()).toEqual([]);
        expect(await thereIs(item)).toEqual(earlier);
    });
    test('past its space the one replaced the longest ago goes', async () => {
        const { own, item, earlier } = await paidOnce(20n, 25n);
        expect(await told(add(own, 5n * MIB))).toBe('done');
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier.slice(1));
    });
    test('beside a new plan it counts for 30 days, and then the new one’s space does', async () => {
        const { own, item, earlier } = await paidOnce(20n, 15n);
        await personPays(own.userId, {
            until: new Date(Date.now() + 30 * DAY),
            quotaBytes: 10n * MIB,
        });
        // 37 there, of 20 now and of 50 before.
        expect(await told(add(own, MIB))).toBe('done');
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier);
        await db.execute(sql`
            update storage_entitlements
            set starts_at = now() - interval '60 days', expires_at = now() - interval '31 days',
                revoked_at = case when revoked_at is not null then now() - interval '31 days' end
            where revoked_at is not null or expires_at <= now()`);
        await db.execute(sql`update drive_room set keep_to = ${20n * MIB}`);
        expect(await told(add(own, MIB))).toBe('done');
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier.slice(1));
    });
});

describe('who left a family', () => {
    /* Both have 7 GiB of earlier versions beside a file of 1, in their own files, and the family's 10. */
    async function inFamily() {
        const { ana, ben, groupId } = await familyWith(20n * GIB);
        const files = async (who: Place) => ({
            who,
            ...(await fileOf(who, [4n * GIB, 3n * GIB, GIB])),
        });
        const [anas, bens] = [await files(ana), await files(ben)];
        const until = new Date(Date.now() + 100 * DAY);
        await familyPays(groupId, { until, quotaBytes: 10n * GIB });
        return { anas, bens, groupId, until };
    }
    type Theirs = Awaited<ReturnType<typeof inFamily>>['bens'];
    const leave = async (groupId: string, { who }: Theirs) =>
        expect((await groups.leaveGroup(groupId, who.userId)).status).toMatch(/^(left|dissolved)$/);
    /* On their own 2 GiB again, nothing of theirs goes below the 10 the plan gave, and what is above does. */
    async function hasTen({ who, item, earlier }: Theirs) {
        await setStorage(who, { baseQuotaBytes: 2n * GIB });
        expect(await told(add(who, GIB))).toBe('done');
        await dueAgain();
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier);
        await setStorage(who, { baseQuotaBytes: 9n * GIB });
        expect(await told(add(who, 3n * GIB))).toBe('done');
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier.slice(1));
    }
    /* Whatever they are over, nothing goes. */
    async function losesNothing({ who, item, earlier }: Theirs) {
        await setStorage(who, { baseQuotaBytes: 2n * GIB });
        await db.insert(driveRoom).values({ workspaceId: who.workspaceId, keepTo: GIB });
        expect(await makeRoom(60_000)).toMatchObject({ looked: 1, purged: 0, failed: 0 });
        expect(await thereIs(item)).toEqual(earlier);
    }
    /* A new invitation, which empties what the membership says of the last time. */
    async function accepts(groupId: string, { userId }: Place, inviter: string) {
        const [{ email }] = (
            await db.execute<{ email: string }>(
                sql`select normalized_email as email from users where id = ${userId}`,
            )
        ).rows as [{ email: string }];
        const tokenHash = randomBytes(32);
        const invited = await groups.createInvitation({
            groupId,
            email,
            normalizedEmail: email,
            tokenHash,
            roles: [],
            invitedBy: inviter,
            expiresAt: new Date(Date.now() + DAY),
        });
        expect(invited.status).toBe('created');
        expect(await groups.acceptInvitation({ tokenHash, userId })).toMatchObject({
            status: 'accepted',
        });
    }

    test('has what its plan gave on that day, whatever it gives now', async () => {
        const { bens, groupId, until } = await inFamily();
        await leave(groupId, bens);
        // Those who are still in it need less, and pay for less.
        await familyPays(groupId, { until, quotaBytes: 2n * GIB });
        await hasTen(bens);
    });
    test('has it as they wait to be let in again, and once they are turned down', async () => {
        const { anas, bens, groupId } = await inFamily();
        await leave(groupId, bens);
        await accepts(groupId, bens.who, anas.who.userId);
        await setStorage(bens.who, { baseQuotaBytes: 2n * GIB });
        await db.insert(driveRoom).values({ workspaceId: bens.who.workspaceId, keepTo: GIB });
        await makeRoom(60_000);
        expect(await thereIs(bens.item)).toEqual(bens.earlier);
        const turned = { groupId, holderUserId: anas.who.userId, userId: bens.who.userId };
        expect(await groups.declinePending(turned)).toEqual({ status: 'declined' });
        await hasTen(bens);
    });
    test('has it once the family is deleted for good, and so has who left it last, its plan over by then', async () => {
        const { anas, bens, groupId } = await inFamily();
        await leave(groupId, bens);
        await familyPays(groupId, null);
        await leave(groupId, anas);
        await db.execute(sql`delete from workspaces where group_id = ${groupId}`);
        expect(await groups.purgeDissolvedFamilies(0)).toMatchObject({ families: 1 });
        await hasTen(bens);
        await hasTen(anas);
    });
    test.each([
        ['the larger first', 10n, 1n],
        ['the smaller first', 1n, 10n],
    ])('has the larger of two families’ one after the other, %s', async (_, first, second) => {
        const { bens, groupId, until } = await inFamily();
        await familyPays(groupId, { until, quotaBytes: first * GIB });
        await leave(groupId, bens);
        const other = await familyWith(second * GIB);
        await setTestMember({
            groupId: other.groupId,
            userId: bens.who.userId,
            state: 'active',
        });
        await leave(other.groupId, bens);
        await hasTen(bens);
    });
    test('has it for as long as they would have in the family, once they have a plan of their own', async () => {
        const { bens, groupId, until } = await inFamily();
        await familyPays(groupId, null);
        // Over for 40 days, and beside another plan it counts for 30.
        for (const [table, at] of [
            ['group_storage', 'expires_at'],
            ['group_storage', 'gave_until'],
            ['group_billing_subscriptions', 'ended_at'],
            ['group_billing_subscriptions', 'served_until'],
        ])
            await db.execute(
                sql`update ${sql.identifier(table!)} set ${sql.identifier(at!)} = now() - interval '40 days'`,
            );
        await personPays(bens.who.userId, { until, quotaBytes: 4n * GIB });
        await leave(groupId, bens);
        await db.insert(driveRoom).values({ workspaceId: bens.who.workspaceId, keepTo: GIB });
        expect(await makeRoom(60_000)).toMatchObject({ purged: 1 });
        expect(await thereIs(bens.item)).toEqual(bens.earlier.slice(1));
    });
    test('has nothing of a company they left, whose plan was never for their own files', async () => {
        const { bens, groupId } = await inFamily();
        await db.execute(sql`
            with company as (update groups set kind = 'org' where id = ${groupId})
            update group_memberships set group_kind = 'org' where group_id = ${groupId}`);
        await leave(groupId, bens);
        expect(await storageOf(bens.who.workspaceId)).toMatchObject({
            familyUntil: null,
            familySpace: null,
        });
    });
    test('loses nothing for space where what a plan gave isn’t known, also after a family where it is', async () => {
        const { anas, bens, groupId, until } = await inFamily();
        // Known, it would be less than either has.
        await familyPays(groupId, { until, quotaBytes: 2n * GIB });
        // As the migration has it of whoever left before this was written down.
        await setStorage(bens.who, { familyUntil: new Date(Date.now() - 60 * DAY) });
        await leave(groupId, bens);
        await losesNothing(bens);
        await db.delete(driveRoom);
        // Billing can't read the plan it has now.
        await familyPays(groupId, null);
        await db.execute(
            sql`update group_billing_subscriptions set product_unread = true, ended_at = null where group_id = ${groupId}`,
        );
        await leave(groupId, anas);
        await losesNothing(anas);
    });
    test('is held up by no upload to their own files, and holds up none', async () => {
        const { bens, groupId } = await inFamily();
        const { who } = bens;
        await setStorage(who, { baseQuotaBytes: 40n * GIB });
        const open = await who.upload({ into: who.base, size: MIB });
        let left!: ReturnType<typeof groups.leaveGroup>;
        let uploads!: Promise<string[]>;
        const space = {
            text: 'select 1 from workspace_storage where workspace_id = $1 for update',
            values: [who.workspaceId],
        };
        await behindRow(
            space,
            () => (left = groups.leaveGroup(groupId, who.userId)),
            async () => {
                // One that has the drive and waits for its space, and one that waits for the drive or the pool.
                uploads = Promise.all([told(open.finish()), told(add(who, MIB))]);
                await waiting(3);
            },
        );
        expect(await left).toEqual({ status: 'left' });
        expect(await uploads).toEqual(['done', 'done']);
        expect(await drive.auditUsage()).toEqual([]);
    });
    test('by deleting their account waits for their drive with none of its space held', async () => {
        const { bens } = await inFamily();
        const { workspaceId, userId } = bens.who;
        let deleted!: Promise<unknown>;
        // As an upload does: the drive first, and then its space.
        const upload = db.transaction(async (tx) => {
            await drive.lockWorkspace(tx, workspaceId);
            deleted = deletesAccount(userId);
            deleted.catch(() => {});
            await waited();
            await tx.execute(
                sql`update workspace_storage set reserved_bytes = reserved_bytes where workspace_id = ${workspaceId}`,
            );
        });
        expect([await told(upload), await deleted]).toEqual(['done', true]);
    });
});

describe('a family', () => {
    test('that is being changed holds up no upload, and neither is ended for the other', async () => {
        const { folder, groupId } = await familyWith(3n * GIB);
        await fileOf(folder, [GIB, GIB, GIB]);
        let upload!: Promise<string>;
        let done = false;
        // As a change to the family does: its row first, and then its folders.
        const change = db.transaction(async (tx) => {
            await tx.execute(sql`select 1 from groups where id = ${groupId} for update`);
            upload = told(add(folder, GIB)).finally(() => (done = true));
            await waited(() => done);
            await tx.execute(
                sql`select 1 from workspaces where id = ${folder.workspaceId} for no key update`,
            );
        });
        expect([await told(change), await upload]).toEqual(['done', 'done']);
        expect(await owed()).toMatchObject([{ groupId }]);
    });
    test('that is gone owes nothing', async () => {
        await db.insert(driveRoom).values({ groupId: randomUUID(), keepTo: GIB });
        expect(await makeRoom(60_000)).toMatchObject({ looked: 1, failed: 0 });
        expect(await owed()).toEqual([]);
    });
    test('has a move held to twice its space with all that it reserves', async () => {
        const { ana, folder } = await familyWith(10n * GIB);
        const { item } = await fileOf(ana, [4n * GIB, GIB]);
        await fileOf(
            folder,
            Array.from({ length: 14 }, () => GIB),
        );
        const moveOf = {
            workspaceId: ana.workspaceId,
            nodeId: item.id,
            versionId: await currentOf(item),
        };
        const moves = (size: bigint) => folder.upload({ into: folder.base, moveOf, size });
        // 19 are stored, and the copy is 3 more than the file is now.
        expect(await told(moves(4n * GIB))).toBe('making-room');
        expect(await owed()).toMatchObject([{ wanted: 3n * GIB }]);
        expect(await told(moves(2n * GIB))).toBe('done');
    });
    test.each([false, true])(
        'has no move land on room that another upload has by now: the switch off as it begins, then %s',
        async (after) => {
            const { ana, folder } = await familyWith(10n * GIB);
            const { item, earlier } = await fileOf(ana, [4n * GIB, GIB]);
            const moveOf = {
                workspaceId: ana.workspaceId,
                nodeId: item.id,
                versionId: await currentOf(item),
            };
            setting.on = false;
            const moved = await folder.upload({ into: folder.base, moveOf, size: 5n * GIB });
            expect((await storageOf(folder.workspaceId)).reservedBytes).toBe(0n);
            await drive.discardVersion(ana.workspaceId, earlier[0]!, ana.userId);
            expect(await told(add(folder, 9n * GIB))).toBe('done');
            setting.on = after;
            expect(await told(moved.finish())).toBe('move-stale');
            expect(await heldBy(folder)).toMatchObject({ used: 9 * 1024, reserved: 0 });
        },
    );
    test('owes the room together: whoever the upload was from may be gone the same minute', async () => {
        const { ana, ben, folder, groupId } = await familyWith(10n * GIB);
        const { item, earlier } = await fileOf(folder, [3n * GIB, 3n * GIB, 3n * GIB]);
        // Ben's own files are in the pool as well.
        expect(await told(add(ben, 2n * GIB))).toBe('done');
        expect(await owed()).toMatchObject([{ workspaceId: null, groupId, keepTo: 10n * GIB }]);
        expect(await told(add(folder, 2n * GIB, ben.userId))).toBe('done');
        await setTestMember({ groupId, userId: ben.userId, state: 'left' });
        await deleteTestAccount(ben.userId);
        await makeRoom(60_000);
        // 11 of 10 without what Ben took with him.
        expect(await thereIs(item)).toEqual(earlier.slice(1));
        await makeRoom(60_000);
        expect(await owed()).toEqual([]);
        expect(await told(add(ana, 5n * GIB))).toBe('done');
    });
    test('is told to wait, and refused, by the others’ parts in whole GiB', async () => {
        const { ana, ben, folder } = await familyWith(4n * GIB);
        await add(ben, MIB);
        const { earlier, item } = await fileOf(folder, [2n * GIB, GIB]);
        for (const id of earlier)
            await setVersion(id, { guardUntil: sql`now() + interval '1 day'` });
        // Ben's byte counts for a GiB, so 2 GiB are free to the files here, and no byte more.
        expect(await told(add(ana, 2n * GIB + 1n))).toBe('over-quota');
        expect(await told(add(ana, 2n * GIB))).toBe('done');
        expect(await told(save(folder, item, MIB))).toBe('over-quota');
        expect((await getStorageAllowance(ana.userId))!.own!.freeBytes).toBe('0');
        await makeRoom(60_000);
        expect(await thereIs(item)).toEqual(earlier);
    });
    test('has a member’s move out of the pool’s own bytes let in as ever, and its earlier versions not leant on', async () => {
        const { ana, folder } = await familyWith(10n * GIB);
        const { item } = await fileOf(ana, [4n * GIB, 2n * GIB]);
        const source = {
            workspaceId: ana.workspaceId,
            nodeId: item.id,
            versionId: await currentOf(item),
        };
        const moved = await folder.upload(
            { into: folder.base, moveOf: source, size: 3n * GIB },
            ana.userId,
        );
        // What it is more than the file now, though its versions free 6 GiB.
        expect((await storageOf(folder.workspaceId)).reservedBytes).toBe(GIB);
        // Some of them went meanwhile, to make room.
        const [first] = await thereIs(item);
        await setVersion(first!, { supersededAt: ago('9 days') });
        await add(ana, 4n * GIB);
        await add(folder, GIB);
        expect(await makeRoom(60_000)).toMatchObject({ purged: 1 });
        await moved.finish();
        expect((await rowOf(item.id)).purgedAt).not.toBeNull();
        expect(await heldBy(folder)).toMatchObject({ used: 4096, present: 4096, reserved: 0 });
        expect(await drive.auditUsage()).toEqual([]);
    });
});

describe('a counter that is wrong', () => {
    test('is counted again before it refuses an upload that fits, though not at every try', async () => {
        const own = await person(10n * MIB);
        await add(own, 2n * MIB);
        await setStorage(own, { usedBytes: 12n * MIB, presentBytes: 12n * MIB });
        expect(await told(add(own, 8n * MIB))).toBe('done');
        expect(await heldBy(own)).toEqual({ used: 10, present: 10, reserved: 0 });
        await setStorage(own, { usedBytes: 9n * MIB, presentBytes: 11n * MIB });
        expect(await told(add(own, 2n * MIB))).toBe('over-quota');
        expect(await heldBy(own)).toEqual({ used: 9, present: 11, reserved: 0 });
    });
    test('never says there is less room than what is stored leaves', async () => {
        const own = await person(10n * MIB);
        await add(own, 2n * MIB);
        await setStorage(own, { presentBytes: 9n * MIB });
        expect((await getStorageAllowance(own.userId))!.availableBytes).toBe(String(8n * MIB));
    });
    test('takes no version, whichever of the two it is, and is right for the next run', async () => {
        for (const wrong of [
            { usedBytes: 14n * MIB },
            { usedBytes: 14n * MIB, presentBytes: 0n },
        ]) {
            const own = await person(10n * MIB);
            const { item, earlier } = await fileOf(own, [4n * MIB, 2n * MIB]);
            await setStorage(own, wrong);
            expect(await told(add(own, 2n * MIB))).toBe('done');
            expect(await makeRoom(60_000)).toMatchObject({ purged: 0, wrong: 1 });
            expect(await thereIs(item)).toEqual(earlier);
            expect(await heldBy(own)).toEqual({ used: 8, present: 4, reserved: 0 });
            await makeRoom(60_000);
            expect(await owed()).toEqual([]);
            expect(await thereIs(item)).toEqual(earlier);
        }
    });
    test('of the files alone, takes none either until it is set right', async () => {
        const own = await person(7n * MIB);
        const { item, earlier } = await fileOf(own, [4n * MIB, 2n * MIB]);
        await setStorage(own, { presentBytes: 0n });
        expect(await told(add(own, 2n * MIB))).toBe('done');
        expect(await makeRoom(60_000)).toMatchObject({ purged: 0, wrong: 1 });
        expect(await thereIs(item)).toEqual(earlier);
        expect(await makeRoom(60_000)).toMatchObject({ purged: 1, wrong: 0 });
        expect(await heldBy(own)).toEqual({ used: 4, present: 4, reserved: 0 });
    });
    test('that nobody has counted yet is today’s check, until the worker or a refusal has', async () => {
        const { own } = await fullOfVersions();
        await setStorage(own, { presentBytes: null, countedAt: new Date() });
        expect((await getStorageAllowance(own.userId))!.availableBytes).toBe('0');
        expect(await told(add(own, MIB))).toBe('over-quota');
        expect(await makeRoom(60_000)).toMatchObject({ counted: 1, purged: 0 });
        expect(await heldBy(own)).toEqual({ used: 10, present: 1, reserved: 0 });
        await setStorage(own, { presentBytes: null, countedAt: null });
        expect(await told(add(own, MIB))).toBe('done');
    });
});

test('room is looked for again only after an hour where nothing more may go', async () => {
    const own = await person(6n * MIB);
    const { item, earlier } = await fileOf(own, [5n * MIB, MIB]);
    await setVersion(earlier[0]!, { guardUntil: sql`now() + interval '1 day'` });
    await add(own, 2n * MIB);
    expect(await makeRoom(60_000)).toMatchObject({ looked: 1, purged: 0 });
    await setVersion(earlier[0]!, { guardUntil: null });
    expect(await makeRoom(60_000)).toMatchObject({ looked: 0 });
    await dueAgain();
    expect(await makeRoom(60_000)).toMatchObject({ looked: 1, purged: 1 });
    expect(await thereIs(item)).toEqual([]);
});
