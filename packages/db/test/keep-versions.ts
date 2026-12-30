import { randomUUID } from 'node:crypto';
import { openVersion, sealVersion } from '@hushos/crypto/drive';
import { historyKeyId } from '@hushos/crypto/history';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { applyCustomerState, applyGroupState, readingStamp } from '../src/billing';
import { db } from '../src/client';
import { restoreAsNew } from '../src/restore';
import { billingSubscriptions, fileVersions, groupBillingSubscriptions } from '../src/schema';
import { versionStatement } from '../src/signatures';
import { signerFor } from './helpers';
import { buffer, versionsOf } from './history-device';
import { rowOf, type driveOf, type Item } from './kept-device';

/* For the tests of a file that keeps many versions: what is there of one, and what a person does with it. */

type Drives = ReturnType<typeof driveOf>;
type Row = typeof fileVersions.$inferInsert;
/* What a test writes into a version's row: a value, or an expression of the database's. */
type Written = { [Column in Exclude<keyof Row, 'id'>]?: Row[Column] | SQL };

/* Its earlier versions that are there, the longest ago replaced first. */
export const earlierOf = async (item: Item) =>
    (await versionsOf(item.id))
        .filter((version) => version.status === 'ready' && version.supersededAt)
        .sort((a, b) => a.supersededAt!.getTime() - b.supersededAt!.getTime());
export const currentOf = async (item: Item) => (await rowOf(item.id)).currentVersionId!;
export async function versionRow(id: string) {
    const [row] = await db.select().from(fileVersions).where(eq(fileVersions.id, id));
    return row!;
}
export const setVersion = (id: string, to: Written) =>
    db.update(fileVersions).set(to).where(eq(fileVersions.id, id));

/* A save by `by`, and the version it made. `between`: what happens after it is begun and before it is finished. */
export async function saveOver(
    drives: Drives,
    item: Item,
    by = drives.owner,
    editSession?: { id: string; amends: string | null },
    between: () => void = () => {},
    size?: bigint,
) {
    const keyId = buffer(await historyKeyId(item.key));
    const begun = await drives.upload({ onto: item, keyId, editSession, size }, by);
    between();
    await begun.finish();
    return currentOf(item);
}

/* An earlier version restored as a new one by `by`'s device, and the version that made. */
export async function restore(drives: Drives, item: Item, fromId: string, by = drives.owner) {
    const from = await versionRow(fromId);
    const file = await rowOf(item.id);
    const at = { workspaceId: drives.workspaceId, nodeId: item.id, objectId: from.objectId! };
    const opened = await openVersion(from.contentKeyEnvelope!, item.key, {
        ...at,
        versionId: fromId,
        suite: 2,
    });
    const versionId = randomUUID();
    const contentKeyEnvelope = buffer(
        await sealVersion(
            { contentKey: opened.contentKey, plaintextSize: 1000, thumbnailBytes: 0 },
            item.key,
            { ...at, versionId, suite: 2 },
        ),
    );
    const done = await restoreAsNew({
        workspaceId: drives.workspaceId,
        userId: by,
        nodeId: item.id,
        keyEnvelope: file.keyEnvelope!,
        fromVersionId: fromId,
        expectedVersionId: file.currentVersionId!,
        version: {
            id: versionId,
            contentKeyEnvelope,
            signature: signerFor(by).sign(
                versionStatement({ ...at, versionId, contentSuite: 2, contentKeyEnvelope }),
            ),
            keyId: buffer(await historyKeyId(item.key)),
        },
    });
    if (done.status !== 'ok') throw new Error(done.status);
    return versionId;
}

/*
 * So many earlier versions at once, copies of the row of one that is there: the bytes are its own, so a file is
 * charged once for all of them. `at` gives each what it is to have.
 */
export async function manyMore(like: string, count: number, at: (index: number) => Written) {
    const row = await versionRow(like);
    const rows = Array.from({ length: count }, (_, index) => ({
        ...row,
        ...at(index),
        id: randomUUID(),
    }));
    for (let i = 0; i < rows.length; i += 200)
        await db.insert(fileVersions).values(rows.slice(i, i + 200));
    return rows.map((each) => each.id);
}
export const ago = (time: string) => sql`now() - ${time}::interval`;

/*
 * What billing writes as it reads that a family, or a person, has this one plan now: until then and with so much
 * space, or none any more (null). `unpaid`: its first payment isn't in yet. `unread`: of a product it can't read.
 * With an `id`, the same subscription as before.
 */
