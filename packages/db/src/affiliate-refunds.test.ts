import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import { closeDatabase, resetDatabase } from '../test/helpers';
import {
    due,
    dueNow,
    disputed,
    earned,
    orderGone,
    orderPartlyGone,
    paidOut,
    refundsOfOrder,
} from './affiliate-due';
import {
    noteDisputes,
    noteRefundDisputed,
    noteRefundedWhole,
    noteRefunds,
    ordersRefundedInAnotherCurrency,
} from './affiliate-refunds';
import { readingStamp } from './billing';
import { db } from './client';
import * as growth from './growth';
import { affiliateEarnings, affiliateOrderRefunds } from './schema';

/*
 * What a commission comes to once some of its order went back. Affiliates are paid by these sums:
 * the same whatever came first, each one's own part, never below nothing or above what they earned.
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

const operator: growth.ChangedBy = { role: 'operator', userId: null };
let made = 0;
async function affiliate(commissionBps: number, parentId: string | null = null) {
    made += 1;
    return growth.createAffiliate(
        {
            name: `nia${made}`,
            slug: `nia-${made}`,
            code: `NIA${made}`,
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            commissionBps,
            userId: null,
            notes: null,
            providerDiscountId: `disc_${made}`,
            parentId,
            mayBringIn: parentId === null || commissionBps === 2000,
        },
        operator,
    );
}
/* Three below each other, at 30, 20 and 12 percent: the last one sells. */
async function three() {
    const top = await affiliate(3000);
    const middle = await affiliate(2000, top.id);
    return affiliate(1200, middle.id);
}
const deliver = (affiliateId: string, orderId: string, netAmount = 10_000, currency = 'usd') =>
    growth.recordEarning({ affiliateId, orderId, userId: null, currency, netAmount });
const refund = async (orderId: string, amount: number, currency = 'usd') =>
    noteRefunds(new Map([[orderId, { [currency]: amount }]]), await readingStamp());
const dispute = async (orderId: string, how: 'open' | 'lost' | null) =>
    noteDisputes(new Map([[orderId, how]]), await readingStamp());
/* The parts of an order, the seller's first; `past`: whether its 30 days are over. */
const parts = (orderId: string, past = true) =>
    db
        .select({
            earned,
            paidOut,
            due,
            disputed,
            gone: orderGone,
            partly: orderPartlyGone,
            now: dueNow(sql`${past}::boolean`),
        })
        .from(affiliateEarnings)
        .leftJoin(affiliateOrderRefunds, refundsOfOrder)
        .where(eq(affiliateEarnings.orderId, orderId))
        .orderBy(asc(affiliateEarnings.depth));
const seller = async (orderId: string, past = true) => (await parts(orderId, past))[0]!;
/* Paid out, or settled by a later payout, as it stands now. */
const payOut = (orderId: string) =>
    db.execute(sql`
        update affiliate_earnings set paid_at = coalesce(paid_at, now()), paid_amount = now_earned.amount
        from (select ${affiliateEarnings.id} as id, ${earned} as amount from ${affiliateEarnings}
            left join ${affiliateOrderRefunds} on ${refundsOfOrder}) now_earned
        where affiliate_earnings.id = now_earned.id and order_id = ${orderId}`);

function* orders<T>(of: T[]): Generator<T[]> {
    if (of.length < 2) yield of;
    else
        for (const [at, one] of of.entries())
            for (const rest of orders(of.filter((_, i) => i !== at))) yield [one, ...rest];
}

