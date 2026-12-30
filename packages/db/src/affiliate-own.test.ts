import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { registered, signedIn } from '../test/accounts';
import { behindRow, closeDatabase, createTestAccount, resetDatabase } from '../test/helpers';
import { hasPlace, ownPlaces } from './affiliate-own';
import { noteRefunds } from './affiliate-refunds';
import { deleteAccount } from './auth';
import { readingStamp } from './billing';
import { db } from './client';
import * as growth from './growth';
import { affiliateChanges, affiliateEarnings, affiliates, users } from './schema';

/*
 * What an affiliate sees on their own page, and what they may do to those directly below them: by
 * their own earnings alone, and never to anybody else's place.
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

const operator: growth.ChangedBy = { role: 'operator', userId: null };
async function person(
    name: string,
    commissionBps: number,
    parentId: string | null = null,
    more: Partial<Parameters<typeof growth.createAffiliate>[0]> = {},
) {
    const { userId } = await createTestAccount();
    const row = await growth.createAffiliate(
        {
            name,
            slug: name,
            code: name,
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            commissionBps,
            userId,
            notes: null,
            providerDiscountId: `disc_${name}`,
            parentId,
            ...more,
        },
        operator,
    );
    return { id: row.id, userId, by: { role: 'above', userId } as growth.ChangedBy };
}
/* Ada at 30 %, Ben below her at 20 %, Cleo below him at 15 %. */
async function three() {
    const ada = await person('ada', 3000, null, { mayBringIn: true });
    const ben = await person('ben', 2000, ada.id, { mayBringIn: true });
    const cleo = await person('cleo', 1500, ben.id);
    return { ada, ben, cleo };
}
const HOUR = 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * 24 * HOUR);
let orders = 0;
const sold = async (affiliateId: string, days = 0, netAmount = 1000) => {
    const orderId = `order_${(orders += 1)}`;
    await growth.recordEarning({
        affiliateId,
        orderId,
        userId: null,
        currency: 'usd',
        netAmount,
        paidAt: ago(days),
    });
    return orderId;
};
/* An account made that long ago, which came through a code or used it. */
async function customer(days = 0) {
    const { userId } = await createTestAccount();
    await db
        .update(users)
        .set({ createdAt: ago(days) })
        .where(eq(users.id, userId));
    return userId;
}
const placeOf = async (userId: string) => (await ownPlaces(userId)).places[0]!;
const usd = (figures: { orders: number; earned: Record<string, number> }) => [
    figures.orders,
    figures.earned.usd ?? 0,
];

