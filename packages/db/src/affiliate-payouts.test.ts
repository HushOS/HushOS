import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDatabase, createTestAccount, lockObserver, resetDatabase } from '../test/helpers';
import { db } from './client';
import * as growth from './growth';
import { affiliateChanges, affiliateEarnings, affiliates } from './schema';

/*
 * When an affiliate's commission may be paid out, what "Mark as paid" marks, and who of them
 * may be deleted. Money goes out by these: never before the refund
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
/* What a page read at `asOf` sends back: these sums, and the earnings that were ready then. */
const shown = async (id: string, ready: Record<string, number>, asOf = new Date()) => ({
    asOf,
    ready,
    digest: (await growth.readyDigests([id], asOf))(id) ?? '',
});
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
            growth.markEarningsPaid(nia.id, await shown(nia.id, { usd: 4000 }, ahead), operator),
        ).rejects.toEqual(changed);
        await growth.markEarningsPaid(nia.id, await shown(nia.id, { usd: 2000 }), operator);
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
            await shown(nia.id, { usd: 2000, inr: 2000 }, asOf),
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

    test('another sum, or one currency of two, is refused, and marks nothing', async () => {
        const nia = await affiliate();
        await sold(nia.id, 31 * DAY);
        await sold(nia.id, 31 * DAY, 'eur');
        for (const ready of [{ usd: 2000 }, { usd: 2001, eur: 2000 }] as Record<string, number>[])
            await expect(
                growth.markEarningsPaid(nia.id, await shown(nia.id, ready), operator),
                JSON.stringify(ready),
            ).rejects.toEqual(changed);
        expect(await earnings(nia.id)).toMatchObject({ usd: { paid: 0 }, eur: { paid: 0 } });
    });

    test('an order refunded since the page was read is not paid out', async () => {
        const nia = await affiliate();
        await sold(nia.id, 31 * DAY);
        const { orderId } = await sold(nia.id, 32 * DAY);
        const page = await shown(nia.id, { usd: 4000 });
        expect(await growth.withdrawEarning(orderId)).toBe('withdrawn');
        await expect(growth.markEarningsPaid(nia.id, page, operator)).rejects.toEqual(changed);
        expect(await earnings(nia.id)).toMatchObject({ usd: { ready: 2000, paid: 0 } });
    });

    test('two operators at once, and one pressing twice: one payout, and the others are told', async () => {
        const nia = await affiliate();
        for (let index = 0; index < 5; index++) await sold(nia.id, (31 + index) * DAY);
        const page = await shown(nia.id, { usd: 10_000 });
        const observer = lockObserver();
        let pressed: PromiseSettledResult<unknown>[] = [];
        try {
            // Both are in the middle of it before either can go on.
            await observer.query('begin');
            await observer.query('select 1 from affiliate_earnings for update');
            const both = Promise.allSettled(
                Array.from({ length: 2 }, () => growth.markEarningsPaid(nia.id, page, operator)),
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
        await expect(growth.markEarningsPaid(nia.id, page, operator)).rejects.toEqual(changed);
        const payouts = await db
            .select()
            .from(affiliateChanges)
            .where(eq(affiliateChanges.what, 'paid'));
        expect(payouts).toHaveLength(1);
        expect(await earnings(nia.id)).toMatchObject({ usd: { ready: 0, paid: 10_000 } });
    });

    test('the same request again is refused though an order of the same amount and time has come in late', async () => {
        const nia = await affiliate();
        const { paidAt } = await sold(nia.id, 31 * DAY);
        const page = await shown(nia.id, { usd: 2000 });
        await growth.markEarningsPaid(nia.id, page, operator);
        await sold(nia.id, Date.now() - paidAt.getTime());
        // Ready as of the page's moment, and as much as was paid; nobody has sent it.
        expect(await earnings(nia.id, page.asOf)).toMatchObject({ usd: { ready: 2000 } });
        await expect(growth.markEarningsPaid(nia.id, page, operator)).rejects.toEqual(changed);
        expect(await earnings(nia.id)).toMatchObject({ usd: { ready: 2000, paid: 2000 } });
    });

    test('takes the name of a deleted account with it, once nothing waits any more', async () => {
        const nia = await affiliate();
        await db
            .update(affiliates)
            .set({ accountDeletedAt: new Date(), notes: 'IBAN on file' })
            .where(eq(affiliates.id, nia.id));
        await sold(nia.id, 31 * DAY);
        const { orderId } = await sold(nia.id, 3 * DAY);
        const pay = async () =>
            growth.markEarningsPaid(nia.id, await shown(nia.id, { usd: 2000 }), operator);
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

describe('what a removed one leaves', () => {
    test('is nothing only if they never sold, brought a sign-up, had somebody below or another discount', async () => {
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
        // Their only order was refunded whole, and nothing of it is left but its id.
        const refunded = await affiliate('refunded');
        const { orderId } = await sold(refunded.id, DAY);
        expect(await growth.withdrawEarning(orderId)).toBe('withdrawn');
        expect(await growth.withdrawEarning(orderId)).toBe('none');
        // They had another discount before; who used that one, nobody can say.
        const another = await affiliate('another');
        await growth.updateAffiliate(another.id, { providerDiscountId: 'disc_newer' });
        const has = [];
        for (const { id } of [plain, seller, inviter, above, refunded, another])
            has.push(await growth.hasBooks(id));
        expect(has).toEqual([false, true, true, true, true, true]);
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
