import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { registered, signedIn } from '../test/accounts';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    resetDatabase,
} from '../test/helpers';
import { getAccount } from './admin';
import { deleteAccount, getStorageAllowance } from './auth';
import { db } from './client';
import * as growth from './growth';
import {
    accountIdentities,
    affiliateEarnings,
    referralRewards,
    referrals,
    storageEntitlements,
    users,
} from './schema';

/*
 * Attribution is written once and never to oneself; rewards land as
 * entitlements the allowance counts, each side once, the referrer only under
 * the cap; affiliate codes resolve only while active; a commission is paid
 * once per order however many times the order is reported.
 */

const GIB = 1_073_741_824n;

beforeEach(resetDatabase);
afterAll(closeDatabase);

async function affiliate(overrides: Partial<growth.AffiliateInput> = {}) {
    return growth.createAffiliate({
        name: 'Creator',
        slug: 'creator',
        code: 'CREATOR20',
        percentOff: 20,
        duration: 'forever',
        durationMonths: null,
        commissionBps: 2500,
        userId: null,
        notes: null,
        providerDiscountId: 'disc_1',
        ...overrides,
    });
}

describe('referral codes and attribution', () => {
    test('a code is minted once, resolves case-insensitively, and never attributes to itself', async () => {
        const inviter = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        expect(code).toMatch(/^[a-z2-9]{8}$/);
        expect(await growth.ensureReferralCode(inviter.userId)).toBe(code);
        const resolved = await growth.resolveCode(`  ${code.toUpperCase()} `);
        expect(resolved).toMatchObject({ kind: 'user', userId: inviter.userId });
        expect(await growth.attributeSignup({ userId: inviter.userId, code })).toBeNull();
        expect(await growth.resolveCode('nosuchcode')).toBeNull();
    });

    test('an account is attributed once; a second code later changes nothing', async () => {
        const inviter = await createTestAccount();
        const other = await createTestAccount();
        const joiner = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        const otherCode = await growth.ensureReferralCode(other.userId);
        const first = await growth.attributeSignup({ userId: joiner.userId, code });
        expect(first).toMatchObject({ kind: 'user', referrerUserId: inviter.userId });
        expect(await growth.attributeSignup({ userId: joiner.userId, code: otherCode })).toBeNull();
        const summary = await growth.getReferralSummary(inviter.userId);
        expect(summary.joined).toBe(1);
        expect((await growth.getReferralSummary(other.userId)).joined).toBe(0);
    });

    test("a suspended inviter's code stops resolving", async () => {
        const inviter = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, inviter.userId));
        expect(await growth.resolveCode(code)).toBeNull();
    });
});

