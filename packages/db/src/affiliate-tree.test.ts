import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import { registered, signedIn } from '../test/accounts';
import {
    behindRow,
    closeDatabase,
    createTestAccount,
    lockObserver,
    resetDatabase,
} from '../test/helpers';
import { deleteAccount } from './auth';
import { noteRefunds, refundedByHand } from './affiliate-refunds';
import { readingStamp } from './billing';
import { db } from './client';
import * as growth from './growth';
import {
    affiliateChanges,
    affiliateEarnings,
    affiliateWithdrawnOrders,
    accountIntents,
    affiliates,
    referrals,
} from './schema';

/*
 * Affiliates who have others below them. A sale pays everyone above the seller out of the top one's
 * commission: never more than it, once, and by the rates and places of when the order was paid.
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

const operator: growth.ChangedBy = { role: 'operator', userId: null };
let made = 0;
async function affiliate(
    name: string,
    commissionBps: number,
    parentId: string | null = null,
    more: Partial<Parameters<typeof growth.createAffiliate>[0]> = {},
) {
    made += 1;
    return growth.createAffiliate(
        {
            name,
            slug: `${name}-${made}`,
            code: `${name}${made}`,
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            commissionBps,
            userId: null,
            notes: null,
            providerDiscountId: `disc_${name}`,
            parentId,
            ...more,
        },
        operator,
    );
}
/* 30 % for Nia, 20 % given to Ben, 12 % of that to Cleo. */
async function three() {
    const nia = await affiliate('nia', 3000);
    const ben = await affiliate('ben', 2000, nia.id);
    const cleo = await affiliate('cleo', 1200, ben.id);
    return { nia, ben, cleo };
}
const order = (
    affiliateId: string,
    orderId: string,
    more: { netAmount?: number; userId?: string; paidAt?: Date } = {},
    byHand?: Parameters<typeof growth.recordEarning>[1],
) =>
    growth.recordEarning(
        {
            affiliateId,
            orderId,
            userId: null,
            currency: 'usd',
            netAmount: 10_000,
            ...more,
        },
        byHand,
    );
/* Who got what of an order: affiliate id to amount. */
async function shares(orderId: string) {
    const rows = await db
        .select()
        .from(affiliateEarnings)
        .where(eq(affiliateEarnings.orderId, orderId));
    return Object.fromEntries(rows.map((row) => [row.affiliateId, row.commissionAmount]));
}
const placeOf = async (id: string) => {
    const row = await growth.getAffiliate(id);
    return row && { level: row.level, parentId: row.parentId, treeId: row.treeId };
};
const rule = (name: string) => expect.objectContaining({ name: 'AffiliateRuleError', rule: name });
/* Past the changes so far, before any later one: what an order was paid between. */
async function between() {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const { rows } = await db.$client.query<{ at: string }>('select clock_timestamp() as at');
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Date(rows[0]!.at);
}