describe('what they see', () => {
    test('is their own part of each order, by who sold it and when it was paid', async () => {
        const { ada, ben, cleo } = await three();
        // Recorded with the rates of now, whenever they were paid.
        await db.update(affiliateChanges).set({ at: ago(400) });
        const hour = 1 / 24;
        await sold(ada.id, 7 - hour);
        await sold(ben.id, 7 + hour);
        await sold(cleo.id, 30 - hour);
        await sold(cleo.id, 30 + hour, 2000);
        const place = await placeOf(ada.userId);
        const read = ({ week, month, all }: typeof place.own) => [week, month, all].map(usd);
        const people = Object.fromEntries(place.people.map((one) => [one.name, one]));
        expect(read(place.own)).toEqual([
            [1, 300],
            [1, 300],
            [1, 300],
        ]);
        expect(read(people.ben!.figures)).toEqual([
            [0, 0],
            [1, 100],
            [1, 100],
        ]);
        expect(read(people.cleo!.figures)).toEqual([
            [0, 0],
            [1, 100],
            [2, 300],
        ]);
        expect(read(place.total)).toEqual([
            [1, 300],
            [3, 500],
            [4, 700],
        ]);
        // Ben sees his part of the same orders, and nobody above him but by name.
        const bens = await placeOf(ben.userId);
        expect(bens.addedBy).toBe('ada');
        expect(bens.people.map(({ name }) => name)).toEqual(['cleo']);
        expect(read(bens.total)[2]).toEqual([3, 200 + 50 + 100]);
        expect((await placeOf(cleo.userId)).people).toEqual([]);
    });

    test('keeps the seller of an order whose own earning had ended, and counts what refunds left', async () => {
        const { ada, ben } = await three();
        await growth.endAffiliate(ben.id, operator, { stopEarning: true });
        await sold(ben.id);
        const refunded = await sold(ben.id);
        await db
            .update(affiliateEarnings)
            .set({ paidAt: new Date() })
            .where(eq(affiliateEarnings.orderId, refunded));
        await growth.withdrawEarning(refunded);
        // Part of another went back: it is an order still, and earns on what is left.
        const partly = await sold(ben.id);
        await noteRefunds(new Map([[partly, { usd: 400 }]]), await readingStamp());
        const place = await placeOf(ada.userId);
        const removed = place.people.find(({ name }) => name === 'ben')!;
        expect([removed.ended, usd(removed.figures.all)]).toEqual([true, [2, 160]]);
        expect(place.elsewhere).toBeNull();
        // From before an order said who sold it: whoever has its first part.
        await sold(ada.id);
        await db.update(affiliateEarnings).set({ sellerId: null });
        const before = await placeOf(ada.userId);
        expect(usd(before.own.all)).toEqual([1, 300]);
        expect(usd(before.total.all)).toEqual([3, 460]);
    });

    test('says what came through people moved elsewhere, and drops a removed one who brought nothing', async () => {
        const { ada, ben, cleo } = await three();
        const dan = await person('dan', 1000, ada.id);
        await growth.endAffiliate(dan.id, operator);
        await sold(cleo.id);
        await growth.moveAffiliate(ben.id, null, operator);
        const place = await placeOf(ada.userId);
        expect(place.people).toEqual([]);
        expect(usd(place.elsewhere!.all)).toEqual([1, 100]);
        expect(usd(place.total.all)).toEqual([1, 100]);
    });

    test('counts each person who came through them once, by when their account was made', async () => {
        const { ada, ben } = await three();
        const both = await customer(6);
        await growth.attributeSignup({ userId: both, code: 'ben' });
        const typed = await customer(29);
        for (const [userId, orderId] of [
            [both, 'o1'],
            [typed, 'o2'],
            [typed, 'o3'],
        ] as const)
            await growth.rememberCustomer({ affiliateId: ben.id, userId, orderId });
        await growth.attributeSignup({ userId: await customer(31), code: 'ada' });
        // Signed up through one of them and used the other's code: one person all the same.
        const between = await customer(20);
        await growth.attributeSignup({ userId: between, code: 'ada' });
        await growth.rememberCustomer({ affiliateId: ben.id, userId: between, orderId: 'o4' });
        const place = await placeOf(ada.userId);
        const brought = ({ week, month, all }: typeof place.own) => [
            week.brought,
            month.brought,
            all.brought,
        ];
        expect(brought(place.people[0]!.figures)).toEqual([1, 3, 3]);
        expect(brought(place.own)).toEqual([0, 1, 2]);
        expect(brought(place.total)).toEqual([1, 3, 4]);
    });
});

test('somebody enrolled by email before they had an account has a page once they do', async () => {
    const { userId, email } = await createTestAccount();
    expect(await hasPlace(userId)).toBe(false);
    await person('ada', 3000, null, { userId: null, pendingEmail: email });
    expect(await hasPlace(userId)).toBe(true);
    expect(await hasPlace((await createTestAccount()).userId)).toBe(false);

    // Two reads at once: this one waits for the other's link and changes nothing itself.
    const late = await createTestAccount();
    const { id } = await person('ben', 2000, null, { userId: null, pendingEmail: late.email });
    const lock = { text: 'select 1 from affiliates where id = $1 for update', values: [id] };
    const linked = (held: { query: (text: string, values: unknown[]) => Promise<unknown> }) =>
        held.query('update affiliates set user_id = $1, pending_email = null where id = $2', [
            late.userId,
            id,
        ]);
    expect(await behindRow(lock, () => hasPlace(late.userId), linked)).toBe(true);
});