type Plan = {
    until: Date;
    quotaBytes: bigint;
    unpaid?: boolean;
    unread?: boolean;
    id?: string;
    status?: string;
};
const subscription = ({ until, quotaBytes, unpaid, id, status }: Plan) => ({
    id: id ?? randomUUID(),
    productId: 'prod_test',
    productName: 'A plan',
    status: status ?? 'active',
    recurringInterval: 'month',
    amount: 1500,
    currency: 'usd',
    units: 6,
    paidUnits: 6,
    pendingUnits: null,
    pendingProductId: null,
    paidTier: unpaid ? null : { productId: 'prod_test', quotaBytes },
    includedMembers: 6,
    quotaBytes,
    currentPeriodStart: new Date(Math.min(Date.now(), until.getTime()) - 1000),
    currentPeriodEnd: until,
    cancelAtPeriodEnd: false,
    endedAt: null,
});
const reading = async () =>
    ({ readingFrom: await readingStamp(), provider: 'polar', graceMs: 0 }) as const;
export async function familyPays(groupId: string, plan: Plan | null) {
    const plans = plan ? [subscription(plan)] : [];
    const done = await applyGroupState({
        ...(await reading()),
        groupId,
        customerId: `customer of ${groupId}`,
        subscriptions: plan?.unread ? [] : plans,
        ...(plan?.unread && { unread: plans, keepIds: plans.map(({ id }) => id) }),
    });
    if (done.outcome !== 'applied') throw new Error(done.outcome);
}
export async function personPays(userId: string, plan: Plan | null) {
    const done = await applyCustomerState({
        ...(await reading()),
        userId,
        customerId: `customer of ${userId}`,
        subscriptions: plan ? [subscription(plan)] : [],
    });
    if (done !== 'applied') throw new Error(done);
}

/*
 * Billing hears of the subscriptions whose time has run out: that they ended with it, or that they are `unpaid`. Of
 * one that was already, that it is closed as of now.
 */
export async function billingHears(what: 'ended' | 'unpaid' = 'ended') {
    const isOver = (row: { currentPeriodEnd: Date }) =>
        row.currentPeriodEnd.getTime() <= Date.now();
    const heard = <Row extends { currentPeriodEnd: Date; status: string }>(row: Row) => {
        if (!isOver(row)) return { ...row, endedAt: null };
        if (row.status === 'unpaid') return { ...row, endedAt: new Date() };
        if (what === 'unpaid') return { ...row, status: what, endedAt: null };
        return { ...row, status: 'canceled', endedAt: row.currentPeriodEnd };
    };
    const own = await db
        .select()
        .from(billingSubscriptions)
        .where(isNull(billingSubscriptions.endedAt));
    for (const userId of new Set(own.map((row) => row.userId))) {
        const subscriptions = own.filter((row) => row.userId === userId).map(heard);
        if (!subscriptions.some(isOver)) continue;
        await applyCustomerState({
            ...(await reading()),
            userId,
            customerId: `customer of ${userId}`,
            subscriptions,
        });
    }
    const families = await db
        .select()
        .from(groupBillingSubscriptions)
        .where(
            and(
                isNull(groupBillingSubscriptions.endedAt),
                eq(groupBillingSubscriptions.productUnread, false),
            ),
        );
    for (const groupId of new Set(families.map((row) => row.groupId))) {
        const subscriptions = families
            .filter((row) => row.groupId === groupId)
            .map((row) => ({ ...heard(row), paidTier: undefined }));
        if (!subscriptions.some(isOver)) continue;
        await applyGroupState({
            ...(await reading()),
            groupId,
            customerId: `customer of ${groupId}`,
            subscriptions,
        });
    }
}
/* The card of whoever has an unpaid subscription is charged again: there is a plan until then. */
export async function chargedAgain(until: Date) {
    const again = <Row>(row: Row) => ({
        ...row,
        status: 'past_due',
        endedAt: null,
        currentPeriodStart: new Date(),
        currentPeriodEnd: until,
    });
    const own = await db
        .select()
        .from(billingSubscriptions)
        .where(
            and(isNull(billingSubscriptions.endedAt), eq(billingSubscriptions.status, 'unpaid')),
        );
    for (const row of own)
        await applyCustomerState({
            ...(await reading()),
            userId: row.userId,
            customerId: `customer of ${row.userId}`,
            subscriptions: [again(row)],
        });
    const families = await db
        .select()
        .from(groupBillingSubscriptions)
        .where(
            and(
                isNull(groupBillingSubscriptions.endedAt),
                eq(groupBillingSubscriptions.status, 'unpaid'),
            ),
        );
    for (const row of families)
        await applyGroupState({
            ...(await reading()),
            groupId: row.groupId,
            customerId: `customer of ${row.groupId}`,
            subscriptions: [{ ...again(row), paidTier: undefined }],
        });
}

/* Until somebody else waits for a lock, for a test whose connection holds one; or, with false, until `done`. */
export async function waited(done = () => false) {
    for (let tries = 0; tries < 500; tries++) {
        const { rows } = await db.execute<{ waiting: number }>(sql`
            select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`);
        if (rows[0]!.waiting) return true;
        if (done()) return false;
        await new Promise((again) => setTimeout(again, 10));
    }
    throw new Error('Nobody ever waited.');
}
