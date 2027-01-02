import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { behindRow, closeDatabase, createTestAccount, resetDatabase } from '../test/helpers';
import { db } from './client';
import * as growth from './growth';
import { affiliateCustomers, affiliateEarnings, users } from './schema';

/*
 * Whose code a customer used, which later orders go by once the discount has run out, and who sold
 * an order.
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

const operator: growth.ChangedBy = { role: 'operator', userId: null };
const affiliate = (name: string, commissionBps = 2000, parentId: string | null = null) =>
    growth.createAffiliate(
        {
            name,
            slug: name,
            code: name,
            percentOff: 20,
            duration: 'once',
            durationMonths: null,
            commissionBps,
            userId: null,
            notes: null,
            providerDiscountId: `disc_${name}`,
            parentId,
        },
        operator,
    );
const day = (n: number) => new Date(Date.UTC(2026, 11, n, 10));
const used = (affiliateId: string, userId: string, orderId: string, paidAt?: Date) =>
    growth.rememberCustomer({ affiliateId, userId, orderId, paidAt });
const customerOf = async (userId: string, paidAt?: Date) =>
    (await growth.findAffiliateByLastCode(userId, paidAt))?.id ?? null;

test('of the codes used before an order was paid the newest counts, in whatever order they are delivered', async () => {
    const [ada, ben] = [await affiliate('ada'), await affiliate('ben')];
    const { userId } = await createTestAccount();
    await used(ben.id, userId, 'o3', day(3));
    await used(ada.id, userId, 'o1', day(1));
    expect(await customerOf(userId)).toBe(ben.id);
    expect(await customerOf(userId, day(2))).toBe(ada.id);
    expect(await customerOf(userId, new Date(day(1).getTime() - 1))).toBeNull();
    expect(await customerOf(userId, day(3))).toBe(ben.id);
    // Two of one moment: the same one, either way round.
    await used(ada.id, userId, 'o5', day(4));
    await used(ben.id, userId, 'o4', day(4));
    expect(await customerOf(userId)).toBe(ada.id);
});

test('an order delivered again, without a time of its own, leaves a later code in place', async () => {
    const [ada, ben] = [await affiliate('ada'), await affiliate('ben')];
    const { userId } = await createTestAccount();
    await used(ada.id, userId, 'o1');
    await used(ben.id, userId, 'o2');
    await used(ada.id, userId, 'o1');
    expect(await customerOf(userId)).toBe(ben.id);
    expect(await db.$count(affiliateCustomers)).toBe(2);
});

test('an affiliate with a customer has been used, for as long as that customer’s account is there', async () => {
    const ada = await affiliate('ada');
    const { userId } = await createTestAccount();
    expect(await growth.hasBooks(ada.id)).toBe(false);
    await used(ada.id, userId, 'o1');
    expect(await growth.hasBooks(ada.id)).toBe(true);
    // Not somebody who signed up through them: nothing is offered for it at a later checkout.
    expect(await growth.findAffiliateForCustomer(userId)).toBeNull();
    // For an operator they came through Ada all the same, once, however they came.
    expect(await growth.affiliateStats(ada.id)).toMatchObject({ signups: 1, orders: 0 });
    await growth.attributeSignup({ userId, code: 'ada' });
    expect(await growth.affiliateStats(ada.id)).toMatchObject({ signups: 1 });
    await db.delete(users).where(eq(users.id, userId));
    expect(await db.$count(affiliateCustomers)).toBe(0);
    expect(await growth.hasBooks(ada.id)).toBe(false);
});

test('an order delivered while its affiliate or its customer goes leaves nothing, and is not refused', async () => {
    const [ada, ben] = [await affiliate('ada'), await affiliate('ben')];
    const [one, two] = [await createTestAccount(), await createTestAccount()];
    await behindRow(
        { text: 'select 1 from affiliates where id = $1 for update', values: [ada.id] },
        () => used(ada.id, one.userId, 'o1'),
        (removal) => removal.query('delete from affiliates where id = $1', [ada.id]),
    );
    await behindRow(
        { text: 'select 1 from users where id = $1 for update', values: [two.userId] },
        () => used(ben.id, two.userId, 'o2'),
        (deletion) => deletion.query('delete from users where id = $1', [two.userId]),
    );
    expect(await db.$count(affiliateCustomers)).toBe(0);
});

test('an account in the same tree deleted while its order is delivered takes nobody into a deadlock', async () => {
    const top = await affiliate('top', 3000);
    const earned = (userId: string) =>
        growth.recordEarning({
            affiliateId: top.id,
            orderId: 'o1',
            userId,
            currency: 'usd',
            netAmount: 1000,
        });
    for (const deliver of [(userId: string) => used(top.id, userId, 'o1'), earned]) {
        const { userId } = await createTestAccount();
        await behindRow(
            { text: 'select 1 from users where id = $1 for update', values: [userId] },
            () => deliver(userId) as Promise<unknown>,
            // As endAffiliatesOf takes the tree, once the account is held.
            async (deletion) => {
                await deletion.query('select 1 from affiliates where id = $1 for update', [top.id]);
                await deletion.query('delete from users where id = $1', [userId]);
            },
        );
    }
    expect(await db.$count(affiliateCustomers)).toBe(0);
    // The commission is owed all the same, with nobody named.
    expect(await db.select().from(affiliateEarnings)).toMatchObject([{ userId: null }]);
});

test('every part of an order says who sold it, also where the seller earns nothing any more', async () => {
    const top = await affiliate('top', 3000);
    const seller = await affiliate('seller', 1000, top.id);
    const sold = async (orderId: string, affiliateId: string) => {
        await growth.recordEarning({
            affiliateId,
            orderId,
            userId: null,
            currency: 'usd',
            netAmount: 1000,
        });
        return db
            .select({
                affiliateId: affiliateEarnings.affiliateId,
                sellerId: affiliateEarnings.sellerId,
            })
            .from(affiliateEarnings)
            .where(eq(affiliateEarnings.orderId, orderId))
            .orderBy(affiliateEarnings.depth);
    };
    expect(await sold('o1', seller.id)).toEqual([
        { affiliateId: seller.id, sellerId: seller.id },
        { affiliateId: top.id, sellerId: seller.id },
    ]);
    await growth.endAffiliate(seller.id, operator, { stopEarning: true });
    expect(await sold('o2', seller.id)).toEqual([{ affiliateId: top.id, sellerId: seller.id }]);
    expect(await sold('o3', top.id)).toEqual([{ affiliateId: top.id, sellerId: top.id }]);
});
