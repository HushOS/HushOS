import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { registered, signedIn } from '../test/accounts';
import { behindRow, closeDatabase, createTestAccount, resetDatabase } from '../test/helpers';
import * as invitations from './affiliate-invitations';
import { ownPlaces } from './affiliate-own';
import { cleanupExpired, deleteAccount } from './auth';
import { db } from './client';
import * as growth from './growth';
import { affiliateChanges, affiliateInvitations, affiliates, referralCodes, users } from './schema';

/* Who may invite whom to a place below them, and what a yes gives: asked at both ends. */

beforeEach(resetDatabase);
afterAll(closeDatabase);

const operator: growth.ChangedBy = { role: 'operator', userId: null };
async function place(
    name: string,
    commissionBps: number,
    parentId: string | null = null,
    more: Partial<Parameters<typeof growth.createAffiliate>[0]> = {},
) {
    const { userId } = await createTestAccount();
    const { id } = await growth.createAffiliate(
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
            providerDiscountId: null,
            parentId,
            mayBringIn: true,
            ...more,
        },
        operator,
    );
    return { id, userId };
}
type Place = Awaited<ReturnType<typeof place>>;

const MAYA = 'maya@hushos.test';
async function invite(from: Place, more: Partial<invitations.NewInvitation> = {}) {
    const tokenHash = randomBytes(32);
    const { invitation } = await invitations.createInvitation({
        affiliateId: from.id,
        userId: from.userId,
        normalizedEmail: MAYA,
        code: 'MAYA20',
        commissionBps: 1200,
        mayBringIn: true,
        tokenHash,
        ...more,
    });
    return { id: invitation.id, tokenHash };
}
const shown = (more: Partial<invitations.InvitationTerms> = {}) => ({
    code: 'MAYA20',
    commissionBps: 1200,
    mayBringIn: true,
    percentOff: 20,
    duration: 'forever' as const,
    durationMonths: null,
    ...more,
});
const accept = (tokenHash: Buffer, userId: string, terms = shown()) =>
    invitations.acceptInvitation({ tokenHash, userId, name: 'Maya', shown: terms });
const rule = (name: string) => ({ name: 'AffiliateInvitationError', rule: name });
const maya = async () => (await createTestAccount({ email: MAYA })).userId;
const left = () => db.$count(affiliateInvitations);