describe('what an order pays', () => {
    test('the seller and everyone above share the top commission', async () => {
        const { nia, ben, cleo } = await three();
        const parts = await order(cleo.id, 'o1');
        expect(
            parts.map((part) => [
                part.affiliateId,
                part.depth,
                part.rateBps,
                part.commissionAmount,
            ]),
        ).toEqual([
            [cleo.id, 0, 1200, 1200],
            [ben.id, 1, 2000, 800],
            [nia.id, 2, 3000, 1000],
        ]);
        await order(ben.id, 'o2');
        expect(await shares('o2')).toEqual({ [ben.id]: 2000, [nia.id]: 1000 });
        await order(nia.id, 'o3');
        expect(await shares('o3')).toEqual({ [nia.id]: 3000 });
        // Each one's orders are those of their own customers; what others below sold is money only.
        expect(await growth.affiliateStats(nia.id)).toMatchObject({
            orders: 1,
            earnings: { usd: { waiting: 5000, ready: 0, paid: 0 } },
        });
        expect(await growth.affiliateStats(cleo.id)).toMatchObject({ orders: 1 });
    });

    test('the parts are the top commission exactly, whatever the amount and the rates', () => {
        const link = (commissionBps: number) => ({
            id: randomUUID(),
            userId: null,
            commissionBps,
            earns: true,
        });
        const random = (max: number) => Math.floor(Math.random() * (max + 1));
        for (let round = 0; round < 20_000; round++) {
            const net = round < 200 ? round : random(3_000_000);
            // Rates in any order: one that is above the next one's up must not add to the sum either.
            const chain = [random(10_000), random(10_000), random(10_000)]
                .slice(random(2))
                .map(link);
            const parts = growth.splitCommission(net, chain);
            const total = parts.reduce((sum, part) => sum + part.amount, 0);
            const top = growth.commissionFor(net, chain.at(-1)!.commissionBps);
            if (total !== top || parts.some((part) => part.amount < 0))
                throw new Error(JSON.stringify({ net, chain, parts, top }));
        }
    });

    test('a delivery made again pays nobody more, whatever changed since', async () => {
        const { nia, ben, cleo } = await three();
        await order(cleo.id, 'o1');
        const first = await shares('o1');
        await growth.updateAffiliate(cleo.id, { commissionBps: 100 });
        await growth.endAffiliate(ben.id, operator);
        expect(await order(cleo.id, 'o1')).toEqual([]);
        // Nor when the seller's own part went with them and only those above still have theirs.
        await growth.deleteAffiliate(cleo.id);
        expect(await order(nia.id, 'o1')).toEqual([]);
        delete first[cleo.id];
        expect(await shares('o1')).toEqual(first);
        // And the database itself has one seller an order.
        await expect(
            db.insert(affiliateEarnings).values(
                [0, 0].map((depth) => ({
                    affiliateId: nia.id,
                    orderId: 'o9',
                    depth,
                    currency: 'usd',
                    netAmount: 1,
                    commissionAmount: 1,
                })),
            ),
        ).rejects.toThrow();
    });

    test('twelve deliveries of one order at once pay it once', async () => {
        const { nia, ben, cleo } = await three();
        await Promise.all(Array.from({ length: 12 }, () => order(cleo.id, 'o1')));
        expect(await db.select().from(affiliateEarnings)).toHaveLength(3);
        expect(await shares('o1')).toEqual({ [cleo.id]: 1200, [ben.id]: 800, [nia.id]: 1000 });
    });

    test('an order paid before a change and reported after it is split as it stood', async () => {
        const { nia, ben, cleo } = await three();
        const other = await affiliate('other', 5000);
        const paidAt = await between();
        await growth.updateAffiliate(nia.id, { commissionBps: 1500 });
        await growth.updateAffiliate(nia.id, { commissionBps: 4000 });
        await growth.moveAffiliate(cleo.id, other.id, operator);
        await growth.endAffiliate(ben.id, operator, { stopEarning: true });
        const parts = await order(cleo.id, 'before', { paidAt });
        expect(parts.map((part) => part.orderPaidAt)).toEqual([paidAt, paidAt, paidAt]);
        expect(await shares('before')).toEqual({ [cleo.id]: 1200, [ben.id]: 800, [nia.id]: 1000 });
        const [now] = await order(cleo.id, 'after');
        expect(now!.orderPaidAt.getTime()).toBeGreaterThan(paidAt.getTime());
        expect(await shares('after')).toEqual({ [cleo.id]: 1200, [other.id]: 3800 });
    });

    test('one above who was removed since is passed through to whoever stood above them, never to where the seller is today', async () => {
        const { nia, ben, cleo } = await three();
        const other = await affiliate('other', 5000);
        const paidAt = await between();
        await growth.updateAffiliate(ben.id, { commissionBps: 1800 });
        await growth.moveAffiliate(cleo.id, other.id, operator);
        const lowered = await between();
        await growth.deleteAffiliate(ben.id);
        // Ben's part, at the rate he had then, is nobody's: he has no books any more.
        await order(cleo.id, 'ben gone', { paidAt });
        expect(await shares('ben gone')).toEqual({ [cleo.id]: 1200, [nia.id]: 1000 });
        await growth.deleteAffiliate(nia.id);
        await order(cleo.id, 'both gone', { paidAt });
        expect(await shares('both gone')).toEqual({ [cleo.id]: 1200 });
        // Paid once she was under the other one: his, whole.
        await order(cleo.id, 'moved', { paidAt: lowered });
        expect(await shares('moved')).toEqual({ [cleo.id]: 1200, [other.id]: 3800 });
    });

    test('an order paid once somebody was removed, and those below them had come under the next one up, pays that one', async () => {
        const { nia, ben, cleo } = await three();
        await growth.deleteAffiliate(ben.id);
        const paidAt = await between();
        await growth.moveAffiliate(cleo.id, null, operator);
        await order(cleo.id, 'after', { paidAt });
        expect(await shares('after')).toEqual({ [cleo.id]: 1200, [nia.id]: 1800 });
    });

    test('a change is of one moment for everybody it touches: no order is split by half of one', async () => {
        const { nia, ben, cleo } = await three();
        await growth.updateAffiliate(ben.id, { mayBringIn: true });
        const moments = async (change: () => Promise<unknown>) => {
            const last = Math.max(
                ...(await db.select({ id: affiliateChanges.id }).from(affiliateChanges)).map(
                    (row) => row.id,
                ),
            );
            await change();
            const { rows } = await db.$client.query<{ at: string; n: number }>(
                'select at::text, count(*)::int as n from affiliate_changes where id > $1 group by at',
                [last],
            );
            return rows;
        };
        // The rate of all three; then the end, its place's right, and both who come up.
        const lowered = await moments(() =>
            growth.updateAffiliate(nia.id, { commissionBps: 1000 }),
        );
        expect(lowered).toEqual([{ at: expect.any(String), n: 3 }]);
        await affiliate('dan', 500, ben.id);
        const ended = await moments(() =>
            growth.endAffiliate(ben.id, operator, { stopEarning: true }),
        );
        expect(ended).toEqual([{ at: expect.any(String), n: 5 }]);
        const { rows } = await db.$client.query(
            'select ended_at::text, earning_ended_at::text from affiliates where id = $1',
            [ben.id],
        );
        expect(rows).toEqual([{ ended_at: ended[0]!.at, earning_ended_at: ended[0]!.at }]);
        expect(await placeOf(cleo.id)).toMatchObject({ parentId: nia.id });
    });

    test('nobody in the chain earns on an order one of them paid', async () => {
        const [top, seller, stranger] = await Promise.all([
            createTestAccount(),
            createTestAccount(),
            createTestAccount(),
        ]);
        const nia = await affiliate('nia', 3000, null, { userId: top.userId });
        const ben = await affiliate('ben', 2000, nia.id, { userId: seller.userId });
        expect(await order(ben.id, 'own', { userId: seller.userId })).toEqual([]);
        expect(await order(ben.id, 'above', { userId: top.userId })).toEqual([]);
        expect(await order(ben.id, 'stranger', { userId: stranger.userId })).toHaveLength(2);
        // One with nobody above is paid as ever.
        expect(await order(nia.id, 'enrolled', { userId: top.userId })).toHaveLength(1);
        // Nor when it is delivered again after the account behind them was unlinked.
        await growth.updateAffiliate(ben.id, { userId: null });
        await growth.updateAffiliate(nia.id, { userId: null });
        expect(await order(ben.id, 'own', { userId: seller.userId })).toEqual([]);
        expect(await order(ben.id, 'above', { userId: top.userId })).toEqual([]);
        expect(
            await db
                .select({
                    orderId: affiliateWithdrawnOrders.orderId,
                    reason: affiliateWithdrawnOrders.reason,
                })
                .from(affiliateWithdrawnOrders)
                .orderBy(asc(affiliateWithdrawnOrders.orderId)),
        ).toEqual([
            { orderId: 'above', reason: 'own' },
            { orderId: 'own', reason: 'own' },
        ]);
    });
});

