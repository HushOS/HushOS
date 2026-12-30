import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDatabase, createTestAccount, lockObserver, resetDatabase } from '../test/helpers';
import { db } from './client';
import * as growth from './growth';
import { affiliateChanges, affiliateEarnings, affiliates } from './schema';

/*
 * When an affiliate's commission may be paid out, what "Mark as paid" marks, and what is still to
 * be asked of the provider about their code. Money goes out by these: never before the refund
 * window is over, never twice, never another sum than the operator saw.
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const operator: growth.ChangedBy = { role: 'operator', userId: null };
let made = 0;
async function affiliate(name = 'nia', parentId: string | null = null) {
    made += 1;
    return growth.createAffiliate(
        {
            name,
            slug: `${name}-${made}`,
            code: `${name}${made}`,
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            commissionBps: 2000,
            userId: null,
            notes: null,
            providerDiscountId: `disc_${name}`,
            parentId,
        },
        operator,
    );
}
/* An order of 100.00, so a commission of 20.00, paid this long ago. */
async function sold(affiliateId: string, ago: number, currency = 'usd') {
    const orderId = `order_${randomUUID()}`;
    await growth.recordEarning({ affiliateId, orderId, userId: null, currency, netAmount: 10_000 });
    const paidAt = new Date(Date.now() - ago);
    await db
        .update(affiliateEarnings)
        .set({ orderPaidAt: paidAt })
        .where(eq(affiliateEarnings.orderId, orderId));
    return { orderId, paidAt };
}
const earnings = async (id: string, asOf?: Date) =>
    (await growth.affiliateStats(id, undefined, asOf)).earnings;
const changed = expect.objectContaining({ name: 'PayoutChangedError' });

describe('30 days from the payment', () => {
    test('a commission waits until then to the millisecond, and says when the first is ready', async () => {
        const nia = await affiliate();
        const { paidAt } = await sold(nia.id, 10 * DAY);
        await sold(nia.id, 2 * DAY);
        const ready = new Date(paidAt.getTime() + 30 * DAY);
        expect(await earnings(nia.id, new Date(ready.getTime() - 1))).toEqual({
            usd: { waiting: 4000, nextReadyAt: ready, ready: 0, paid: 0 },
        });
        expect(await earnings(nia.id, ready)).toEqual({
            usd: {
                waiting: 2000,
                nextReadyAt: expect.any(Date),
                ready: 2000,
                paid: 0,
            },
        });
    });

    test('what waits is not marked with what is ready, even by a page whose clock is ahead', async () => {
        const nia = await affiliate();
        await sold(nia.id, 31 * DAY);
        await sold(nia.id, 29 * DAY);
        const ahead = new Date(Date.now() + 5 * DAY);
        await expect(
            growth.markEarningsPaid(nia.id, { asOf: ahead, ready: { usd: 4000 } }, operator),
        ).rejects.toEqual(changed);
        await growth.markEarningsPaid(nia.id, { asOf: new Date(), ready: { usd: 2000 } }, operator);
        expect(await earnings(nia.id)).toMatchObject({
            usd: { waiting: 2000, ready: 0, paid: 2000 },
        });
    });
});