describe('referral rewards', () => {
    test('both sides gain storage the allowance counts, each side once', async () => {
        const inviter = await createTestAccount();
        const joiner = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        const referral = (await growth.attributeSignup({ userId: joiner.userId, code }))!;
        const granted = await growth.grantReferralRewards({
            referralId: referral.id,
            bonusBytes: GIB,
            signupCapBytes: 10n * GIB,
        });
        expect(granted).toEqual({ referrer: true, referred: true });
        expect((await getStorageAllowance(inviter.userId))?.quotaBytes).toBe((2n * GIB).toString());
        expect((await getStorageAllowance(joiner.userId))?.quotaBytes).toBe((2n * GIB).toString());
        // Granting again for the same referral is a no-op, not a second gigabyte.
        const again = await growth.grantReferralRewards({
            referralId: referral.id,
            bonusBytes: GIB,
            signupCapBytes: 10n * GIB,
        });
        expect(again).toEqual({ referrer: false, referred: false });
        expect(await db.select().from(storageEntitlements)).toHaveLength(2);
        const summary = await growth.getReferralSummary(inviter.userId);
        expect(summary).toMatchObject({ joined: 1, signup: { count: 1, bytes: GIB } });
        // The bonus for having joined is no friend of the joiner's own.
        expect(await growth.getReferralSummary(joiner.userId)).toMatchObject({
            joined: 0,
            signup: { count: 0, bytes: 0n },
        });
    });

    test('the referrer stops earning at the cap; the people they invite still do', async () => {
        const inviter = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        const results = [];
        for (let i = 0; i < 3; i++) {
            const joiner = await createTestAccount();
            const referral = (await growth.attributeSignup({ userId: joiner.userId, code }))!;
            results.push(
                await growth.grantReferralRewards({
                    referralId: referral.id,
                    bonusBytes: GIB,
                    signupCapBytes: 2n * GIB,
                }),
            );
        }
        expect(results).toEqual([
            { referrer: true, referred: true },
            { referrer: true, referred: true },
            { referrer: false, referred: true },
        ]);
        expect((await getStorageAllowance(inviter.userId))?.quotaBytes).toBe((3n * GIB).toString());
        const rewards = await db.select().from(referralRewards);
        expect(rewards.filter((row) => row.side === 'referrer')).toHaveLength(2);
        expect(rewards.filter((row) => row.side === 'referred')).toHaveLength(3);
        expect((await growth.getReferralSummary(inviter.userId)).signup.bytes).toBe(2n * GIB);
    });

    test('a paid invite rewards the inviter once per invitee, under its own cap', async () => {
        const inviter = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        const first = await createTestAccount();
        const second = await createTestAccount();
        for (const joiner of [first, second]) {
            const referral = (await growth.attributeSignup({ userId: joiner.userId, code }))!;
            await growth.grantReferralRewards({
                referralId: referral.id,
                bonusBytes: GIB,
                signupCapBytes: 5n * GIB,
            });
        }
        const paid = { bonusBytes: 5n * GIB, paidCapBytes: 5n * GIB };
        expect(
            await growth.grantPaidReferralReward({ referredUserId: first.userId, ...paid }),
        ).toBe(true);
        // A renewal by the same person is not a second first payment.
        expect(
            await growth.grantPaidReferralReward({ referredUserId: first.userId, ...paid }),
        ).toBe(false);
        // The cap is reached, so the next paying invitee earns nothing more.
        expect(
            await growth.grantPaidReferralReward({ referredUserId: second.userId, ...paid }),
        ).toBe(false);
        // Someone nobody invited pays: nothing to grant.
        const stranger = await createTestAccount();
        expect(
            await growth.grantPaidReferralReward({ referredUserId: stranger.userId, ...paid }),
        ).toBe(false);
        // 1 GiB base, 2 GiB from two sign-ups, 5 GiB from one paid invite.
        expect((await getStorageAllowance(inviter.userId))?.quotaBytes).toBe((8n * GIB).toString());
        expect(await growth.getReferralSummary(inviter.userId)).toMatchObject({
            joined: 2,
            signup: { count: 2, bytes: 2n * GIB },
            paid: { count: 1, bytes: 5n * GIB },
        });
    });

    test('an affiliate attribution grants no storage', async () => {
        await affiliate();
        const joiner = await createTestAccount();
        const referral = (await growth.attributeSignup({
            userId: joiner.userId,
            code: 'creator20',
        }))!;
        expect(referral.kind).toBe('affiliate');
        const granted = await growth.grantReferralRewards({
            referralId: referral.id,
            bonusBytes: GIB,
            signupCapBytes: 10n * GIB,
        });
        expect(granted).toEqual({ referrer: false, referred: false });
        expect((await getStorageAllowance(joiner.userId))?.quotaBytes).toBe(GIB.toString());
    });
});

/* An account that can be deleted: a credential, a live session and an identity to sign with. */
async function deletable() {
    const { user } = await registered();
    await db.delete(accountIdentities).where(eq(accountIdentities.userId, user.id));
    await createTestIdentity(user.id);
    const sessionTokenHash = await signedIn(user.id);
    return {
        userId: user.id,
        remove: () => deleteAccount({ userId: user.id, credentialVersion: 1, sessionTokenHash }),
    };
}