describe('a whole refund', () => {
    test('takes every part: one paid out comes off that one’s next payout, and a late delivery brings nothing back', async () => {
        const { nia, ben, cleo } = await three();
        await order(cleo.id, 'o1');
        await db.$client.query(
            `update affiliate_earnings set paid_at = now() where affiliate_id = $1`,
            [ben.id],
        );
        for (let pass = 0; pass < 2; pass++) await growth.withdrawEarning('o1');
        expect(await order(cleo.id, 'o1')).toEqual([]);
        expect((await growth.affiliateStats(ben.id)).earnings).toMatchObject({
            usd: { waiting: 0, ready: -800, paid: 800 },
        });
        for (const { id } of [nia, cleo])
            expect(await growth.affiliateStats(id)).toMatchObject({ orders: 0, earnings: {} });
    });
});

describe('rates', () => {
    test('nobody gets more than the one above has, and it says whose rate is the limit', async () => {
        const { nia, ben } = await three();
        const limit = { rule: 'above-rate', above: { name: 'nia', commissionBps: 3000 } };
        await expect(growth.updateAffiliate(ben.id, { commissionBps: 3001 })).rejects.toMatchObject(
            limit,
        );
        await expect(affiliate('dan', 3001, nia.id)).rejects.toMatchObject(limit);
        expect((await growth.updateAffiliate(ben.id, { commissionBps: 3000 }))?.commissionBps).toBe(
            3000,
        );
    });

    test('one lowered below what was given away brings everybody below down to it, and no one else', async () => {
        const { nia, ben, cleo } = await three();
        const low = await affiliate('low', 900, nia.id);
        await growth.updateAffiliate(nia.id, { commissionBps: 1000 }, undefined, operator);
        const bps = async (id: string) => (await growth.getAffiliate(id))!.commissionBps;
        expect(await Promise.all([nia, ben, cleo, low].map(({ id }) => bps(id)))).toEqual([
            1000, 1000, 1000, 900,
        ]);
        const changes = await db
            .select()
            .from(affiliateChanges)
            .where(eq(affiliateChanges.what, 'rate'))
            .orderBy(asc(affiliateChanges.id));
        expect(
            changes.map((row) => [row.affiliateName, row.before, row.after, row.actorRole]),
        ).toEqual([
            ['ben', { bps: 2000 }, { bps: 1000 }, 'operator'],
            ['cleo', { bps: 1200 }, { bps: 1000 }, 'operator'],
            ['nia', { bps: 3000 }, { bps: 1000 }, 'operator'],
        ]);
    });

    test('a lower rate above and a higher one below, saved at once, leave nobody over the one above', async () => {
        const nia = await affiliate('nia', 3000);
        const ben = await affiliate('ben', 1000, nia.id);
        for (let round = 0; round < 8; round++) {
            await Promise.allSettled([
                growth.updateAffiliate(nia.id, { commissionBps: 1500 }),
                growth.updateAffiliate(ben.id, { commissionBps: 2500 }),
            ]);
            expect((await growth.getAffiliate(ben.id))!.commissionBps).toBeLessThanOrEqual(1500);
            await growth.updateAffiliate(ben.id, { commissionBps: 1000 });
            await growth.updateAffiliate(nia.id, { commissionBps: 3000 });
        }
    });
});

test('an order paid while a new code waits to be saved is split the same, delivered then or after', async () => {
    const nia = await affiliate('nia', 3000);
    let paidAt = new Date();
    // Another order being recorded for them holds the row as this does.
    await behindRow(
        { text: 'select 1 from affiliates where id = $1 for key share', values: [nia.id] },
        () => growth.updateAffiliate(nia.id, { commissionBps: 1000, code: 'nia10' }, db, operator),
        async () => {
            paidAt = await between();
            await order(nia.id, 'during', { paidAt });
        },
    );
    await order(nia.id, 'told later', { paidAt });
    await order(nia.id, 'after');
    expect(await shares('during')).toEqual({ [nia.id]: 3000 });
    expect(await shares('told later')).toEqual({ [nia.id]: 3000 });
    expect(await shares('after')).toEqual({ [nia.id]: 1000 });
}, 30_000);

test('what follows the wait for a slug or code waits as long as it has to, as before it', async () => {
    const { rows } = await growth.withHandlesHeld((tx) =>
        tx.execute<{ wait: string }>(sql`select current_setting('lock_timeout') as wait`),
    );
    expect(rows).toEqual([{ wait: '0' }]);
});