describe('mark as paid', () => {
    test('marks what was shown and leaves what became ready since, each currency by itself', async () => {
        const nia = await affiliate();
        await sold(nia.id, 40 * DAY);
        await sold(nia.id, 35 * DAY, 'inr');
        const { paidAt } = await sold(nia.id, 30 * DAY + 60_000);
        // The page was read just before the last one was ready.
        const asOf = new Date(paidAt.getTime() + 30 * DAY - 1);
        const account = await createTestAccount({ email: 'ops@hushos.test' });
        const marked = await growth.markEarningsPaid(
            nia.id,
            { asOf, ready: { usd: 2000, inr: 2000 } },
            { role: 'operator', userId: account.userId },
        );
        expect(marked).toMatchObject({ paid: { usd: 2000, inr: 2000 } });
        expect(await earnings(nia.id)).toMatchObject({
            usd: { ready: 2000, paid: 2000 },
            inr: { ready: 0, paid: 2000 },
        });
        // Who, how much and when, and which orders it was for.
        const [change] = (await growth.listAffiliateChanges({ offset: 0, limit: 1 })).changes;
        expect(change).toMatchObject({
            what: 'paid',
            after: { paid: { usd: 2000, inr: 2000 } },
            actorRole: 'operator',
        });
        const [kept] = await db
            .select({ by: affiliateChanges.actorUserId })
            .from(affiliateChanges)
            .where(eq(affiliateChanges.id, change!.id));
        expect(kept!.by).toBe(account.userId);
        const rows = await db.select().from(affiliateEarnings);
        const taken = rows.filter((row) => row.payoutId !== null);
        expect(taken).toHaveLength(2);
        for (const row of taken)
            expect(row).toMatchObject({ payoutId: change!.id, paidAt: change!.at });
    });

    test.each([
        ['less', { usd: 1999 }],
        ['more', { usd: 2001 }],
        ['another currency', { eur: 2000 }],
        ['one currency too few', {}],
        ['one too many', { usd: 2000, eur: 5 }],
    ])('refuses %s than what is ready, and marks nothing', async (_, ready) => {
        const nia = await affiliate();
        await sold(nia.id, 31 * DAY);
        await expect(
            growth.markEarningsPaid(
                nia.id,
                { asOf: new Date(), ready: ready as Record<string, number> },
                operator,
            ),
        ).rejects.toEqual(changed);
        expect(await earnings(nia.id)).toMatchObject({ usd: { ready: 2000, paid: 0 } });
        expect((await growth.listAffiliateChanges({ offset: 0, limit: 5 })).total).toBe(1);
    });

    test('a currency that is ready and was not shown is not marked along', async () => {
        const nia = await affiliate();
        await sold(nia.id, 31 * DAY);
        await sold(nia.id, 31 * DAY, 'eur');
        await expect(
            growth.markEarningsPaid(nia.id, { asOf: new Date(), ready: { usd: 2000 } }, operator),
        ).rejects.toEqual(changed);
        expect(await earnings(nia.id)).toMatchObject({ usd: { paid: 0 }, eur: { paid: 0 } });
    });

    test('an order refunded since the page was read is not paid out', async () => {
        const nia = await affiliate();
        await sold(nia.id, 31 * DAY);
        const { orderId } = await sold(nia.id, 32 * DAY);
        const asOf = new Date();
        expect(await growth.withdrawEarning(orderId)).toBe('withdrawn');
        await expect(
            growth.markEarningsPaid(nia.id, { asOf, ready: { usd: 4000 } }, operator),
        ).rejects.toEqual(changed);
        expect(await earnings(nia.id)).toMatchObject({ usd: { ready: 2000, paid: 0 } });
    });

    test('two operators at once, and one pressing twice: one payout, and the others are told', async () => {
        const nia = await affiliate();
        for (let index = 0; index < 5; index++) await sold(nia.id, (31 + index) * DAY);
        const shown = { asOf: new Date(), ready: { usd: 10_000 } };
        const observer = lockObserver();
        let pressed: PromiseSettledResult<unknown>[] = [];
        try {
            // Both are in the middle of it before either can go on.
            await observer.query('begin');
            await observer.query('select 1 from affiliate_earnings for update');
            const both = Promise.allSettled(
                Array.from({ length: 2 }, () => growth.markEarningsPaid(nia.id, shown, operator)),
            );
            const until = Date.now() + 10_000;
            for (let waiting = 0; waiting < 2;) {
                if (Date.now() > until) throw new Error('The two never met.');
                await new Promise((resolve) => setTimeout(resolve, 20));
                await observer.query('select pg_stat_clear_snapshot()');
                const [row] = await observer.query(
                    `select count(*)::int as n from pg_stat_activity
                     where datname = current_database() and wait_event_type = 'Lock'`,
                );
                waiting = (row as { n: number }).n;
            }
            await observer.query('commit');
            pressed = await both;
        } finally {
            await observer.end();
        }
        expect(pressed.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
        for (const one of pressed)
            if (one.status === 'rejected') expect(one.reason).toEqual(changed);
        await expect(growth.markEarningsPaid(nia.id, shown, operator)).rejects.toEqual(changed);
        const payouts = await db
            .select()
            .from(affiliateChanges)
            .where(eq(affiliateChanges.what, 'paid'));
        expect(payouts).toHaveLength(1);
        expect(await earnings(nia.id)).toMatchObject({ usd: { ready: 0, paid: 10_000 } });
    });

    test('takes the name of a deleted account with it, once nothing waits any more', async () => {
        const nia = await affiliate();
        await db
            .update(affiliates)
            .set({ accountDeletedAt: new Date(), notes: 'IBAN on file' })
            .where(eq(affiliates.id, nia.id));
        await sold(nia.id, 31 * DAY);
        const { orderId } = await sold(nia.id, 3 * DAY);
        const pay = () =>
            growth.markEarningsPaid(nia.id, { asOf: new Date(), ready: { usd: 2000 } }, operator);
        await pay();
        expect(await growth.getAffiliate(nia.id)).toMatchObject({
            name: 'nia',
            notes: 'IBAN on file',
        });
        await db
            .update(affiliateEarnings)
            .set({ orderPaidAt: new Date(Date.now() - 31 * DAY) })
            .where(eq(affiliateEarnings.orderId, orderId));
        await pay();
        expect(await growth.getAffiliate(nia.id)).toMatchObject({
            name: growth.GONE_AFFILIATE,
            notes: null,
        });
        const named = await db
            .select({ name: affiliateChanges.affiliateName })
            .from(affiliateChanges)
            .where(eq(affiliateChanges.affiliateId, nia.id));
        expect(new Set(named.map(({ name }) => name))).toEqual(new Set([growth.GONE_AFFILIATE]));
    });
});

test('the orders of one: everybody’s part of each, where theirs stands, and pages that don’t overlap', async () => {
    const nia = await affiliate('nia');
    const ben = await affiliate('ben', nia.id);
    await growth.updateAffiliate(ben.id, { commissionBps: 1200 });
    await sold(ben.id, 40 * DAY);
    await growth.markEarningsPaid(nia.id, { asOf: new Date(), ready: { usd: 800 } }, operator);
    await sold(ben.id, 31 * DAY);
    const last = await sold(nia.id, DAY);
    const first = await growth.listAffiliateOrders(nia.id, { offset: 0, limit: 2 });
    expect(first).toMatchObject({
        total: 3,
        orders: [
            { orderId: last.orderId, state: 'waiting', amount: 2000 },
            {
                state: 'ready',
                amount: 800,
                parts: [
                    { affiliateId: ben.id, name: 'ben', rateBps: 1200, amount: 1200 },
                    { affiliateId: nia.id, name: 'nia', rateBps: 2000, amount: 800 },
                ],
            },
        ],
    });
    expect(first.orders[0]!.readyAt).toEqual(new Date(last.paidAt.getTime() + 30 * DAY));
    const rest = await growth.listAffiliateOrders(nia.id, { offset: 2, limit: 2 });
    expect(rest.orders).toMatchObject([{ state: 'paid', amount: 800, paidAt: expect.any(Date) }]);
    // The same order, seen by the one who sold it: hers isn't paid out.
    const hers = await growth.listAffiliateOrders(ben.id, { offset: 0, limit: 5 });
    expect(hers.orders.map(({ state }) => state)).toEqual(['ready', 'ready']);
});

test('the record names the one above as they are called now, and one who is gone as they were', async () => {
    const [nia, eva] = [await affiliate('nia'), await affiliate('eva')];
    const ben = await affiliate('ben', nia.id);
    await growth.moveAffiliate(ben.id, eva.id, operator);
    await growth.updateAffiliate(eva.id, { name: 'Eva Lund' });
    await growth.deleteAffiliate(nia.id, undefined, operator);
    const { changes, total } = await growth.listAffiliateChanges({
        affiliateId: ben.id,
        offset: 0,
        limit: 10,
    });
    expect(total).toBe(2);
    expect(changes).toMatchObject([
        { what: 'place', beforeParentName: 'nia', afterParentName: 'Eva Lund' },
        { what: 'added', afterParentName: 'nia' },
    ]);
});

describe('what a removed one leaves', () => {
    test('is nothing only if they never earned, brought a sign-up or had somebody below', async () => {
        const plain = await affiliate('plain');
        const [seller, inviter, above] = [
            await affiliate('seller'),
            await affiliate('inviter'),
            await affiliate('above'),
        ];
        await sold(seller.id, DAY);
        const fan = await createTestAccount();
        await growth.attributeSignup({ userId: fan.userId, code: inviter.code });
        const below = await affiliate('below', above.id);
        await growth.moveAffiliate(below.id, null, operator);
        const has = [];
        for (const { id } of [plain, seller, inviter, above]) has.push(await growth.hasBooks(id));
        expect(has).toEqual([false, true, true, true]);
    });

    test('gets no new code, terms or right to bring in others, only another rate', async () => {
        const nia = await affiliate();
        await growth.endAffiliate(nia.id, operator);
        for (const patch of [
            { code: 'other' },
            { slug: 'other' },
            { active: false },
            { mayBringIn: true },
            { percentOff: 50 },
            { name: 'Other' },
        ])
            await expect(
                growth.updateAffiliate(nia.id, patch, undefined, operator),
                JSON.stringify(patch),
            ).rejects.toMatchObject({ rule: 'ended' });
        await expect(growth.moveAffiliate(nia.id, null, operator)).rejects.toMatchObject({
            rule: 'ended',
        });
        expect(
            await growth.updateAffiliate(nia.id, { commissionBps: 500 }, undefined, operator),
        ).toMatchObject({ commissionBps: 500, name: 'nia' });
    });
});

test('a refusal is asked again after pauses that double up to a day, and said once a day', async () => {
    const nia = await affiliate();
    await growth.updateAffiliate(nia.id, { active: false });
    const pauses: number[] = [];
    const said: number[] = [];
    let now = Date.now();
    for (let turn = 0; turn < 12; turn++) {
        const state = (await growth.discountState(nia.id, db))!;
        if (await growth.discountRefused(state, db, now)) said.push(turn);
        const { refused } = (await growth.discountState(nia.id, db))!;
        const next = Date.parse(refused!.nextAt);
        pauses.push((next - now) / 60_000);
        now = next;
    }
    expect(pauses).toEqual([5, 10, 20, 40, 80, 160, 320, 640, 1280, 1440, 1440, 1440]);
    // Eight pauses, up to 640 minutes, are under a day together: the tenth try is the first after one.
    expect(said).toEqual([0, 9, 10, 11]);
    // Not asked again before its time, unless somebody changes them.
    expect(await growth.unsettledDiscounts({ due: true })).toEqual([]);
    expect(await growth.unsettledDiscounts({ ids: [nia.id] })).toEqual([nia.id]);
    await db
        .update(affiliates)
        .set({
            providerDiscountRefused: {
                tries: 1,
                nextAt: new Date(Date.now() - 60_000).toISOString(),
                toldAt: '',
            },
        })
        .where(eq(affiliates.id, nia.id));
    expect(await growth.unsettledDiscounts({ due: true })).toEqual([nia.id]);
});
