import { afterReply } from '@hushos/auth/after-reply';
import { authRepository, growthRepository } from '@hushos/db';
import type { AffiliateChangeMail } from '@hushos/emails/affiliates';
import { appEnv } from '@hushos/env/app';
import { log, sanitizeFailure } from '@hushos/logging';

/*
 * What a change took from an affiliate is told to them, whoever made it: the one above, by name, or
 * an operator, who is HushOS. What gives them something they see on their page.
 */

/* The change is made: what follows it may fail, and nobody is told that it wasn't made. */
export async function after(follows: () => Promise<unknown>) {
    try {
        await follows();
    } catch (error) {
        log.warn({
            message: 'What follows a change to an affiliate was not done',
            failure: sanitizeFailure(error),
        });
    }
}

type Change = DistributiveOmit<AffiliateChangeMail, 'appOrigin'>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
const nameOf = async (by: growthRepository.ChangedBy, above: string | null) =>
    by.role === 'operator'
        ? null
        : (above && (await growthRepository.getAffiliate(above))?.name) || 'Somebody';

type Changed = NonNullable<Awaited<ReturnType<typeof growthRepository.updateAffiliate>>>;
type Removed = NonNullable<Awaited<ReturnType<typeof growthRepository.endAffiliate>>>;

/*
 * To them, and to everybody below them whose commission it lowered along and who still earns. Where
 * an operator gave the place to another account in the same change, neither account is told: the one
 * that has it now never had the commission or the code that were, and the other has neither any more.
 */
export function tellOfChange(done: Changed, by: growthRepository.ChangedBy) {
    const { was, lowered, commissionBps } = done;
    const theirs = done.userId === was.userId;
    const less = theirs && commissionBps < was.commissionBps;
    const paused = theirs && was.active && !done.active;
    if (!less && !lowered.length && !paused) return;
    later(async () => {
        const mails: [string | null, Change][] = [];
        const name = await nameOf(by, done.parentId);
        if (less && !done.earningEndedAt)
            mails.push([
                done.userId,
                { kind: 'lowered', name, beforeBps: was.commissionBps, commissionBps },
            ]);
        for (const one of lowered)
            if (!one.earningEndedAt)
                mails.push([
                    one.userId,
                    { kind: 'lowered-along', beforeBps: one.commissionBps, commissionBps },
                ]);
        if (paused) mails.push([done.userId, { kind: 'paused', name, code: done.code }]);
        await tell(mails);
    });
}

/* `row`: as their place ended. One that had ended before isn't told again. */
export function tellOfRemoval(row: Removed, by: growthRepository.ChangedBy) {
    later(async () => {
        const kind = row.earningEndedAt ? 'removed-no-commission' : 'removed';
        await tell([[row.userId, { kind, name: await nameOf(by, row.parentId), code: row.code }]]);
    });
}

const later = (work: () => Promise<void>) => afterReply(after(work));

/* A few at a time. The change is made: a mail that doesn't go out is logged and changes nothing. */
async function tell(mails: [string | null, Change][]) {
    const left = [...mails];
    const send = async () => {
        for (let next = left.shift(); next; next = left.shift()) {
            const [userId, change] = next;
            try {
                const account = userId && (await authRepository.getUserById(userId));
                if (!account) continue;
                const { sendAffiliateChange } = await import('@hushos/emails/affiliates');
                await sendAffiliateChange(account.email, {
                    ...change,
                    appOrigin: appEnv.APP_ORIGIN,
                });
            } catch (error) {
                log.warn({
                    message: 'An affiliate was not told of a change',
                    failure: sanitizeFailure(error),
                });
            }
        }
    };
    await Promise.all([send(), send(), send(), send()]);
}