describe('an order whose seller was removed', () => {
    const owedFor = async (sellerId: string, orderId: string, paidAt: Date) => {
        const said: growth.OwedByHand[] = [];
        expect(await order(sellerId, orderId, { paidAt }, (owed) => said.push(owed))).toEqual([]);
        return said;
    };

    test('owes everybody what they had when it was paid, and is settled by hand once said', async () => {
        const { nia, ben, cleo } = await three();
        const before = await between();
        await growth.updateAffiliate(cleo.id, { commissionBps: 500 }, db, operator);
        await growth.endAffiliate(cleo.id, operator, { stopEarning: true });
        const stopped = await between();
        await growth.deleteAffiliate(cleo.id, db, operator);
        const removed = await between();
        expect(await owedFor(cleo.id, 'o1', before)).toEqual([
            [
                { affiliate: cleo.id, amount: 1200 },
                { affiliate: ben.id, amount: 800 },
                { affiliate: nia.id, amount: 1000 },
            ],
        ]);
        // Once an operator had stopped their earning, nothing is theirs.
        expect(await owedFor(cleo.id, 'o2', stopped)).toEqual([
            [
                { affiliate: ben.id, amount: 1500 },
                { affiliate: nia.id, amount: 1000 },
            ],
        ]);
        expect(await owedFor(cleo.id, 'o3', removed)).toEqual([[]]);
        // Told already: not said again, and nobody else is paid for it.
        expect(await owedFor(cleo.id, 'o1', before)).toEqual([]);
        expect(await order(ben.id, 'o1')).toEqual([]);
        expect(await shares('o1')).toEqual({});
        expect(
            await db
                .select({ reason: affiliateWithdrawnOrders.reason })
                .from(affiliateWithdrawnOrders),
        ).toEqual([{ reason: 'by-hand' }, { reason: 'by-hand' }, { reason: 'by-hand' }]);
    });

    test('is held until it is settled: a delivery that would pay somebody else waits, and pays nobody', async () => {
        const { ben, cleo } = await three();
        const other = await affiliate('other', 1000);
        const paidAt = await between();
        const said: growth.OwedByHand[] = [];
        let second: ReturnType<typeof order> = Promise.resolve([]);
        // The first waits for the removal, finds the affiliate gone and tries again.
        const first = await behindRow(
            { text: 'select 1 from affiliates where id = $1 for update', values: [cleo.id] },
            () => order(cleo.id, 'o1', { paidAt }, (owed) => said.push(owed)),
            async (removal) => {
                second = order(other.id, 'o1', { paidAt }, (owed) => said.push(owed));
                const until = Date.now() + 10_000;
                while (!(await removal.waitingOn('pg_advisory_xact_lock'))) {
                    if (Date.now() > until) throw new Error('The second delivery never waited.');
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
                // What deleteAffiliate does with the row it holds, in this session.
                await removal.query('delete from affiliates where id = $1', [cleo.id]);
                await removal.query(
                    `insert into affiliate_changes (affiliate_id, affiliate_name, what, before, actor_role)
                     values ($1, 'cleo', 'removed', $2, 'operator')`,
                    [cleo.id, JSON.stringify({ bps: 1200, code: cleo.code, parentId: ben.id })],
                );
            },
        );
        expect([first, await second]).toEqual([[], []]);
        expect(said).toHaveLength(1);
        expect(said[0]![0]).toEqual({ affiliate: cleo.id, amount: 1200 });
        expect(await shares('o1')).toEqual({});
    }, 30_000);

    test('delivered without a time, it owes what they had when it came, however long it waited', async () => {
        const { nia, ben, cleo } = await three();
        const said: growth.OwedByHand[] = [];
        const observer = lockObserver();
        try {
            await observer.query('begin');
            // Another delivery of the same order (lockOrder).
            await observer.query(`select pg_advisory_xact_lock(${0x6561726e}, hashtext('o1'))`);
            const recorded = order(cleo.id, 'o1', {}, (owed) => said.push(owed));
            const until = Date.now() + 10_000;
            while (!(await observer.waitingOn('pg_advisory_xact_lock'))) {
                if (Date.now() > until) throw new Error('The delivery never waited.');
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await growth.deleteAffiliate(cleo.id, db, operator);
            await observer.query('commit');
            expect(await recorded).toEqual([]);
        } finally {
            await observer.end();
        }
        expect(said).toEqual([
            [
                { affiliate: cleo.id, amount: 1200 },
                { affiliate: ben.id, amount: 800 },
                { affiliate: nia.id, amount: 1000 },
            ],
        ]);
    }, 30_000);

    test('is told of once more when it is refunded whole, and only then', async () => {
        const { ben, cleo } = await three();
        const paidAt = await between();
        await growth.deleteAffiliate(cleo.id, db, operator);
        const refund = async (orderId: string, amount: number) =>
            noteRefunds(new Map([[orderId, { usd: amount }]]), await readingStamp());
        // Refunded before it was delivered: in part, the rest is owed; whole, nobody is told anything.
        await refund('half', 5000);
        expect(await owedFor(cleo.id, 'half', paidAt)).toMatchObject([
            [{ amount: 600 }, { affiliate: ben.id, amount: 400 }, { amount: 500 }],
        ]);
        await refund('gone', 10_000);
        expect(await owedFor(cleo.id, 'gone', paidAt)).toEqual([]);
        expect(await owedFor(cleo.id, 'later', paidAt)).toHaveLength(1);
        expect(await refundedByHand()).toEqual([
            { orderId: 'half', refunded: { usd: 5000 }, gone: false },
        ]);
        const said: string[] = [];
        const say = () => said.push('later');
        await Promise.all([
            growth.withdrawEarning('later', say),
            growth.byHandRefunded('later', say),
            growth.withdrawEarning('later', say),
        ]);
        expect(said).toEqual(['later']);
        expect(await owedFor(cleo.id, 'later', paidAt)).toEqual([]);
    });

    test('isn’t settled until it could be said', async () => {
        const { cleo } = await three();
        const paidAt = await between();
        await growth.deleteAffiliate(cleo.id, db, operator);
        await expect(
            order(cleo.id, 'o1', { paidAt }, () => {
                throw new Error('no log');
            }),
        ).rejects.toThrow('no log');
        await expect(order(cleo.id, 'o1', { paidAt })).rejects.toBeInstanceOf(
            growth.AffiliateGoneError,
        );
        expect(await owedFor(cleo.id, 'o1', paidAt)).toHaveLength(1);
    });
});

describe('places', () => {
    test('there is no fourth level, and nobody comes under someone below them', async () => {
        const { nia, ben, cleo } = await three();
        await expect(affiliate('dan', 100, cleo.id)).rejects.toEqual(rule('too-deep'));
        await expect(growth.moveAffiliate(ben.id, cleo.id, operator)).rejects.toEqual(
            rule('own-branch'),
        );
        await expect(growth.moveAffiliate(ben.id, ben.id, operator)).rejects.toEqual(
            rule('own-branch'),
        );
        const other = await affiliate('other', 9000);
        const under = await affiliate('under', 9000, other.id);
        await expect(growth.moveAffiliate(nia.id, under.id, operator)).rejects.toEqual(
            rule('too-deep'),
        );
        await expect(growth.updateAffiliate(cleo.id, { mayBringIn: true })).rejects.toEqual(
            rule('last-level'),
        );
        // What the database refuses by itself: a level skipped, a fourth one, a circle, two trees in one.
        const write = (id: string, set: string) =>
            db.$client.query(`update affiliates set ${set} where id = $1`, [id]);
        await expect(write(cleo.id, `parent_id = '${nia.id}'`)).rejects.toThrow(
            'affiliates_parent_fk',
        );
        await expect(write(cleo.id, 'level = 4')).rejects.toThrow('affiliates_place_valid');
        await expect(write(ben.id, `level = 3, parent_id = '${cleo.id}'`)).rejects.toThrow(
            'affiliates_parent_fk',
        );
        await expect(write(cleo.id, `top_id = '${other.id}'`)).rejects.toThrow(
            'affiliates_parent_fk',
        );
        await expect(write(nia.id, 'level = 2')).rejects.toThrow('affiliates_place_valid');
    });

    test('a move takes the branch along, and only later orders follow it', async () => {
        const { nia, ben, cleo } = await three();
        const other = await affiliate('other', 5000);
        await order(cleo.id, 'before');
        await growth.updateAffiliate(ben.id, { mayBringIn: true });
        await growth.moveAffiliate(ben.id, other.id, operator);
        expect(await placeOf(ben.id)).toEqual({ level: 2, parentId: other.id, treeId: other.id });
        expect(await placeOf(cleo.id)).toEqual({ level: 3, parentId: ben.id, treeId: other.id });
        await order(cleo.id, 'after');
        expect(await shares('before')).toEqual({ [cleo.id]: 1200, [ben.id]: 800, [nia.id]: 1000 });
        expect(await shares('after')).toEqual({ [cleo.id]: 1200, [ben.id]: 800, [other.id]: 3000 });
        await growth.moveAffiliate(ben.id, null, operator);
        expect(await placeOf(ben.id)).toEqual({ level: 1, parentId: null, treeId: ben.id });
        expect(await placeOf(cleo.id)).toEqual({ level: 2, parentId: ben.id, treeId: ben.id });
        // Down to the last level: the right to bring others in stays behind.
        await growth.updateAffiliate(cleo.id, { mayBringIn: true });
        const under = await affiliate('under', 5000, other.id);
        await growth.moveAffiliate(cleo.id, under.id, operator);
        expect((await growth.getAffiliate(cleo.id))?.mayBringIn).toBe(false);
        const poor = await affiliate('poor', 1000);
        await expect(growth.moveAffiliate(ben.id, poor.id, operator)).rejects.toMatchObject({
            rule: 'above-rate',
            above: { name: 'poor' },
        });
        await growth.endAffiliate(under.id, operator);
        await expect(growth.moveAffiliate(ben.id, under.id, operator)).rejects.toEqual(
            rule('gone'),
        );
        await expect(affiliate('late', 100, under.id)).rejects.toEqual(rule('gone'));
    });

    test('one account has one place in a tree, however it would get a second', async () => {
        const { userId } = await createTestAccount();
        const nia = await affiliate('nia', 3000, null, { userId });
        const ben = await affiliate('ben', 2000, nia.id);
        const taken = rule('already-in-tree');
        await expect(affiliate('self', 1000, nia.id, { userId })).rejects.toEqual(taken);
        await expect(growth.updateAffiliate(ben.id, { userId })).rejects.toEqual(taken);
        const apart = await affiliate('apart', 1000, null, { userId });
        await expect(growth.moveAffiliate(apart.id, nia.id, operator)).rejects.toEqual(taken);
        // An address left for later links nothing either, and the person's own page still opens.
        const address = (
            await db.$client.query<{ email: string }>(
                'select normalized_email as email from users where id = $1',
                [userId],
            )
        ).rows[0]!.email;
        await growth.updateAffiliate(ben.id, { pendingEmail: address });
        expect(await growth.linkPendingAffiliates(userId)).toBe(0);
        expect(await growth.linkAllPendingAffiliates()).toBe(0);
        // Two places left for the same address: the first becomes theirs, the other waits.
        await growth.updateAffiliate(nia.id, { userId: null, pendingEmail: address });
        expect(await growth.linkAllPendingAffiliates()).toBe(1);
    });

    test('moves, removals, rates and orders in one tree at once never deadlock, and every order is split whole', async () => {
        const nia = await affiliate('nia', 3000);
        const other = await affiliate('other', 3000);
        const ben = await affiliate('ben', 2000, nia.id);
        const cleo = await affiliate('cleo', 1200, ben.id);
        const results = await Promise.allSettled(
            Array.from({ length: 40 }, (_, index) => {
                if (index % 4 === 0) return order(cleo.id, `o${index}`);
                if (index % 4 === 1)
                    return growth.moveAffiliate(
                        ben.id,
                        index % 8 === 1 ? other.id : nia.id,
                        operator,
                    );
                if (index % 4 === 2)
                    return growth.updateAffiliate(ben.id, { commissionBps: 1500 + index });
                return growth.moveAffiliate(cleo.id, index % 8 === 3 ? nia.id : ben.id, operator);
            }),
        );
        const refused = results.flatMap((result) =>
            result.status === 'rejected' &&
            !(result.reason instanceof growth.AffiliateBusyError) &&
            !(result.reason instanceof growth.AffiliateRuleError)
                ? [String(result.reason?.cause ?? result.reason)]
                : [],
        );
        expect(refused).toEqual([]);
        for (let index = 0; index < 40; index += 4) {
            const parts = Object.values(await shares(`o${index}`));
            expect(parts.reduce((sum, part) => sum + part, 0)).toBe(3000);
        }
    });
});

test('who changed what is written down as it was and as it became, and a save that changes nothing is not', async () => {
    const { userId } = await createTestAccount();
    const above: growth.ChangedBy = { role: 'above', userId };
    const nia = await affiliate('nia', 3000, null, { userId, mayBringIn: true });
    const ben = await affiliate('ben', 2000, nia.id);
    const change = (patch: Parameters<typeof growth.updateAffiliate>[1]) =>
        growth.updateAffiliate(ben.id, patch, undefined, above);
    await change({ code: 'other', mayBringIn: true });
    await change({ active: false, commissionBps: 1000 });
    // As it is already, and what isn't in the record.
    await change({ code: 'OTHER', mayBringIn: true, active: false, commissionBps: 1000 });
    await change({ notes: 'Met in Pune' });
    await growth.moveAffiliate(ben.id, null, operator);
    const written = await db
        .select()
        .from(affiliateChanges)
        .where(eq(affiliateChanges.affiliateId, ben.id))
        .orderBy(asc(affiliateChanges.id));
    const by = (row: (typeof written)[number]) => [row.actorRole, row.actorUserId];
    expect(written.map((row) => [row.what, row.before, row.after, ...by(row)])).toEqual([
        ['added', null, { bps: 2000, code: ben.code, parentId: nia.id }, 'operator', null],
        ['code', { code: ben.code }, { code: 'OTHER' }, 'above', userId],
        ['may-bring-in', { on: false }, { on: true }, 'above', userId],
        ['rate', { bps: 2000 }, { bps: 1000 }, 'above', userId],
        ['active', { on: true }, { on: false }, 'above', userId],
        ['place', { parentId: nia.id }, { parentId: null }, 'operator', null],
    ]);
});

test('the right to bring in others, lost by a move or an end, is written down for each who lost it', async () => {
    const [nia, other] = [await affiliate('nia', 3000), await affiliate('other', 3000)];
    const under = await affiliate('under', 3000, other.id);
    const right = { mayBringIn: true };
    const [ben, dan] = [
        await affiliate('ben', 2000, nia.id, right),
        await affiliate('dan', 2000, null, right),
    ];
    const eve = await affiliate('eve', 1000, dan.id, right);
    const lost = async () =>
        (
            await db
                .select()
                .from(affiliateChanges)
                .where(eq(affiliateChanges.what, 'may-bring-in'))
                .orderBy(asc(affiliateChanges.id))
        ).map((row) => [row.affiliateId, row.before, row.after, row.actorRole]);
    const off = (id: string) => [id, { on: true }, { on: false }, 'operator'];
    // Dan comes to the second level and keeps it; Eve, below him, to the last.
    await growth.moveAffiliate(dan.id, nia.id, operator);
    expect(await lost()).toEqual([off(eve.id)]);
    await growth.moveAffiliate(ben.id, under.id, operator);
    expect(await lost()).toEqual([off(eve.id), off(ben.id)]);
    await growth.endAffiliate(dan.id, operator);
    await growth.endAffiliate(eve.id, operator);
    expect(await lost()).toEqual([off(eve.id), off(ben.id), off(dan.id)]);
});

describe('one who goes', () => {
    test('earns on for customers already brought; those below come under the one above', async () => {
        const { nia, ben, cleo } = await three();
        await order(ben.id, 'owed');
        await growth.endAffiliate(ben.id, operator);
        expect(await placeOf(cleo.id)).toEqual({ level: 2, parentId: nia.id, treeId: nia.id });
        await order(ben.id, 'later');
        expect(await shares('later')).toEqual({ [ben.id]: 2000, [nia.id]: 1000 });
        await order(cleo.id, 'cleo');
        expect(await shares('cleo')).toEqual({ [cleo.id]: 1200, [nia.id]: 1800 });
        // An operator ends that too: their part of later orders is nobody's, and what is owed stays.
        await growth.endAffiliate(ben.id, operator, { stopEarning: true });
        await order(ben.id, 'last');
        expect(await shares('last')).toEqual({ [nia.id]: 1000 });
        expect((await growth.affiliateStats(ben.id)).earnings).toMatchObject({
            usd: { waiting: 4000, ready: 0, paid: 0 },
        });
        // Said once each, however often it is asked.
        await growth.endAffiliate(ben.id, operator, { stopEarning: true });
        const changes = await db
            .select({ what: affiliateChanges.what, role: affiliateChanges.actorRole })
            .from(affiliateChanges)
            .where(eq(affiliateChanges.affiliateId, ben.id))
            .orderBy(asc(affiliateChanges.id));
        expect(changes).toEqual([
            { what: 'added', role: 'operator' },
            { what: 'ended', role: 'operator' },
            { what: 'earning-ended', role: 'operator' },
        ]);
    });

    test('their page and code stop, and stay theirs', async () => {
        const { ben } = await three();
        const fan = await createTestAccount();
        await growth.attributeSignup({ userId: fan.userId, code: ben.code });
        expect(await growth.findAffiliateForCustomer(fan.userId)).toMatchObject({ live: true });
        await growth.endAffiliate(ben.id, operator);
        expect(await growth.getAffiliateBySlug(ben.slug)).toBeNull();
        expect(await growth.resolveCode(ben.code)).toBeNull();
        expect(await growth.findAffiliateForCustomer(fan.userId)).toMatchObject({ live: false });
        expect((await growth.findAffiliateByHandle(ben.code))?.id).toBe(ben.id);
    });

    test('one enrolled and removed leaves each below at the top of a tree of their own', async () => {
        const { nia, ben, cleo } = await three();
        const dan = await affiliate('dan', 1000, nia.id);
        expect(await growth.deleteAffiliate(nia.id, undefined, operator)).toBe(true);
        expect(await placeOf(ben.id)).toEqual({ level: 1, parentId: null, treeId: ben.id });
        expect(await placeOf(cleo.id)).toEqual({ level: 2, parentId: ben.id, treeId: ben.id });
        expect(await placeOf(dan.id)).toEqual({ level: 1, parentId: null, treeId: dan.id });
        await order(cleo.id, 'o1');
        expect(await shares('o1')).toEqual({ [cleo.id]: 1200, [ben.id]: 800 });
        // The record of them outlives them.
        const [last] = await db
            .select()
            .from(affiliateChanges)
            .where(eq(affiliateChanges.what, 'removed'));
        expect(last).toMatchObject({ affiliateName: 'nia', before: { bps: 3000, code: nia.code } });
    });

    test('a pause stops everybody below at once, and only them', async () => {
        const { nia, ben, cleo } = await three();
        const other = await affiliate('other', 1000);
        const works = async (row: { slug: string; code: string }) => {
            const page = Boolean(await growth.getAffiliateBySlug(row.slug));
            expect(Boolean(await growth.resolveCode(row.code))).toBe(page);
            return page;
        };
        const all = () => Promise.all([nia, ben, cleo, other].map(works));
        await growth.updateAffiliate(nia.id, { active: false });
        expect(await all()).toEqual([false, false, false, true]);
        await growth.updateAffiliate(nia.id, { active: true });
        await growth.updateAffiliate(ben.id, { active: false });
        expect(await all()).toEqual([true, false, false, true]);
        // What customers they already brought pay still earns, as it does for one paused today.
        expect(await order(cleo.id, 'o1')).toHaveLength(3);
    });
});

describe('an account deleted', () => {
    /* An account with a session, and what deletes it. */
    async function leaving() {
        const { user } = await registered();
        const sessionTokenHash = await signedIn(user.id);
        return {
            userId: user.id,
            leave: () => deleteAccount({ userId: user.id, credentialVersion: 1, sessionTokenHash }),
        };
    }

    test('one brought in goes, their code at once and their name once nothing is owed; those below stay', async () => {
        const account = await leaving();
        const nia = await affiliate('nia', 3000);
        const ben = await affiliate('ben', 2000, nia.id, {
            userId: account.userId,
            notes: 'Ben Okri',
            origin: 'invited',
        });
        const cleo = await affiliate('cleo', 1200, ben.id);
        await order(ben.id, 'owed');
        const [fan, asked] = [await createTestAccount(), await createTestAccount()];
        await growth.attributeSignup({ userId: fan.userId, code: ben.code });
        await db.insert(accountIntents).values({
            userId: asked.userId,
            referralCode: ben.slug,
            source: 'referral',
        });
        expect(await account.leave()).toBe(true);
        const read = async () =>
            (await db.select().from(affiliates).where(eq(affiliates.id, ben.id)))[0]!;
        const names = async () => {
            const rows = await db
                .select({ name: affiliateChanges.affiliateName })
                .from(affiliateChanges)
                .where(eq(affiliateChanges.affiliateId, ben.id));
            return [...new Set(rows.map(({ name }) => name))];
        };
        // Whoever pays them out still has to know whom.
        expect(await read()).toMatchObject({
            name: 'ben',
            notes: 'Ben Okri',
            userId: null,
            endedAt: expect.any(Date),
            code: expect.stringMatching(/^GONE[A-Z0-9]{8}$/),
            slug: expect.stringMatching(/^gone-[a-z0-9]{8}$/),
        });
        expect(await names()).toEqual(['ben']);
        // Their code and address hold a name too, and are read nowhere any more.
        const everywhere = await db.$client.query<{ all: string }>(
            `select concat(
                (select json_agg(a) from affiliates a), (select json_agg(c) from affiliate_changes c),
                (select json_agg(r) from referrals r), (select json_agg(i) from account_intents i)
            ) as all`,
        );
        expect(everywhere.rows[0]!.all.toUpperCase()).not.toContain(ben.code);
        expect(everywhere.rows[0]!.all.toUpperCase()).not.toContain(ben.slug.toUpperCase());
        expect(await db.select({ code: referrals.code }).from(referrals)).toEqual([
            { code: (await read()).code },
        ]);
        expect((await growth.affiliateStats(ben.id)).earnings.usd).toMatchObject({
            waiting: 2000,
            paid: 0,
        });
        // Owed still: the job leaves it. The order refunded, nothing is, and the name goes.
        expect(await growth.forgetPaidNames()).toBe(0);
        await growth.withdrawEarning('owed');
        expect(await growth.forgetPaidNames()).toBe(1);
        expect(await read()).toMatchObject({ name: growth.GONE_AFFILIATE, notes: null });
        expect(await names()).toEqual([growth.GONE_AFFILIATE]);
        expect(await growth.forgetPaidNames()).toBe(0);
        expect(await placeOf(cleo.id)).toMatchObject({ parentId: nia.id });
        // Nobody is left to pay for what their customers pay from now on.
        await order(ben.id, 'later');
        expect(await shares('later')).toEqual({ [nia.id]: 1000 });
    });

    test('goes by how they came in, not by where they are: one who said yes goes from the top too, one enrolled stays below somebody', async () => {
        const account = await leaving();
        const nia = await affiliate('nia', 3000);
        const invited = await affiliate('ben', 2000, nia.id, {
            userId: account.userId,
            origin: 'invited',
        });
        const cleo = await affiliate('cleo', 1200, invited.id);
        const enrolled = await affiliate('dan', 1000, null, { userId: account.userId });
        await growth.deleteAffiliate(nia.id);
        expect(await placeOf(invited.id)).toMatchObject({ level: 1 });
        await growth.moveAffiliate(enrolled.id, (await affiliate('other', 3000)).id, operator);
        expect(await account.leave()).toBe(true);
        expect(await growth.getAffiliate(invited.id)).toMatchObject({
            name: growth.GONE_AFFILIATE,
            endedAt: expect.any(Date),
            earningEndedAt: expect.any(Date),
        });
        expect(await placeOf(cleo.id)).toEqual({ level: 1, parentId: null, treeId: cleo.id });
        expect(await growth.getAffiliate(enrolled.id)).toMatchObject({
            name: 'dan',
            level: 2,
            endedAt: null,
        });
    });

    test('one an operator enrolled stays, and so does everybody below', async () => {
        const account = await leaving();
        const nia = await affiliate('nia', 3000, null, { userId: account.userId });
        const ben = await affiliate('ben', 2000, nia.id);
        expect(await account.leave()).toBe(true);
        expect(await growth.getAffiliate(nia.id)).toMatchObject({
            name: 'nia',
            userId: null,
            endedAt: null,
        });
        await order(ben.id, 'o1');
        expect(await shares('o1')).toEqual({ [ben.id]: 2000, [nia.id]: 1000 });
    });
});

test('an order whose upper affiliate is removed while it is recorded goes to those still there', async () => {
    const { nia, ben, cleo } = await three();
    const observer = lockObserver();
    try {
        await observer.query('begin');
        await observer.query('select 1 from affiliates where id = $1 for update', [nia.id]);
        const recorded = order(cleo.id, 'o1');
        const until = Date.now() + 10_000;
        while (!(await observer.waitingOn('affiliate_earnings'))) {
            if (Date.now() > until) throw new Error('The order never waited on the removal.');
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // What deleteAffiliate does with the row it holds, in this session.
        await observer.query(
            `update affiliates set level = level - 1,
                parent_id = case when id = '${ben.id}' then null else parent_id end,
                top_id = case when id = '${ben.id}' then null else '${ben.id}'::uuid end
             where id in ('${ben.id}', '${cleo.id}')`,
        );
        await observer.query('delete from affiliates where id = $1', [nia.id]);
        await observer.query('commit');
        await recorded;
    } finally {
        await observer.end();
    }
    expect(await shares('o1')).toEqual({ [cleo.id]: 1200, [ben.id]: 800 });
}, 30_000);

test('an order the database goes on refusing is given up after a few tries', async () => {
    const seller = await affiliate('ada', 2000);
    // The sequence goes on counting though each try is undone.
    await db.execute(sql`create sequence refusals`);
    await db.execute(sql`create function refuse() returns trigger language plpgsql as $$
        declare tries bigint := nextval('refusals');
        begin
            -- Far past the limit, so that a loop without one ends here and fails.
            if tries > 20 then return new; end if;
            raise foreign_key_violation using
                constraint = 'affiliate_earnings_affiliate_id_affiliates_id_fkey';
        end $$`);
    await db.execute(
        sql`create trigger refuse before insert on affiliate_earnings for each row execute function refuse()`,
    );
    try {
        await expect(order(seller.id, 'o1')).rejects.toThrow();
        const { rows } = await db.execute<{ tries: number }>(
            sql`select last_value::int as tries from refusals`,
        );
        // Each of three can go once; the fourth refusal is something else.
        expect(rows[0]!.tries).toBe(4);
    } finally {
        await db.execute(sql`drop function refuse() cascade`);
        await db.execute(sql`drop sequence refusals`);
    }
}, 10_000);
