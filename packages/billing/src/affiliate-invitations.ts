import { createHash, randomBytes } from 'node:crypto';
import { readEmail } from '@hushos/auth/email';
import { affiliateInvitationsRepository as invitations, authRepository, db } from '@hushos/db';
import type { AffiliateInvitationMail } from '@hushos/emails/affiliates';
import { appEnv } from '@hushos/env/app';
import { log, sanitizeFailure } from '@hushos/logging';
import { PolarClientError } from '@polar-sh/sdk';
import { readCode, saidTo } from './affiliate-own';
import type { AffiliateInviteInput, AffiliateInviteTerms, AffiliateInviteView } from './api';
import { affiliateUrl, withNewDiscount } from './growth';
import { BillingError, billingEnabled, discountCodeTaken } from './server';

/*
 * An affiliate's invitations. Whether one may be sent, and what a yes gives, is decided in
 * packages/db with the tree held; here is how many mails go out and what everybody is told. No
 * account is looked up for an address: whether it has one is said to nobody.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const TRIES_AN_HOUR = 20;
/* Mails: to one address from anybody, from one account, and from everybody in one tree. */
const MAILS = {
    address: { limit: 3, windowMs: 30 * DAY_MS },
    inviter: { limit: 10, windowMs: DAY_MS },
    tree: { limit: 30, windowMs: DAY_MS },
} as const;
/* After a no, that account doesn't write to that address for a year. */
const NO_MS = 365 * DAY_MS;

const bucket = (key: string) =>
    createHash('sha256').update(`billing:affiliate-invite:${key}`).digest();
const noBucket = (inviter: string, normalizedEmail: string) =>
    bucket(`no:${inviter}:${normalizedEmail}`);
const hashOf = (token: string) => createHash('sha256').update(token).digest();

const refused = (message: string, cause?: unknown) => new BillingError(message, 409, { cause });
const notNow = () => refused('This address can’t be invited now.');
const mailFailed = (cause?: unknown) =>
    new BillingError('The mail didn’t go out. Try again.', 503, { cause });

const { OPEN_AT_ONCE, DIRECTLY_BELOW } = invitations;
/* What was in the way, to whoever invites and whoever is invited; the rest as for any change. */
function explained(error: unknown) {
    if (!(error instanceof invitations.AffiliateInvitationError)) return saidTo(error);
    switch (error.rule) {
        case 'no-right':
            return refused('You can’t add people now.', error);
        case 'last-level':
            return refused('They can’t add people themselves.', error);
        case 'above-rate':
            return refused(`You get ${error.limitBps! / 100}%, so they can’t get more.`, error);
        case 'lowest-rate':
            return refused('They get at least 1%.', error);
        case 'taken':
            return refused('That code is taken.', error);
        case 'invited-already':
            return refused('You’ve invited them already.', error);
        case 'too-many-open':
            return refused(
                `You have ${OPEN_AT_ONCE} open invitations. Take one back to send another.`,
                error,
            );
        case 'too-many-below':
            return refused(`You can add ${DIRECTLY_BELOW} people at most.`, error);
        case 'gone':
        case 'waiting':
            return refused('This invitation isn’t open any more.', error);
        case 'other-address':
            return refused('This invitation is for another address.', error);
        case 'changed':
            return refused('Something changed. Look again before you accept.', error);
        case 'already-in-tree':
            return refused('You already have a place with these affiliates.', error);
        case 'code-gone':
            return refused('This code can’t be used. Ask for a new invitation.', error);
    }
}

/* Each may ask Polar, so also one that is refused counts. */
async function countTry(key: string) {
    if (!(await authRepository.consumeRateLimit(bucket(key), TRIES_AN_HOUR, HOUR_MS)))
        throw new BillingError('Too many tries. Try again in an hour.', 429);
}

/* Sends an invitation to a place below the account's own, `placeId`. */
export async function invitePerson(userId: string, placeId: string, input: AffiliateInviteInput) {
    const normalizedEmail = readEmail(input.email);
    if (!normalizedEmail) throw new BillingError('Enter a valid email address.');
    const wanted = {
        affiliateId: placeId,
        userId,
        normalizedEmail,
        code: readCode(input.code),
        commissionBps: input.commissionBps,
        mayBringIn: input.mayBringIn,
    };
    await countTry(`tries:${userId}`);
    try {
        await invitations.mayInvite(wanted);
        // Asked with nothing held, and before anything is saved. Polar decides at the yes.
        if (await discountCodeTaken(wanted.code))
            throw new invitations.AffiliateInvitationError('taken');
        if (!(await authRepository.rateLimitHasRoom(noBucket(userId, wanted.normalizedEmail), 1)))
            throw notNow();
    } catch (error) {
        throw saidOnce(error);
    }
    const token = randomBytes(32).toString('base64url');
    const { invitation, place, top } = await invitations
        .createInvitation({ ...wanted, tokenHash: hashOf(token) })
        .catch((error: unknown) => {
            throw saidOnce(error);
        });
    // Nobody can use an invitation whose link never left, and nobody is told of one: it goes.
    try {
        await mailed(
            {
                address: wanted.normalizedEmail,
                inviter: userId,
                tree: place.treeId!,
            },
            async () => {
                const { sendAffiliateInvitation } = await import('@hushos/emails/affiliates');
                await sendAffiliateInvitation(wanted.normalizedEmail, {
                    name: place.name,
                    code: invitation.code,
                    commissionBps: invitation.commissionBps,
                    mayBringIn: invitation.mayBringIn,
                    discount: discountOf(top),
                    expiresAt: invitation.expiresAt,
                    inviteUrl: `${new URL('/affiliate-invite', appEnv.APP_ORIGIN).href}#invite=${token}`,
                });
            },
        );
    } catch (error) {
        await invitations.takeBackInvitation(invitation.id, userId);
        throw error;
    }
    return { id: invitation.id, expiresAt: invitation.expiresAt.toISOString() };
}