describe('what the one above may change', () => {
    const rule = (name: string) => ({ name: 'AffiliateRuleError', rule: name });
    const change = (
        by: growth.ChangedBy,
        id: string,
        patch: Parameters<typeof growth.updateAffiliate>[1],
    ) => growth.updateAffiliate(id, patch, undefined, by);

    test('is of those directly below their own working place, and nobody else', async () => {
        const { ada, ben, cleo } = await three();
        const other = await person('other', 3000);
        const nobody = '00000000-0000-4000-8000-000000000000';
        const refused = async (by: growth.ChangedBy, id: string) => {
            await expect(change(by, id, { commissionBps: 900 })).rejects.toMatchObject(
                rule('not-below'),
            );
            await expect(growth.endAffiliate(id, by)).rejects.toMatchObject(rule('not-below'));
        };
        // Two below, their own, somebody else's, one above, and one that isn't there.
        for (const id of [cleo.id, ada.id, other.id, nobody]) await refused(ada.by, id);
        await refused(ben.by, ada.id);
        await refused({ role: 'above', userId: null }, ben.id);
        // Nor from a place that is paused, or below one, or removed.
        await growth.updateAffiliate(ada.id, { active: false });
        await refused(ada.by, ben.id);
        await refused(ben.by, cleo.id);
        await growth.updateAffiliate(ada.id, { active: true });
        expect(await change(ben.by, cleo.id, { commissionBps: 900 })).toMatchObject({
            commissionBps: 900,
        });
        await growth.endAffiliate(ben.id, ada.by);
        await refused(ada.by, ben.id);
        await refused(ben.by, cleo.id);
    });

    test('is decided once the tree is held: a place that isn’t the account’s any more decides nothing', async () => {
        const { ada, ben } = await three();
        await expect(
            behindRow(
                { text: 'select 1 from affiliates where id = $1 for update', values: [ada.id] },
                () => growth.endAffiliate(ben.id, ada.by),
                (held) =>
                    held.query('update affiliates set user_id = $1 where id = $2', [null, ada.id]),
            ),
        ).rejects.toMatchObject(rule('not-below'));
        expect((await growth.getAffiliate(ben.id))!.endedAt).toBeNull();
    });

    test('never leaves them below 1 % or over their own rate, and never ends what they earn', async () => {
        const { ada, ben } = await three();
        await expect(change(ada.by, ben.id, { commissionBps: 99 })).rejects.toMatchObject(
            rule('lowest-rate'),
        );
        await expect(change(ada.by, ben.id, { commissionBps: 3001 })).rejects.toMatchObject(
            rule('above-rate'),
        );
        await change(ada.by, ben.id, { commissionBps: 100 });
        const ended = await growth.endAffiliate(ben.id, ada.by, { stopEarning: true });
        expect([ended!.endedAt !== null, ended!.earningEndedAt]).toEqual([true, null]);
    });

    test('gives nobody a right they don’t have, nor back what an operator took', async () => {
        const ada = await person('ada', 3000);
        const ben = await person('ben', 2000, ada.id);
        const right = { mayBringIn: true };
        await expect(change(ada.by, ben.id, right)).rejects.toMatchObject(rule('no-right'));
        await growth.updateAffiliate(ada.id, right, undefined, operator);
        await change(ada.by, ben.id, right);
        await change(ada.by, ben.id, { mayBringIn: false });
        await change(ada.by, ben.id, right);
        await growth.updateAffiliate(ben.id, { mayBringIn: false }, undefined, operator);
        await expect(change(ada.by, ben.id, right)).rejects.toMatchObject(rule('operators-choice'));

        await change(ada.by, ben.id, { active: false });
        await change(ada.by, ben.id, { active: true });
        await growth.updateAffiliate(ben.id, { active: false }, undefined, operator);
        await expect(change(ada.by, ben.id, { active: true })).rejects.toMatchObject(
            rule('operators-choice'),
        );
        // Paused before that was written down: an operator did it.
        await db.delete(affiliateChanges);
        await expect(change(ada.by, ben.id, { active: true })).rejects.toMatchObject(
            rule('operators-choice'),
        );
    });
});

