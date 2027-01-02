import { createHash } from 'node:crypto';
import { afterReply } from '@hushos/auth/after-reply';
import { authRepository, growthRepository, ownAffiliateRepository } from '@hushos/db';
import type { AffiliateChangeMail } from '@hushos/emails/affiliates';
import { appEnv } from '@hushos/env/app';
import { log, sanitizeFailure } from '@hushos/logging';
import type {
    AffiliatePage,
    AffiliatePerson,
    AffiliatePersonPatch,
    AffiliatePlace,
    AffiliateState,
} from './api';
import { affiliateUrl, changeAffiliate, earningsView, endAffiliate, settleBranch } from './growth';
import { withPolarDeadline } from './provider';
import { BillingError, offeredDiscount } from './server';

/*
 * What an affiliate does on their own page. Who may change whom is decided in packages/db, under the
 * tree's lock (`allowed`); here is what they are shown, how often they may, and what they are told.
 */

type Read = Awaited<ReturnType<typeof ownAffiliateRepository.ownPlaces>>['places'][number];
type Placed = Pick<Read, 'ended' | 'active' | 'live'>;
const stateOf = ({ ended, active, live }: Placed): AffiliateState =>
    ended ? 'removed' : !active ? 'paused' : live ? 'working' : 'held';

/* What a page shows of an account's places, field by field: nothing an operator keeps for themselves. */
export async function ownAffiliate(userId: string): Promise<AffiliatePage> {
    // A creator enrolled under this account's email before it existed becomes its own here.
    await growthRepository.linkPendingAffiliates(userId);
    const { asOf, places } = await ownAffiliateRepository.ownPlaces(userId);
    return { asOf: asOf.toISOString(), places: places.map(placeView) };
}

/* Whether an account has that page to go to: for the menu of everybody signed in. */
export const isAffiliate = ownAffiliateRepository.hasPlace;

function placeView(place: Read): AffiliatePlace {
    const state = stateOf(place);
    const rates = new Map(place.people.map((person) => [person.id, person]));
    /* Whoever stands between the reader and this person, or the person themselves. */
    const directly = (person: Read['people'][number]) => {
        let at = person;
        while (at.parentId !== place.id) {
            const above = rates.get(at.parentId!);
            if (!above) break;
            at = above;
        }
        return at;
    };
    return {
        id: place.id,
        name: place.name,
        code: place.code,
        url: affiliateUrl(place.slug),
        percentOff: place.percentOff,
        duration: place.duration,
        durationMonths: place.durationMonths,
        hasDiscount: place.live && offeredDiscount(place) !== null,
        commissionBps: place.commissionBps,
        earns: place.earns,
        state,
        mayBringIn: place.mayBringIn,
        canAdd: state === 'working' && place.mayBringIn,
        addedBy: place.addedBy,
        earnings: earningsView(place.earnings),
        own: place.own,
        elsewhere: place.elsewhere,
        total: place.total,
        invitations: place.invitations.map((one) => ({
            id: one.id,
            email: one.email,
            code: one.code,
            commissionBps: one.commissionBps,
            keepBps: Math.max(0, place.commissionBps - one.commissionBps),
            mayBringIn: one.mayBringIn,
            expiresAt: one.expiresAt.toISOString(),
        })),
        people: place.people.map((person): AffiliatePerson => {
            const canChange = state === 'working' && person.parentId === place.id && !person.ended;
            const { right, pause } = person.operatorsChoice;
            return {
                id: person.id,
                parentId: person.parentId!,
                // The name may be there for an operator still, until nothing is owed.
                name: person.accountDeleted ? null : person.name,
                code: person.accountDeleted ? null : person.code,
                url: person.accountDeleted ? null : affiliateUrl(person.slug),
                commissionBps: person.commissionBps,
                earns: person.earns,
                keepBps: Math.max(0, place.commissionBps - directly(person).commissionBps),
                mayBringIn: person.mayBringIn,
                state: stateOf(person),
                canChange,
                canPause: canChange && (person.active || !pause),
                canLetAdd:
                    canChange &&
                    person.level < 3 &&
                    (person.mayBringIn || (place.mayBringIn && !right)),
                figures: person.figures,
            };
        }),
    };
}

/* Changes to one person by whoever is above them: a day's worth, a refused one not counted. */
const CHANGES_A_DAY = 10;
const DAY_MS = 24 * 60 * 60_000;
const bucketFor = (id: string) =>
    createHash('sha256').update(`billing:affiliate-changes:${id}`).digest();
/* All of a change's calls to Polar together: the browser gives up on it after 30 s. */
const POLAR_MS = 25_000;

/* What may ask Polar for a code is counted by who asks, also one that is refused. */
const TRIES_AN_HOUR = 20;
const HOUR_MS = 60 * 60_000;
export async function countTry(key: string) {
    const tries = createHash('sha256').update(`billing:affiliate-tries:${key}`).digest();
    if (!(await authRepository.consumeRateLimit(tries, TRIES_AN_HOUR, HOUR_MS)))
        throw new BillingError('Too many tries. Try again in an hour.', 429);
}

const gone = () => new BillingError('They’re not there any more.', 404);