/* The limits and the page count the storage an account holds from invites. */
describe('storage from friends, counted as held', () => {
    const quotaOf = async (userId: string) =>
        BigInt((await getStorageAllowance(userId))!.quotaBytes);

    /* A friend who joins through the code and can delete their own account. */
    async function joins(code: string, signupCapBytes: bigint) {
        const { userId, remove } = await deletable();
        const referral = (await growth.attributeSignup({ userId, code }))!;
        const granted = await growth.grantReferralRewards({
            referralId: referral.id,
            bonusBytes: GIB,
            signupCapBytes,
        });
        return {
            userId,
            earned: granted.referrer,
            leaves: async () => expect(await remove()).toBe(true),
        };
    }

    test('a friend leaves: the space, the count and the operator’s figures stay as they were', async () => {
        const inviter = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        const first = await joins(code, 5n * GIB);
        await joins(code, 5n * GIB);
        const paid = { bonusBytes: 5n * GIB, paidCapBytes: 50n * GIB };
        await growth.grantPaidReferralReward({ referredUserId: first.userId, ...paid });
        const before = await growth.getReferralSummary(inviter.userId);
        expect(before).toMatchObject({
            joined: 2,
            signup: { count: 2, bytes: 2n * GIB },
            paid: { count: 1, bytes: 5n * GIB },
        });

        await first.leaves();

        expect(await growth.getReferralSummary(inviter.userId)).toEqual(before);
        expect(await quotaOf(inviter.userId)).toBe(8n * GIB);
        const seen = (await getAccount(inviter.userId))!;
        expect(seen.grants.reduce((total, grant) => total + grant.quotaBytes, GIB)).toBe(8n * GIB);
    });

    test('the caps count what is held, for joining and for a plan', async () => {
        const inviter = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        const joined: boolean[] = [];
        const paid: boolean[] = [];
        for (let i = 0; i < 4; i++) {
            const friend = await joins(code, 2n * GIB);
            joined.push(friend.earned);
            paid.push(
                await growth.grantPaidReferralReward({
                    referredUserId: friend.userId,
                    bonusBytes: 5n * GIB,
                    paidCapBytes: 10n * GIB,
                }),
            );
            await friend.leaves();
        }
        expect(joined).toEqual([true, true, false, false]);
        expect(paid).toEqual([true, true, false, false]);
        expect(await quotaOf(inviter.userId)).toBe(13n * GIB);
    });
});

test('grants to one inviter are counted one at a time', async () => {
    const inviter = await createTestAccount();
    const code = await growth.ensureReferralCode(inviter.userId);
    const friends = await Promise.all(
        Array.from({ length: 8 }, async () => {
            const friend = await createTestAccount();
            const referral = (await growth.attributeSignup({ userId: friend.userId, code }))!;
            return { ...friend, referralId: referral.id };
        }),
    );
    const joined = await Promise.all(
        friends.map(({ referralId }) =>
            growth.grantReferralRewards({ referralId, bonusBytes: GIB, signupCapBytes: GIB }),
        ),
    );
    expect(joined.filter((granted) => granted.referrer)).toHaveLength(1);
    expect(joined.every((granted) => granted.referred)).toBe(true);
    const paid = await Promise.all(
        friends.map(({ userId }) =>
            growth.grantPaidReferralReward({
                referredUserId: userId,
                bonusBytes: 5n * GIB,
                paidCapBytes: 5n * GIB,
            }),
        ),
    );
    expect(paid.filter(Boolean)).toHaveLength(1);
    expect((await getStorageAllowance(inviter.userId))?.quotaBytes).toBe((7n * GIB).toString());
});