/* Words already for whoever asked stay as they are. */
const saidOnce = (error: unknown) =>
    error instanceof BillingError && !error.cause ? error : explained(error);

/* Whether the code of somebody invited will take anything off: where there is a provider for it. */
const discountOf = (top: NonNullable<AffiliateInvitationMail['discount']>) =>
    billingEnabled()
        ? {
              percentOff: top.percentOff,
              duration: top.duration,
              durationMonths: top.durationMonths,
          }
        : null;

/* One mail, counted for all three or for none: one that didn't go out is given back. */
async function mailed(whose: Record<keyof typeof MAILS, string>, send: () => Promise<void>) {
    const taken: { bucket: Buffer; window: Date }[] = [];
    try {
        for (const kind of ['address', 'inviter', 'tree'] as const) {
            const its = bucket(`${kind}:${whose[kind]}`);
            const { limit, windowMs } = MAILS[kind];
            const window = await authRepository.reserveRateLimit(its, limit, windowMs);
            if (!window)
                throw kind === 'address'
                    ? notNow()
                    : new BillingError('That’s enough invitations for today.', 429);
            taken.push({ bucket: its, window });
        }
        await send().catch((error: unknown) => {
            log.warn({
                message: 'An affiliate’s invitation was not sent',
                failure: sanitizeFailure(error),
            });
            throw mailFailed(error);
        });
    } catch (error) {
        for (const one of taken) await authRepository.releaseRateLimit(one.bucket, one.window);
        throw error;
    }
}

/* Taken back by whoever sent it. The same answer for one that isn't there and one that isn't theirs. */
export async function takeBackInvitation(userId: string, id: string) {
    if (!(await invitations.takeBackInvitation(id, userId)))
        throw new BillingError('This invitation isn’t open any more.', 404);
}

/* An open invitation for the account it was sent to. */
export async function openAffiliateInvite(
    userId: string,
    token: string,
): Promise<AffiliateInviteView> {
    try {
        const { invitation, place, terms } = await invitations.openInvitation(
            hashOf(token),
            userId,
        );
        return {
            state: 'open',
            from: place.name,
            terms: { ...terms, hasDiscount: billingEnabled() },
            url: affiliateUrl(terms.code.toLowerCase()),
            expiresAt: invitation.expiresAt.toISOString(),
        };
    } catch (error) {
        if (error instanceof invitations.AffiliateInvitationError) {
            if (error.rule === 'other-address') return { state: 'other-address' };
            if (error.rule === 'gone' || error.rule === 'waiting') return { state: 'gone' };
        }
        throw error;
    }
}

/* The name on a page people are sent to, and in mails: a person's, not HushOS's and no web address. */
function readName(raw: string) {
    const name = raw.trim();
    if (!name || name.length > 100) throw new BillingError('Enter a name.');
    if (/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name))
        throw new BillingError('A name can’t have these characters in it.');
    if (/hushos/i.test(name.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '')))
        throw new BillingError('A name can’t have HushOS in it.');
    if (/:\/\/|[\p{L}\p{N}]\.[\p{L}]{2,}/u.test(name.normalize('NFKC')))
        throw new BillingError('A name can’t be a web address.');
    return name;
}

/* The yes, to exactly the terms the page showed. */
export async function acceptAffiliateInvite(
    userId: string,
    input: { token: string; name: string; shown: AffiliateInviteTerms },
) {
    const name = readName(input.name);
    await countTry(`answers:${userId}`);
    try {
        const row = await withNewDiscount((make) =>
            invitations.acceptInvitation(
                { tokenHash: hashOf(input.token), userId, name, shown: input.shown },
                async ({ code, percentOff, duration, durationMonths }) => {
                    if (input.shown.hasDiscount !== billingEnabled())
                        throw new invitations.AffiliateInvitationError('changed');
                    return make({
                        name: `${name} (${code})`,
                        code,
                        percentOff,
                        duration,
                        durationMonths,
                    });
                },
            ),
        );
        return { id: row.id };
    } catch (error) {
        const refusal = error instanceof BillingError && error.cause;
        // The code went to somebody else at Polar since it was asked about.
        if (refusal instanceof PolarClientError && refusal.statusCode === 422)
            throw explained(
                new invitations.AffiliateInvitationError('code-gone', undefined, { cause: error }),
            );
        throw explained(error);
    }
}

/* The no, by the link alone. Whoever sends one learns nothing by it, whatever the link was. */
export async function declineAffiliateInvite(token: string) {
    // The no is kept with the invitation's end, or neither is.
    await db.transaction(async (tx) => {
        const declined = await invitations.declineInvitation(hashOf(token), tx);
        if (!declined) return;
        const { invitedBy, normalizedEmail } = declined;
        await authRepository.consumeRateLimit(noBucket(invitedBy, normalizedEmail), 1, NO_MS, tx);
    });
}