describe('inviting', () => {
    test('is for a place of one’s own that works and may add people, within its rate and level', async () => {
        const ada = await place('ada', 3000);
        const ben = await place('ben', 2000, ada.id);
        const cleo = await place('cleo', 1500, ben.id, { mayBringIn: false });
        const refused = (from: Place, more: Partial<invitations.NewInvitation>, why: string) =>
            expect(invite(from, more)).rejects.toMatchObject(rule(why));
        await refused({ ...ada, userId: ben.userId }, {}, 'no-right');
        await refused(cleo, { mayBringIn: false }, 'no-right');
        await refused(ada, { commissionBps: 3001 }, 'above-rate');
        await refused(ada, { commissionBps: 99 }, 'lowest-rate');
        await refused(ben, {}, 'last-level');
        await growth.updateAffiliate(ada.id, { active: false });
        // Whoever is above is paused: nobody below adds people either.
        await refused(ada, {}, 'no-right');
        await refused(ben, { mayBringIn: false }, 'no-right');
        await growth.updateAffiliate(ada.id, { active: true });
        await growth.updateAffiliate(ada.id, { mayBringIn: false });
        await refused(ada, {}, 'no-right');
        expect(await left()).toBe(0);
        await invite(ben, { mayBringIn: false });
    });

    test('holds its code from everybody, and takes none that is or was somebody’s', async () => {
        const ada = await place('ada', 3000);
        const ben = await place('ben', 2000);
        await growth.updateAffiliate(ben.id, { code: 'later', slug: 'later' });
        // `resolveCode` would credit whoever has it as their own invite code.
        await db.insert(referralCodes).values({ userId: ben.userId, code: 'k3x9q2mp' });
        for (const code of ['ADA', 'later', 'BEN', 'K3X9Q2MP'])
            await expect(invite(ada, { code })).rejects.toMatchObject(rule('taken'));
        const { id } = await invite(ada);
        await expect(
            invite(ben, { normalizedEmail: 'kris@hushos.test', code: 'maya20' }),
        ).rejects.toMatchObject(rule('taken'));
        await expect(invite(ada, { code: 'OTHER' })).rejects.toMatchObject(rule('invited-already'));
        expect(await growth.handleHolder('maya20')).toBe('invitation');
        // Run out, though nothing swept it yet: the code and the address are free again.
        await db.update(affiliateInvitations).set({ expiresAt: sql`now() - interval '1 second'` });
        expect(await growth.handleHolder('maya20')).toBeNull();
        const again = await invite(ada);
        expect(again.id).not.toBe(id);
        expect(await left()).toBe(1);
    });

    test('and nobody’s own invite code is one of an affiliate, now or before, or of somebody invited', async () => {
        const [now, before, held] = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'];
        const ada = await place('ada', 3000, null, { code: before });
        await growth.updateAffiliate(ada.id, { code: now });
        await invite(ada, { code: held });
        // The letters of the alphabet such a code is made of, by their place in it.
        const picked = [now, before, held, 'dddddddd'].map((code) => 'abcd'.indexOf(code[0]!));
        const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation((bytes) => {
            (bytes as unknown as Uint8Array).fill(picked.shift()!);
            return bytes;
        });
        try {
            const { userId } = await createTestAccount();
            expect(await growth.ensureReferralCode(userId)).toBe('dddddddd');
        } finally {
            random.mockRestore();
        }
    });

    test('stops at ten open ones, also with two sent at once', async () => {
        const ada = await place('ada', 3000);
        const nth = (n: number) =>
            invite(ada, { normalizedEmail: `p${n}@hushos.test`, code: `CODE${n}` });
        for (let n = 1; n <= 9; n++) await nth(n);
        // The tenth is on its way: this one waits for the tree, and counts it.
        await expect(
            behindRow(
                { text: 'select 1 from affiliates where id = $1 for update', values: [ada.id] },
                () => nth(11),
                (held) =>
                    held.query(
                        `insert into affiliate_invitations (affiliate_id, invited_by, normalized_email, code, commission_bps, may_bring_in, token_hash, expires_at)
                         select affiliate_id, invited_by, 'p10@hushos.test', 'CODE10', commission_bps, may_bring_in, 'ten', expires_at
                         from affiliate_invitations limit 1`,
                    ),
            ),
        ).rejects.toMatchObject(rule('too-many-open'));
        expect(await left()).toBe(10);
    });

    test('counts people directly below with the open ones: fifty together, none removed', async () => {
        const ada = await place('ada', 3000);
        const { rows } = await db.$client.query<{ id: string }>(
            `insert into affiliates (name, slug, code, percent_off, duration, commission_bps, parent_id, top_id, level)
             select 'n' || n, 'n' || n, 'N' || n || 'X', 20, 'forever', 1000, $1, $1, 2 from generate_series(1, 49) n returning id`,
            [ada.id],
        );
        await invite(ada);
        const more = { normalizedEmail: 'kris@hushos.test', code: 'KRIS' };
        await expect(invite(ada, more)).rejects.toMatchObject(rule('too-many-below'));
        await growth.endAffiliate(rows[0]!.id, operator);
        await invite(ada, more);
    });
});