test('a code or address given up is known as somebody else’s, but not to whoever had it', async () => {
    const { user } = await registered();
    const { ada, ben, cleo } = await three();
    const gone = await person('gone', 1000, ada.id, { userId: user.id, origin: 'invited' });
    const was = (handle: string, id: string | null) => growth.wasSomebodyElses(handle, id, db);
    // The address stays when the code changes, so it is given up only with the address.
    await growth.updateAffiliate(ben.id, { code: 'second' }, undefined, operator);
    await growth.updateAffiliate(ben.id, { slug: 'third-one' }, undefined, operator);
    expect([await was('Ben', cleo.id), await was('BEN', ben.id), await was('ben', null)]).toEqual([
        true,
        false,
        true,
    ]);
    expect(await was('cleo-new', cleo.id)).toBe(false);
    // An address isn't in the record of changes.
    await growth.updateAffiliate(ben.id, { slug: 'fourth-one' }, undefined, operator);
    expect([await was('third-one', cleo.id), await was('third-one', ben.id)]).toEqual([
        true,
        false,
    ]);
    // Known from the record of changes alone, for a code changed before they were kept.
    await db.execute(sql`delete from affiliate_former_handles`);
    expect([await was('ben', cleo.id), await was('ben', ben.id)]).toEqual([true, false]);

    // An address before the one they have, which was never a code.
    await growth.updateAffiliate(gone.id, { slug: 'their-old-page' }, undefined, operator);
    await growth.updateAffiliate(gone.id, { slug: 'gone' }, undefined, operator);
    const sessionTokenHash = await signedIn(user.id);
    expect(await deleteAccount({ userId: user.id, credentialVersion: 1, sessionTokenHash })).toBe(
        true,
    );
    expect([await was('gone', gone.id), await was('GONE', null)]).toEqual([true, true]);
    expect(await was('their-old-page', gone.id)).toBe(true);
    const kept = await db.$client.query('select * from affiliate_former_handles');
    expect(JSON.stringify(kept.rows)).not.toContain(gone.id);
    expect(JSON.stringify(kept.rows)).not.toMatch(/gone/i);
    expect(await db.$count(affiliates, eq(affiliates.id, gone.id))).toBe(1);
});

test('nothing given up is forgotten: by a restart, with an affiliate nothing came of, or with an account', async () => {
    const was = (handle: string) => growth.wasSomebodyElses(handle, null, db);
    // As a process started later finds it, which has no key of this one's.
    await db.execute(
        sql`insert into affiliate_former_handles (handle_hash) values (${createHash('sha256').update('affiliate-handle:BEFORE').digest()})`,
    );
    expect(await was('before')).toBe(true);

    const unused = await person('unused', 1000, null, { slug: 'un-used' });
    expect(await growth.deleteAffiliate(unused.id)).toBe(true);
    expect([await was('unused'), await was('un-used')]).toEqual([true, true]);
    // Deleted by a server from before they were kept: its code is in the record of changes alone.
    await db.execute(sql`delete from affiliate_former_handles`);
    expect([await was('unused'), await was('BEFORE')]).toEqual([true, false]);

    // A code changed by a server from before they were kept is in the record of changes alone.
    const { user } = await registered();
    const ada = await person('ada', 3000);
    const gone = await person('first', 1000, ada.id, { userId: user.id, origin: 'invited' });
    await growth.updateAffiliate(gone.id, { code: 'second', slug: 'second' });
    await db.execute(sql`delete from affiliate_former_handles`);
    const sessionTokenHash = await signedIn(user.id);
    await deleteAccount({ userId: user.id, credentialVersion: 1, sessionTokenHash });
    expect([await was('first'), await was('second')]).toEqual([true, true]);
    const { rows } = await db.$client.query('select * from affiliate_changes');
    expect(JSON.stringify(rows)).not.toMatch(/first|second/i);
    // An operator may give any of them to somebody again.
    expect((await person('second', 1000)).id).toEqual(expect.any(String));
});
