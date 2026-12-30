import { and, asc, count, eq, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from './client';
import {
    AffiliateRuleError,
    createAffiliate,
    type Executor,
    findAffiliateByHandle,
    holdHandles,
    live,
    lockTree,
    LOWEST_COMMISSION_BPS,
    normalizeAffiliateCode,
    wasSomebodyElses,
} from './growth';
import { affiliateInvitations, affiliates, users } from './schema';

/*
 * An affiliate invites somebody to a place below their own, and that person says yes or no. Only
 * open invitations are kept: answered, taken back or run out, the row goes. What the inviter may
 * give is asked when they invite and again at the yes, both times with their tree held.
 *
 * Locks: the account's row, then every slug and code (holdHandles), then the tree, then the
 * invitation. The account first, as its deletion takes them.
 */

export const INVITATION_DAYS = 14;
export const OPEN_AT_ONCE = 10;
/* People directly below a place, and open invitations to it, together. */
export const DIRECTLY_BELOW = 50;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Affiliate = typeof affiliates.$inferSelect;
type Invitation = typeof affiliateInvitations.$inferSelect;

export class AffiliateInvitationError extends Error {
    constructor(
        readonly rule: // To whoever invites:
            | 'no-right'
            | 'last-level'
            | 'above-rate'
            | 'lowest-rate'
            | 'taken'
            | 'invited-already'
            | 'too-many-open'
            | 'too-many-below'
            // To whoever is invited:
            | 'gone'
            | 'other-address'
            | 'waiting'
            | 'changed'
            | 'already-in-tree'
            | 'code-gone',
        /* Of `above-rate`: what the inviter gets. */
        readonly limitBps?: number,
        options?: { cause?: unknown },
    ) {
        super(`An invitation of an affiliate can't be: ${rule}.`, options);
        this.name = 'AffiliateInvitationError';
    }
}
const refuse = (...why: ConstructorParameters<typeof AffiliateInvitationError>) =>
    new AffiliateInvitationError(...why);

const open = sql`${affiliateInvitations.expiresAt} > clock_timestamp()`;

/* The account, there until this is done: an account's deletion takes it, then its trees. */
async function holdAccount(tx: Tx, userId: string) {
    const [account] = await tx
        .select({ normalizedEmail: users.normalizedEmail })
        .from(users)
        .where(eq(users.id, userId))
        .for('key share');
    return account ?? null;
}

/* An open invitation keeps its code from everybody else, operators included. */
export async function isHandleInvited(handle: string, executor: Executor = db) {
    const [row] = await executor
        .select({ id: affiliateInvitations.id })
        .from(affiliateInvitations)
        .where(and(eq(affiliateInvitations.code, normalizeAffiliateCode(handle)), open));
    return row !== undefined;
}

export type NewInvitation = {
    affiliateId: string;
    userId: string;
    normalizedEmail: string;
    code: string;
    commissionBps: number;
    mayBringIn: boolean;
};

/* What is in the way of this invitation; asked of a place somebody else has as of one without the right. */
async function assertMayInvite(input: NewInvitation, executor: Executor) {
    const [place] = await executor
        .select()
        .from(affiliates)
        .where(
            and(
                eq(affiliates.id, input.affiliateId),
                eq(affiliates.userId, input.userId),
                eq(affiliates.mayBringIn, true),
                live,
            ),
        );
    if (!place) throw refuse('no-right');
    if (input.mayBringIn && place.level === 2) throw refuse('last-level');
    if (input.commissionBps > place.commissionBps) throw refuse('above-rate', place.commissionBps);
    if (input.commissionBps < LOWEST_COMMISSION_BPS) throw refuse('lowest-rate');
    const invited = await executor
        .select({ normalizedEmail: affiliateInvitations.normalizedEmail })
        .from(affiliateInvitations)
        .where(and(eq(affiliateInvitations.affiliateId, place.id), open));
    if (invited.some((one) => one.normalizedEmail === input.normalizedEmail))
        throw refuse('invited-already');
    if (invited.length >= OPEN_AT_ONCE) throw refuse('too-many-open');
    const [below] = await executor
        .select({ people: count() })
        .from(affiliates)
        .where(and(eq(affiliates.parentId, place.id), isNull(affiliates.endedAt)));
    if (below!.people + invited.length >= DIRECTLY_BELOW) throw refuse('too-many-below');
    if (
        (await findAffiliateByHandle(input.code, undefined, executor)) ||
        (await isHandleInvited(input.code, executor)) ||
        (await wasSomebodyElses(input.code, null, executor))
    )
        throw refuse('taken');
    return place;
}
/* Asked before anything outside is, and decided by createInvitation. */
export const mayInvite = (input: NewInvitation) => assertMayInvite(input, db);

export async function createInvitation(input: NewInvitation & { tokenHash: Buffer }) {
    return db.transaction(async (tx) => {
        if (!(await holdAccount(tx, input.userId))) throw refuse('no-right');
        await holdHandles(tx);
        // Whoever invites twice at once is counted one after the other.
        await lockTree(tx, input.affiliateId);
        const place = await assertMayInvite(input, tx);
        const code = normalizeAffiliateCode(input.code);
        // One that ran out and wasn't swept yet has nothing to say to this one.
        await tx
            .delete(affiliateInvitations)
            .where(
                and(
                    sql`not ${open}`,
                    or(
                        eq(affiliateInvitations.code, code),
                        and(
                            eq(affiliateInvitations.affiliateId, place.id),
                            eq(affiliateInvitations.normalizedEmail, input.normalizedEmail),
                        ),
                    ),
                ),
            );
        const [row] = await tx
            .insert(affiliateInvitations)
            .values({
                affiliateId: place.id,
                invitedBy: input.userId,
                normalizedEmail: input.normalizedEmail,
                code,
                commissionBps: input.commissionBps,
                mayBringIn: input.mayBringIn,
                tokenHash: input.tokenHash,
                expiresAt: sql`clock_timestamp() + make_interval(hours => ${INVITATION_DAYS * 24})`,
            })
            .returning();
        return { invitation: row!, place, top: await topOf(place, tx) };
    });
}

const topOf = async (place: Affiliate, executor: Executor) => {
    const [top] = await executor.select().from(affiliates).where(eq(affiliates.id, place.treeId!));
    return top!;
};

/* What somebody is asked to say yes to, as of now: never more than the inviter could give today. */
export type InvitationTerms = {
    code: string;
    commissionBps: number;
    mayBringIn: boolean;
    percentOff: number;
    duration: Affiliate['duration'];
    durationMonths: number | null;
};
const termsOf = (invitation: Invitation, place: Affiliate, top: Affiliate): InvitationTerms => ({
    code: invitation.code,
    commissionBps: Math.min(invitation.commissionBps, place.commissionBps),
    mayBringIn: invitation.mayBringIn && place.level === 1,
    percentOff: top.percentOff,
    duration: top.duration,
    durationMonths: top.durationMonths,
});
const sameTerms = (a: InvitationTerms, b: InvitationTerms) =>
    a.code === b.code &&
    a.commissionBps === b.commissionBps &&
    a.mayBringIn === b.mayBringIn &&
    a.percentOff === b.percentOff &&
    a.duration === b.duration &&
    a.durationMonths === b.durationMonths;

const inviter = alias(users, 'inviter');
/*
 * An open invitation and what it offers now, for the account with its address. One whose inviter
 * can't add people at the moment (paused, suspended, moved to the last level, their place another
 * account's) waits: it can be answered with yes again once that is undone.
 */
async function offerOf(tokenHash: Buffer, normalizedEmail: string | undefined, executor: Executor) {
    const [found] = await executor
        .select({
            invitation: affiliateInvitations,
            place: affiliates,
            works: sql<boolean>`${live} and ${affiliates.mayBringIn}
                and ${affiliates.commissionBps} >= ${LOWEST_COMMISSION_BPS}
                and ${affiliates.userId} is not distinct from ${affiliateInvitations.invitedBy}
                and ${inviter.suspendedAt} is null`,
        })
        .from(affiliateInvitations)
        .innerJoin(affiliates, eq(affiliates.id, affiliateInvitations.affiliateId))
        .innerJoin(inviter, eq(inviter.id, affiliateInvitations.invitedBy))
        .where(and(eq(affiliateInvitations.tokenHash, tokenHash), open));
    if (!found) throw refuse('gone');
    // Before anything else is said of it: nothing here is for another account to read.
    if (found.invitation.normalizedEmail !== normalizedEmail) throw refuse('other-address');
    if (!found.works) throw refuse('waiting');
    const top = await topOf(found.place, executor);
    return { ...found, top, terms: termsOf(found.invitation, found.place, top) };
}

export async function openInvitation(tokenHash: Buffer, userId: string) {
    const [account] = await db
        .select({ normalizedEmail: users.normalizedEmail })
        .from(users)
        .where(eq(users.id, userId));
    return offerOf(tokenHash, account?.normalizedEmail, db);
}

/*
 * The yes: to exactly the terms they were `shown`, by the account with the address, once. The place
 * is made and the invitation goes, or neither. `agreed` is the provider's part, as createAffiliate's.
 */
export async function acceptInvitation(
    input: { tokenHash: Buffer; userId: string; name: string; shown: InvitationTerms },
    agreed?: (terms: InvitationTerms) => Promise<string | null>,
) {
    return db.transaction(async (tx) => {
        const account = await holdAccount(tx, input.userId);
        await holdHandles(tx);
        const asked = await offerOf(input.tokenHash, account?.normalizedEmail, tx);
        await lockTree(tx, asked.place.id);
        // Another answer, or whoever takes it back, waits for this one or is waited for.
        await tx
            .select({ id: affiliateInvitations.id })
            .from(affiliateInvitations)
            .where(eq(affiliateInvitations.id, asked.invitation.id))
            .for('update');
        const { invitation, place, terms } = await offerOf(
            input.tokenHash,
            account?.normalizedEmail,
            tx,
        );
        if (!sameTerms(terms, input.shown)) throw refuse('changed');
        if (
            (await findAffiliateByHandle(terms.code, undefined, tx)) ||
            (await wasSomebodyElses(terms.code, null, tx))
        )
            throw refuse('code-gone');
        const row = await createAffiliate(
            {
                ...terms,
                name: input.name,
                slug: terms.code,
                userId: input.userId,
                notes: null,
                providerDiscountId: null,
                parentId: place.id,
                origin: 'invited',
            },
            { role: 'self', userId: input.userId },
            tx,
            agreed && (() => agreed(terms)),
        ).catch((error: unknown) => {
            if (error instanceof AffiliateRuleError && error.rule === 'already-in-tree')
                throw refuse('already-in-tree', undefined, { cause: error });
            throw error;
        });
        await tx.delete(affiliateInvitations).where(eq(affiliateInvitations.id, invitation.id));
        return row;
    });
}

/* The no, by the link alone. Null: there was nothing to answer. */
export async function declineInvitation(tokenHash: Buffer, executor: Executor = db) {
    const [row] = await executor
        .delete(affiliateInvitations)
        .where(and(eq(affiliateInvitations.tokenHash, tokenHash), open))
        .returning({
            invitedBy: affiliateInvitations.invitedBy,
            normalizedEmail: affiliateInvitations.normalizedEmail,
        });
    return row ?? null;
}

/* Taken back by whoever sent it, or by an operator (`by` null). */
export async function takeBackInvitation(id: string, by: string | null) {
    const rows = await db
        .delete(affiliateInvitations)
        .where(
            and(
                eq(affiliateInvitations.id, id),
                by === null ? undefined : eq(affiliateInvitations.invitedBy, by),
            ),
        )
        .returning({ id: affiliateInvitations.id });
    return rows.length > 0;
}

/* The open ones somebody sent themselves, the oldest first. */
export async function invitationsBy(userId: string, executor: Executor = db) {
    return executor
        .select({
            id: affiliateInvitations.id,
            affiliateId: affiliateInvitations.affiliateId,
            email: affiliateInvitations.normalizedEmail,
            code: affiliateInvitations.code,
            commissionBps: affiliateInvitations.commissionBps,
            mayBringIn: affiliateInvitations.mayBringIn,
            expiresAt: affiliateInvitations.expiresAt,
        })
        .from(affiliateInvitations)
        .where(and(eq(affiliateInvitations.invitedBy, userId), open))
        .orderBy(asc(affiliateInvitations.createdAt), asc(affiliateInvitations.id));
}