describe('the yes', () => {
    test('makes the place once, with what was shown and by themselves, and the invitation is gone', async () => {
        const ada = await place('ada', 3000);
        const userId = await maya();
        const { tokenHash } = await invite(ada);
        const offer = await invitations.openInvitation(tokenHash, userId);
        expect(offer.terms).toEqual(shown());
        const both = await Promise.allSettled([
            accept(tokenHash, userId, offer.terms),
            accept(tokenHash, userId, offer.terms),
        ]);
        expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(both.find((one) => one.status === 'rejected')!.reason).toMatchObject(rule('gone'));
        const [row] = await db.select().from(affiliates).where(eq(affiliates.userId, userId));
        expect(row).toMatchObject({
            name: 'Maya',
            slug: 'maya20',
            code: 'MAYA20',
            commissionBps: 1200,
            percentOff: 20,
            parentId: ada.id,
            level: 2,
            mayBringIn: true,
            origin: 'invited',
        });
        expect(await left()).toBe(0);
        const changes = await db
            .select()
            .from(affiliateChanges)
            .where(eq(affiliateChanges.affiliateId, row!.id));
        expect(changes).toMatchObject([{ what: 'added', actorRole: 'self', actorUserId: userId }]);
    });

    test('is only for the account with the address, which is told nothing else', async () => {
        const ada = await place('ada', 3000);
        const { tokenHash } = await invite(ada);
        const other = (await createTestAccount()).userId;
        for (const userId of [other, ada.userId]) {
            await expect(invitations.openInvitation(tokenHash, userId)).rejects.toMatchObject(
                rule('other-address'),
            );
            await expect(accept(tokenHash, userId)).rejects.toMatchObject(rule('other-address'));
        }
        await expect(
            invitations.openInvitation(randomBytes(32), await maya()),
        ).rejects.toMatchObject(rule('gone'));
        expect(await left()).toBe(1);
    });

    test('gives no more than the inviter has now, and nothing that wasn’t shown', async () => {
        const ada = await place('ada', 3000);
        const userId = await maya();
        const { tokenHash } = await invite(ada);
        const now = async () => (await invitations.openInvitation(tokenHash, userId)).terms;
        await growth.updateAffiliate(ada.id, { commissionBps: 1000 });
        await expect(accept(tokenHash, userId)).rejects.toMatchObject(rule('changed'));
        expect(await now()).toEqual(shown({ commissionBps: 1000 }));
        await growth.updateAffiliate(ada.id, { percentOff: 10, duration: 'once' });
        await expect(
            accept(tokenHash, userId, shown({ commissionBps: 1000 })),
        ).rejects.toMatchObject(rule('changed'));
        // A level further down nobody can add people.
        const top = await place('top', 5000);
        await growth.moveAffiliate(ada.id, top.id, operator);
        const terms = await now();
        expect(terms).toEqual(shown({ commissionBps: 1000, mayBringIn: false }));
        expect(await accept(tokenHash, userId, terms)).toMatchObject({
            commissionBps: 1000,
            mayBringIn: false,
            level: 3,
        });
    });

    test('waits while the inviter can’t add people, and is open again once they can', async () => {
        const ada = await place('ada', 3000);
        const userId = await maya();
        const { tokenHash } = await invite(ada);
        const other = (await createTestAccount()).userId;
        const set = (change: Partial<typeof affiliates.$inferInsert>) =>
            db.update(affiliates).set(change).where(eq(affiliates.id, ada.id));
        const suspend = (suspendedAt: Date | null) =>
            db.update(users).set({ suspendedAt }).where(eq(users.id, ada.userId));
        for (const [stop, undo] of [
            [() => set({ active: false }), () => set({ active: true })],
            [() => set({ mayBringIn: false }), () => set({ mayBringIn: true })],
            [() => set({ commissionBps: 99 }), () => set({ commissionBps: 3000 })],
            // Another account's place now: this one never invited anybody.
            [() => set({ userId: other }), () => set({ userId: ada.userId })],
            [() => suspend(new Date()), () => suspend(null)],
        ] as const) {
            await stop();
            await expect(invitations.openInvitation(tokenHash, userId)).rejects.toMatchObject(
                rule('waiting'),
            );
            await expect(accept(tokenHash, userId)).rejects.toMatchObject(rule('waiting'));
            await undo();
            expect((await invitations.openInvitation(tokenHash, userId)).terms).toEqual(shown());
        }
        await accept(tokenHash, userId);
    });

    test('is decided with the tree held: a pause that comes first stops it', async () => {
        const ada = await place('ada', 3000);
        const userId = await maya();
        const { tokenHash } = await invite(ada);
        await expect(
            behindRow(
                { text: 'select 1 from affiliates where id = $1 for update', values: [ada.id] },
                () => accept(tokenHash, userId),
                (held) =>
                    held.query('update affiliates set active = false where id = $1', [ada.id]),
            ),
        ).rejects.toMatchObject(rule('waiting'));
        // Nor one taken back while it waited.
        await growth.updateAffiliate(ada.id, { active: true });
        await expect(
            behindRow(
                { text: 'select 1 from affiliates where id = $1 for update', values: [ada.id] },
                () => accept(tokenHash, userId),
                (held) => held.query('delete from affiliate_invitations'),
            ),
        ).rejects.toMatchObject(rule('gone'));
        expect(await db.$count(affiliates)).toBe(1);
    });

    test('gives one account one place in a tree, and takes no code somebody got since', async () => {
        const ada = await place('ada', 3000);
        const ben = await place('ben', 2000, ada.id);
        const { normalizedEmail } = (
            await db.select().from(users).where(eq(users.id, ben.userId))
        )[0]!;
        const again = await invite(ada, { normalizedEmail, code: 'BENTWO' });
        await expect(
            accept(again.tokenHash, ben.userId, shown({ code: 'BENTWO' })),
        ).rejects.toMatchObject(rule('already-in-tree'));
        const { tokenHash } = await invite(ada);
        // By a server from before codes were held.
        await db.update(affiliates).set({ code: 'MAYA20' }).where(eq(affiliates.id, ben.id));
        const userId = await maya();
        await expect(accept(tokenHash, userId)).rejects.toMatchObject(rule('code-gone'));
        await db.update(affiliates).set({ code: 'BEN' }).where(eq(affiliates.id, ben.id));
        await db.insert(referralCodes).values({ userId, code: 'maya20' });
        await expect(accept(tokenHash, userId)).rejects.toMatchObject(rule('code-gone'));
        expect(await left()).toBe(2);
    });

    test('leaves both as they were where the provider says no', async () => {
        const ada = await place('ada', 3000);
        const userId = await maya();
        const { tokenHash } = await invite(ada);
        await expect(
            invitations.acceptInvitation(
                { tokenHash, userId, name: 'Maya', shown: shown() },
                async () => {
                    throw new Error('no');
                },
            ),
        ).rejects.toThrow('no');
        expect([await left(), await db.$count(affiliates)]).toEqual([1, 1]);
    });
});