/* A code for somebody below: as any other, and never one that looks like it is HushOS's own. */
export function readCode(raw: string) {
    const code = growthRepository.normalizeAffiliateCode(raw);
    if (!/^[A-Z0-9]{3,32}$/.test(code))
        throw new BillingError('A code is 3 to 32 letters and digits.');
    if (code.includes('HUSHOS')) throw new BillingError('A code can’t have HushOS in it.');
    return code;
}

/* One of these to somebody directly below the account's own place; anything else in `patch` is left out. */
export async function changePerson(userId: string, id: string, patch: AffiliatePersonPatch) {
    const { commissionBps, code, mayBringIn, active } = patch;
    const wanted = {
        commissionBps,
        code: code === undefined ? code : readCode(code),
        mayBringIn,
        active,
    };
    const change = async (by: growthRepository.ChangedBy) => {
        const done = await changeAffiliate(id, wanted, by);
        if (active !== undefined) await after(() => settleBranch(id));
        if (done) afterReply(after(() => tellOfChange(done)));
    };
    await counted(userId, id, change, { asksForCode: code !== undefined });
}

/*
 * Their code stops for good, those below them come under the account's place, and they go on
 * earning on customers they brought: only an operator ends that.
 */
export async function removePerson(userId: string, id: string) {
    await counted(userId, id, async (by) => {
        const { row, clearUp } = await endAffiliate(id, by);
        await after(clearUp);
        afterReply(
            after(async () => {
                const name = await nameOf(row.parentId);
                await tell([[row.userId, { kind: 'removed', name, code: row.code }]]);
            }),
        );
    });
}

/* The change is made, and counted: what follows it may fail, and nobody is told that it wasn't made. */
async function after(follows: () => Promise<unknown>) {
    try {
        await follows();
    } catch (error) {
        log.warn({
            message: 'What follows a change by the affiliate above was not done',
            failure: sanitizeFailure(error),
        });
    }
}

type Change = DistributiveOmit<AffiliateChangeMail, 'appOrigin'>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
const nameOf = async (id: string | null) =>
    (id && (await growthRepository.getAffiliate(id))?.name) || 'Somebody';

/*
 * What a change took from somebody is told to them, and to everybody below them whose commission it
 * lowered along and who still earns; what gives them something they see on their page.
 */
async function tellOfChange(
    done: NonNullable<Awaited<ReturnType<typeof growthRepository.updateAffiliate>>>,
) {
    const { was, lowered, commissionBps } = done;
    const mails: [string | null, Change][] = [];
    const name = await nameOf(done.parentId);
    if (commissionBps < was.commissionBps)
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
    if (was.active && !done.active)
        mails.push([done.userId, { kind: 'paused', name, code: done.code }]);
    await tell(mails);
}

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

async function counted(
    userId: string,
    id: string,
    change: (by: growthRepository.ChangedBy) => Promise<void>,
    { asksForCode = false } = {},
) {
    // Before anything else is looked at, so that whatever is wrong with the change, somebody else's
    // person and one that never was get one answer. Asked again under the tree's lock.
    if (!(await growthRepository.isAbove(userId, id))) throw gone();
    if (asksForCode) await countTry(`codes:${userId}`);
    const window = await authRepository.reserveRateLimit(bucketFor(id), CHANGES_A_DAY, DAY_MS);
    if (!window) throw new BillingError('That’s enough changes for today.', 429);
    try {
        await withPolarDeadline(POLAR_MS, () => change({ role: 'above', userId }));
    } catch (error) {
        await authRepository.releaseRateLimit(bucketFor(id), window);
        throw saidTo(error);
    }
}

/* What was in the way, for whoever is above: an operator's words name settings and people they don't have. */
export function saidTo(error: unknown) {
    const cause = error instanceof BillingError ? error.cause : error;
    const refused = (message: string) => new BillingError(message, 409, { cause: error });
    if (cause instanceof growthRepository.AffiliateBusyError)
        return refused('Somebody is changing this. Try again in a moment.');
    if (cause instanceof growthRepository.AffiliateRuleError) {
        switch (cause.rule) {
            case 'not-below':
            case 'ended':
                return gone();
            case 'above-rate':
                return refused(
                    cause.above
                        ? `You get ${cause.above.commissionBps / 100}%, so they can’t get more.`
                        : 'They can’t get more than you.',
                );
            case 'lowest-rate':
                return refused(
                    `They get at least ${growthRepository.LOWEST_COMMISSION_BPS / 100}%.`,
                );
            case 'last-level':
                return refused('Nobody can be added below them.');
            case 'no-right':
                return refused('You can’t add people yourself.');
            case 'operators-choice':
                return refused('HushOS turned this off. Write to us.');
            case 'taken':
                return refused('That code is taken.');
        }
    }
    if (error instanceof BillingError) {
        // The provider's no, or none at all: what an operator would be told goes to the log.
        log.warn({
            message: 'A change by the affiliate above was not made',
            failure: sanitizeFailure(error),
        });
        return new BillingError('That couldn’t be changed. Try again later.', 503, {
            cause: error,
        });
    }
    return error;
}