test('a grant and the deletion of the inviter’s account wait for each other, never deadlock', async () => {
    const inviter = await createTestAccount();
    const joiner = await createTestAccount();
    const code = await growth.ensureReferralCode(inviter.userId);
    const referral = (await growth.attributeSignup({ userId: joiner.userId, code }))!;
    let grant!: ReturnType<typeof growth.grantReferralRewards>;
    // As the deletion does: the account first, then the rows that name it.
    await db.transaction(async (tx) => {
        await tx.select().from(users).where(eq(users.id, inviter.userId)).for('update');
        grant = growth.grantReferralRewards({
            referralId: referral.id,
            bonusBytes: GIB,
            signupCapBytes: 5n * GIB,
        });
        grant.catch(() => {});
        await expect
            .poll(
                async () => {
                    const { rows } = await db.execute<{ waits: number }>(
                        sql`select 1 as waits from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
                    );
                    return rows.length;
                },
                { timeout: 10_000 },
            )
            .toBe(1);
        await tx
            .update(referrals)
            .set({ referrerUserId: null, code: null })
            .where(eq(referrals.id, referral.id));
    });
    expect(await grant).toEqual({ referrer: false, referred: true });
    expect((await getStorageAllowance(inviter.userId))?.quotaBytes).toBe(GIB.toString());
    expect((await getStorageAllowance(joiner.userId))?.quotaBytes).toBe((2n * GIB).toString());
});

test('a reward and the inviter’s deletion at the same instant both go through, and the friend keeps their space', async () => {
    for (let round = 0; round < 6; round++) {
        const inviter = await deletable();
        const joiner = await createTestAccount();
        const code = await growth.ensureReferralCode(inviter.userId);
        const referral = (await growth.attributeSignup({ userId: joiner.userId, code }))!;
        const [removed, granted] = await Promise.all([
            inviter.remove(),
            growth.grantReferralRewards({
                referralId: referral.id,
                bonusBytes: GIB,
                signupCapBytes: 5n * GIB,
            }),
        ]);
        expect(removed).toBe(true);
        expect(granted.referred).toBe(true);
        expect((await getStorageAllowance(joiner.userId))?.quotaBytes).toBe((2n * GIB).toString());
    }
});

describe('affiliates and earnings', () => {
    test('slug and code resolve only while active, whatever the case typed', async () => {
        const created = await affiliate({ slug: 'Creator', code: 'creator20' });
        expect(created.slug).toBe('creator');
        expect(created.code).toBe('CREATOR20');
        expect((await growth.getAffiliateBySlug('CREATOR'))?.id).toBe(created.id);
        expect((await growth.resolveCode('Creator20'))?.kind).toBe('affiliate');
        await growth.updateAffiliate(created.id, { active: false });
        expect(await growth.getAffiliateBySlug('creator')).toBeNull();
        expect(await growth.resolveCode('creator20')).toBeNull();
    });

    test('removing an affiliate drops their attributions and ledger, and keeps the accounts', async () => {
        const created = await affiliate();
        const customer = await createTestAccount();
        await growth.attributeSignup({ userId: customer.userId, code: 'CREATOR20' });
        await growth.recordEarning({
            affiliateId: created.id,
            orderId: 'order_1',
            userId: customer.userId,
            currency: 'usd',
            netAmount: 1000,
        });
        expect(await growth.deleteAffiliate(created.id)).toBe(true);
        expect(await growth.deleteAffiliate(created.id)).toBe(false);
        // The account stays, attributed to nobody; the earnings go with the affiliate.
        expect(await growth.findAffiliateForCustomer(customer.userId)).toBeNull();
        expect(
            await db.select().from(referrals).where(eq(referrals.referredUserId, customer.userId)),
        ).toEqual([]);
        expect(await db.select().from(users).where(eq(users.id, customer.userId))).toHaveLength(1);
        expect(await db.select().from(affiliateEarnings)).toEqual([]);
    });

    test('an order whose customer deleted their account since is still the affiliate’s, with nobody named', async () => {
        const created = await affiliate();
        const gone = randomUUID();
        const [row] = await growth.recordEarning({
            affiliateId: created.id,
            orderId: 'order_gone',
            userId: gone,
            currency: 'usd',
            netAmount: 2000,
        });
        expect(row).toMatchObject({ orderId: 'order_gone', userId: null, commissionAmount: 500 });
        // Replayed: recorded once.
        expect(
            await growth.recordEarning({
                affiliateId: created.id,
                orderId: 'order_gone',
                userId: gone,
                currency: 'usd',
                netAmount: 2000,
            }),
        ).toEqual([]);
        // An affiliate that is gone is still refused: only a missing customer is let through.
        await expect(
            growth.recordEarning({
                affiliateId: randomUUID(),
                orderId: 'order_no_affiliate',
                userId: null,
                currency: 'usd',
                netAmount: 2000,
            }),
        ).rejects.toThrow();
    });

    test('a commission is recorded once per order, rounded down, and paid out as a whole', async () => {
        const created = await affiliate();
        const customer = await createTestAccount();
        await growth.attributeSignup({ userId: customer.userId, code: 'CREATOR20' });
        expect((await growth.findAffiliateForCustomer(customer.userId))?.id).toBe(created.id);
        expect((await growth.findAffiliateByDiscount('disc_1'))?.id).toBe(created.id);
        const [first] = await growth.recordEarning({
            affiliateId: created.id,
            orderId: 'order_1',
            userId: customer.userId,
            currency: 'usd',
            netAmount: 799,
        });
        // 25% of 7.99 is 1.9975: never rounded up.
        expect(first?.commissionAmount).toBe(199);
        // The same order reported again (a webhook replay, or a second attribution path) pays nothing more.
        expect(
            await growth.recordEarning({
                affiliateId: created.id,
                orderId: 'order_1',
                userId: customer.userId,
                currency: 'usd',
                netAmount: 799,
            }),
        ).toEqual([]);
        expect(
            await growth.recordEarning({
                affiliateId: created.id,
                orderId: 'order_refund',
                userId: customer.userId,
                currency: 'usd',
                netAmount: 0,
            }),
        ).toEqual([]);
        await growth.recordEarning({
            affiliateId: created.id,
            orderId: 'order_2',
            userId: customer.userId,
            currency: 'inr',
            netAmount: 79900,
        });
        let stats = await growth.affiliateStats(created.id);
        expect(stats).toMatchObject({ signups: 1, orders: 2 });
        const waits = { nextReadyAt: expect.any(Date), ready: 0, paid: 0 };
        expect(stats.earnings).toEqual({
            usd: { waiting: 199, ...waits },
            inr: { waiting: 19975, ...waits },
        });
        await db
            .update(affiliateEarnings)
            .set({ orderPaidAt: sql`${affiliateEarnings.orderPaidAt} - interval '31 days'` });
        const asOf = new Date();
        await growth.markEarningsPaid(
            created.id,
            {
                asOf,
                ready: { usd: 199, inr: 19975 },
                digest: (await growth.readyDigests([created.id], asOf))(created.id)!,
            },
            { role: 'operator', userId: null },
        );
        stats = await growth.affiliateStats(created.id);
        const paid = { waiting: 0, nextReadyAt: null, ready: 0 };
        expect(stats.earnings).toEqual({
            usd: { ...paid, paid: 199 },
            inr: { ...paid, paid: 19975 },
        });
        expect(await db.select().from(affiliateEarnings)).toHaveLength(2);
    });

    test('an order refunded whole earns nothing, even from a delivery that arrives after or races the refund', async () => {
        const created = await affiliate();
        const customer = await createTestAccount();
        const earn = (orderId: string) =>
            growth.recordEarning({
                affiliateId: created.id,
                orderId,
                userId: customer.userId,
                currency: 'usd',
                netAmount: 1000,
            });
        // Withdrawn before any commission was recorded: the late delivery records none.
        expect(await growth.withdrawEarning('order_late')).toBe('none');
        expect(await earn('order_late')).toEqual([]);
        // But it was a sale of theirs, so they aren't deleted as somebody nothing came of.
        expect(await growth.hasBooks(created.id)).toBe(true);
        // Recorded, then withdrawn while unpaid: gone, and a replayed delivery doesn't bring it back.
        expect(await earn('order_kept')).toHaveLength(1);
        expect(await growth.withdrawEarning('order_kept')).toBe('withdrawn');
        expect(await earn('order_kept')).toEqual([]);
        // A delivery and the refund at once, in either order: never payable afterwards.
        await Promise.all(
            Array.from({ length: 12 }, (_, index) =>
                index % 2
                    ? Promise.all([
                          earn(`order_race_${index}`),
                          growth.withdrawEarning(`order_race_${index}`),
                      ])
                    : Promise.all([
                          growth.withdrawEarning(`order_race_${index}`),
                          earn(`order_race_${index}`),
                      ]),
            ),
        );
        expect(await db.select().from(affiliateEarnings)).toEqual([]);
        expect((await growth.affiliateStats(created.id)).earnings).toEqual({});
    });
});