describe('an invitation goes', () => {
    test('with a no, taken back by its sender or an operator, and never by somebody else', async () => {
        const ada = await place('ada', 3000);
        const ben = await place('ben', 3000);
        const { id, tokenHash } = await invite(ada);
        expect(await invitations.takeBackInvitation(id, ben.userId)).toBe(false);
        expect(await invitations.takeBackInvitation(id, ada.userId)).toBe(true);
        expect(await invitations.declineInvitation(tokenHash)).toBeNull();
        expect(await invitations.takeBackInvitation((await invite(ada)).id, null)).toBe(true);
        const declined = await invite(ada);
        expect(await invitations.declineInvitation(declined.tokenHash)).toEqual({
            invitedBy: ada.userId,
            normalizedEmail: MAYA,
        });
        expect(await left()).toBe(0);
    });

    test('with the inviter’s place, their account, and the last of its fourteen days', async () => {
        const ada = await place('ada', 3000);
        const userId = await maya();
        await invite(ada);
        await growth.endAffiliate(ada.id, operator);
        expect(await left()).toBe(0);

        const { user } = await registered();
        const own = await place('own', 3000, null, { userId: user.id });
        await invite({ id: own.id, userId: user.id });
        const sessionTokenHash = await signedIn(user.id);
        await deleteAccount({ userId: user.id, credentialVersion: 1, sessionTokenHash });
        // An operator enrolled them, so their place stays; what they sent doesn't.
        expect((await growth.getAffiliate(own.id))!.endedAt).toBeNull();
        expect(await left()).toBe(0);

        const ben = await place('ben', 3000);
        const { id, tokenHash } = await invite(ben);
        const other = await invite(ben, { normalizedEmail: 'kris@hushos.test', code: 'KRIS' });
        const [row] = await db
            .select({
                days: sql<number>`round(extract(epoch from expires_at - created_at) / 86400)::int`,
            })
            .from(affiliateInvitations);
        expect(row).toEqual({ days: 14 });
        await db
            .update(affiliateInvitations)
            .set({ expiresAt: sql`now() - interval '1 second'` })
            .where(eq(affiliateInvitations.id, id));
        await expect(accept(tokenHash, userId)).rejects.toMatchObject(rule('gone'));
        expect(await invitations.declineInvitation(tokenHash)).toBeNull();
        expect(await cleanupExpired()).toMatchObject({ affiliateInvitations: 1 });
        expect(await db.select({ id: affiliateInvitations.id }).from(affiliateInvitations)).toEqual(
            [{ id: other.id }],
        );
    });
});

test('only whoever sent an invitation sees the address in it', async () => {
    const ada = await place('ada', 3000);
    const ben = await place('ben', 2000, ada.id);
    await invite(ben, { mayBringIn: false });
    const seen = async (userId: string) =>
        (await ownPlaces(userId)).places[0]!.invitations.map(({ email }) => email);
    expect(await seen(ben.userId)).toEqual([MAYA]);
    expect(await seen(ada.userId)).toEqual([]);
    // Nor another account that has the place since.
    const other = (await createTestAccount()).userId;
    await db.update(affiliates).set({ userId: other }).where(eq(affiliates.id, ben.id));
    expect(await seen(other)).toEqual([]);
});