describe('what is left of a commission', () => {
    test('is the same whichever came first: the order, a refund, another one, or an old reading', async () => {
        const nia = await three();
        const [first, second] = [await readingStamp(), await readingStamp()];
        const read = (orderId: string, amount: number, at: typeof first) => () =>
            noteRefunds(new Map([[orderId, { usd: amount }]]), at);
        for (const steps of orders([0, 1, 2, 3])) {
            const order = `order_${randomUUID()}`;
            const all = [
                () => deliver(nia.id, order),
                read(order, 1000, first),
                // Another refund since, read again by a second delivery of the same event.
                read(order, 2500, second),
                read(order, 2500, second),
            ];
            for (const step of steps) await all[step]!();
            // Of 1200, 800 and 1000, three quarters each.
            expect(await parts(order)).toMatchObject([
                { earned: 900, due: 900, partly: true, gone: false },
                { earned: 600, due: 600 },
                { earned: 750, due: 750 },
            ]);
        }
    });

    test('is a share of each one’s own part, and together no more than the top one’s of the rest', async () => {
        const nia = await three();
        for (const net of [1, 8, 57])
            for (const back of new Set([0, 1, net >> 1, net - 1, net, net + 5])) {
                const order = `order_${net}_${back}`;
                const whole = await deliver(nia.id, order, net);
                await refund(order, back);
                const left = await parts(order);
                for (const [depth, part] of left.entries()) {
                    expect(part.earned).toBeGreaterThanOrEqual(0);
                    expect(part.earned).toBeLessThanOrEqual(whole[depth]!.commissionAmount);
                }
                const sum = left.reduce((total, part) => total + part.earned, 0);
                expect(sum).toBeLessThanOrEqual(
                    growth.commissionFor(Math.max(0, net - back), 3000),
                );
                if (back === 0)
                    expect(left.map((part) => part.earned)).toEqual(
                        whole.map((part) => part.commissionAmount),
                    );
            }
    });

    test('is nothing once all of it went back, a dispute was lost or HushOS refunds it whole', async () => {
        const nia = await affiliate(2000);
        for (const goes of [
            (order: string) => refund(order, 10_000),
            (order: string) => dispute(order, 'lost'),
            (order: string) => noteRefundedWhole(order),
        ]) {
            const order = `order_${randomUUID()}`;
            await deliver(nia.id, order);
            await goes(order);
            expect(await seller(order)).toMatchObject({ earned: 0, due: 0, gone: true });
        }
        // The provider doesn't list HushOS's own refund yet.
        await deliver(nia.id, 'own');
        await noteRefundedWhole('own');
        await refund('own', 0);
        expect(await seller('own')).toMatchObject({ earned: 0, gone: true });
    });

    test('takes no notice of a refund in another currency, which is found whatever came first', async () => {
        const nia = await affiliate(2000);
        await refund('before', 5000, 'eur');
        // Nobody's commission.
        await refund('unknown', 5000, 'eur');
        for (const order of ['before', 'after', 'own']) await deliver(nia.id, order);
        await refund('after', 5000, 'eur');
        await refund('own', 5000);
        for (const order of ['before', 'after'])
            expect(await seller(order)).toMatchObject({ earned: 2000, partly: false });
        expect(await seller('own')).toMatchObject({ earned: 1000, partly: true });
        expect(await ordersRefundedInAnotherCurrency()).toEqual(['after', 'before']);
    });
});

describe('what is due after a payout', () => {
    test('goes below nothing with a refund, and above it when one that was taken off fails', async () => {
        const nia = await affiliate(2000);
        await deliver(nia.id, 'order');
        // Paid out before amounts were kept: all of it.
        await db.update(affiliateEarnings).set({ paidAt: new Date() });
        expect(await seller('order')).toMatchObject({ paidOut: 2000, due: 0 });
        await refund('order', 5000);
        // At once, whatever the order's 30 days say.
        expect(await seller('order', false)).toMatchObject({ due: -1000, now: true });
        // A refund that fails before it came off leaves nothing.
        await refund('order', 0);
        expect(await seller('order')).toMatchObject({ due: 0 });
        await refund('order', 5000);
        await payOut('order');
        expect(await seller('order')).toMatchObject({ paidOut: 1000, due: 0 });
        await refund('order', 0);
        expect(await seller('order')).toMatchObject({ paidOut: 1000, due: 1000, now: true });
    });

    test('waits while the payment is disputed, but not what comes off', async () => {
        const nia = await affiliate(2000);
        await deliver(nia.id, 'unpaid');
        await deliver(nia.id, 'paid');
        await payOut('paid');
        for (const order of ['unpaid', 'paid']) await dispute(order, 'open');
        expect(await seller('unpaid')).toMatchObject({ due: 2000, disputed: true, now: false });
        expect(await seller('paid')).toMatchObject({ due: 0, disputed: false });
        await refund('paid', 2500);
        expect(await seller('paid')).toMatchObject({ due: -500, disputed: false, now: true });
        await dispute('unpaid', null);
        expect(await seller('unpaid')).toMatchObject({ due: 2000, disputed: false, now: true });
        expect(await seller('unpaid', false)).toMatchObject({ now: false });
        await dispute('paid', 'lost');
        expect(await seller('paid')).toMatchObject({ due: -2000, now: true });
    });

    test('a refund HushOS can’t make for a dispute holds it at once, unless a newer reading knows better', async () => {
        const nia = await affiliate(2000);
        const orders = ['unknown', 'lost', 'won-since'];
        for (const order of orders) {
            await deliver(nia.id, order);
            await noteRefundedWhole(order);
        }
        await dispute('lost', 'lost');
        const read = await readingStamp();
        await dispute('won-since', null);
        for (const order of orders) await noteRefundDisputed(order, read);
        expect(await seller('unknown')).toMatchObject({ due: 2000, disputed: true, now: false });
        expect(await seller('lost')).toMatchObject({ earned: 0, gone: true });
        expect(await seller('won-since')).toMatchObject({ due: 2000, disputed: false, now: true });
        await dispute('unknown', null);
        expect(await seller('unknown')).toMatchObject({ due: 2000, now: true });
    });

    test('a dispute read earlier and written later changes nothing, nor does a refund’s reading', async () => {
        const nia = await affiliate(2000);
        await deliver(nia.id, 'order');
        const earlier = await readingStamp();
        await dispute('order', 'lost');
        await noteDisputes(new Map([['order', 'open']]), earlier);
        await refund('order', 0);
        expect(await seller('order')).toMatchObject({ earned: 0, gone: true });
    });
});
