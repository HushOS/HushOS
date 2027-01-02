import { keyChangeWords } from '@/lib/families/key-change-words';
import { takeoverDay } from '@/lib/families/takeover-time';
import { GroupApiError, NO_ANSWER } from './api';
import type { GroupNotice } from './context';
import type { SendOutcome } from './outbox';

/*
 * What the families pages say when the server refuses something, when the
 * outbox gives an outcome other than "landed", and for the data layer's own
 * notices. One sentence or two, in the person's words: no codes, no
 * "roster", no "succession" (DESIGN.md, Content). Names come from the server
 * and are passed in; a family is named, a person by their first name.
 */

/* "Sam", "Sam and Ana", "Sam, Ana and Lee": names joined as the family page says them. */
export function namesInWords(names: readonly string[]) {
    if (names.length <= 1) return names[0] ?? '';
    return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export type CopyContext = {
    family?: string;
    /* The person the change was about, by first name. */
    person?: string;
    /* First names by user id, for codes whose data names people (left-due). */
    names?: Record<string, string>;
};

/* Why this person can't leave or step back yet: someone else must hold the role first. */
export const ORGANIZER_FIRST = 'Make someone else the organizer first.';
export const MANAGER_FIRST = 'Let someone else manage the family first.';

const list = (names: string[]) =>
    names.length <= 1
        ? (names[0] ?? 'someone')
        : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

function stringField(data: unknown, key: string) {
    const value =
        data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : undefined;
    return typeof value === 'string' ? value : null;
}

/* The caller's own family that an `in-family` refusal names, when it names one. */
export function familyField(data: unknown) {
    const family = (data as { family?: unknown } | null)?.family;
    const name = (family as { name?: unknown } | null)?.name;
    const groupId = (family as { groupId?: unknown } | null)?.groupId;
    return typeof name === 'string' && typeof groupId === 'string' ? { groupId, name } : null;
}

/*
 * The join page for someone already in a family (docs/families-shared-pool.md
 * 6.2): one family per account, so they leave theirs first. The invitation
 * keeps its date; it isn't spent by being opened.
 */
export function joinInFamilyCopy(yours: string, invitedTo: string, expiresAt: string) {
    const until = new Date(expiresAt).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'long',
    });
    return `You’re in ${yours}. Leave it first to join ${invitedTo}. This invitation stays open until ${until}.`;
}

/* Create a family, for someone waiting to join one (accepted, not let in yet). */
export const createWhileWaitingCopy = (family: string | null) =>
    `You’re joining ${family ?? 'a family'} already. Decline that invitation to create your own.`;

/* Create a family, for someone already in one. */
export const createInFamilyCopy = (yours: string) =>
    `You’re in ${yours}. Leave it before you create another.`;

function numberField(data: unknown, key: string) {
    const value = (data as Record<string, unknown> | null)?.[key];
    return typeof value === 'number' ? value : null;
}

/*
 * The departures a 409 left-due names (people who left, or whose account
 * went: removals are finished in their own call), as one state rather than a failure:
 * marking them left rotates every family folder, which the family folder
 * clients do (plan steps 6 and 7), so a change waits until a manager has.
 */
export function leftDueCopy(data: unknown, ctx: CopyContext = {}) {
    return `${leftWho(data, ctx)} left the family. A manager must finish that before anyone joins or roles change.`;
}

/* The people a left-due names, joined: "Sam", "Sam and Someone". */
export function leftWho(data: unknown, ctx: CopyContext = {}) {
    const ids = (data as { userIds?: unknown } | null)?.userIds;
    const names = Array.isArray(ids)
        ? ids
              .filter((id): id is string => typeof id === 'string')
              .map((id) => ctx.names?.[id] ?? 'Someone')
        : [];
    return list(names.length ? names : ['Someone']);
}

/* A refusal's sentence: a definite 4xx with a code. */
export function refusalCopy(
    /* A GroupErrorCode, or any code a newer server sends. */
    code: string,
    data: unknown,
    ctx: CopyContext = {},
): string {
    const family = ctx.family ?? 'this family';
    const person = ctx.person ?? 'They';
    switch (code) {
        case 'invalid':
            if (stringField(data, 'reason') === 'stand-in')
                return 'This server doesn’t offer this yet.';
            if (stringField(data, 'reason') === 'stand-in-managers')
                return 'Too many people manage this family.';
            return 'Couldn’t save that change. Reload and try again.';
        case 'succession-due':
            return 'A manager needs to finish an earlier change first. Try again later.';
        case 'left-due':
            return leftDueCopy(data, ctx);
        case 'members-changed':
            return `${family} changed while you were working on it. Try again.`;
        case 'stale':
            return `${family} changed while you were working on it. Try again.`;
        // The family's payer leaving or removed while a change to its plan holds the plan's claim.
        case 'busy':
            return 'This plan is already changing. Try again in a moment.';
        case 'seats': {
            // With billing on, the server says why no place could be had (docs/groups-design.md 3.5).
            switch (stringField(data, 'reason')) {
                case 'no-plan':
                    return `Choose a plan for ${ctx.family ?? 'this family'} before letting anyone in.`;
                case 'payer':
                    return `Every place in ${family} is taken. Ask the person who pays to add one.`;
                case 'cap':
                    return `The plan for ${family} allows no more members.`;
                case 'canceling':
                    return 'The plan is set to end, so nobody new can join. Resume it under Plan and storage first.';
                case 'declined':
                    return 'Your bank declined the charge. Nothing was charged and nobody was let in.';
                case 'confirm':
                    return 'Confirm the charge for another place with your bank, then let them in again.';
                case 'payment':
                    return 'The charge didn’t go through. Nobody was let in.';
                case 'busy':
                    return 'This plan is already changing. Try again in a moment.';
                case 'upgrade-waiting':
                    return 'Confirm the plan change with your bank first.';
                case 'changed':
                    return 'The charge went through, but the plan changed too. Refresh to see your places.';
            }
            const used = numberField(data, 'used');
            const limit = numberField(data, 'limit');
            return used !== null && limit !== null
                ? `Every place in ${family} is taken (${used} of ${limit}).`
                : `Every place in ${family} is taken.`;
        }
        case 'no-plan':
            // The invitee of a family whose plan lapsed, or a manager inviting or making a folder.
            return data && typeof data === 'object' && (data as { invitee?: unknown }).invitee
                ? `Nobody can join ${ctx.family ?? 'this family'} until it has a plan. Then this invitation works again.`
                : `Choose a plan for ${ctx.family ?? 'this family'} first, to invite people and make family folders.`;
        case 'in-family': {
            // Let them in: the newcomer's other family is never named to this one.
            if (stringField(data, 'reason') === 'newcomer')
                return 'They’ve joined another family. They can join yours once they leave it.';
            if (stringField(data, 'reason') === 'waiting')
                return createWhileWaitingCopy(familyField(data)?.name ?? null);
            const yours = familyField(data);
            return yours
                ? createInFamilyCopy(yours.name)
                : 'You’re in a family already. Leave it before you create another.';
        }
        case 'pool-full':
            // No figure: managers learn only that the newcomer's files are more than what's free.
            return 'Their files don’t fit in the family’s free space. Free up space or choose a bigger plan first.';
        case 'organizer':
            return ORGANIZER_FIRST;
        // The payer of a live plan can't leave or be removed until it is cancelled, under Plan and
        // storage on the family's page (through the billing portal). Removing them names them;
        // leaving doesn't.
        case 'payer':
            return ctx.person
                ? `${ctx.person} pays for the family’s plan. They must cancel it before you can remove them.`
                : `You pay for the family’s plan. Cancel it under Plan and storage first.`;
        case 'last-holder':
            return MANAGER_FIRST;
        case 'unsupported':
            return 'Reload the page to update HushOS, then try again.';
        case 'forbidden':
            return 'Only someone who manages the family can do that.';
        case 'email-mismatch':
            return 'This invitation is for another email address. Sign in with that one.';
        case 'not-member':
            return 'You’re not in this family any more.';
        case 'not-pending':
            return `${person} isn’t waiting to join any more.`;
        case 'held':
            return 'Another manager paused your changes for now.';
        case 'rotating':
        case 'epoch-stale':
        case 'root-moved':
        case 'document-stale':
            return 'A family folder is being updated. Try again in a moment.';
        case 'root-mid-rotation':
            return 'A family folder is stuck in a key change. Contact the server’s operator.';
        case 'not-rotating':
        case 'area-moved':
            return 'A family folder was just updated. Reload and try again.';
        case 'no-seal':
            return 'Another manager needs to open the family first. Try again later.';
        case 'area-limit': {
            const limit = numberField(data, 'limit');
            return limit !== null
                ? `A family can have at most ${limit} folders here.`
                : 'This family can’t have more folders here.';
        }
        case 'group-limit': {
            const limit = numberField(data, 'limit');
            return limit !== null
                ? `You can create at most ${limit} families on this server.`
                : 'You’ve created as many families as this server allows.';
        }
        case 'grants-due':
            return 'A folder isn’t ready for everyone yet. Try again in a moment.';
        case 'exists':
            return 'That address already has an open invitation.';
        case 'already-member':
            return 'That person is already in the family.';
        case 'gone':
            return 'This invitation is no longer open. Ask for a new one.';
        case 'files-waiting':
            return 'More files came in.';
        case 'too-large':
            return 'That change is too large for this server.';
        case 'rate-limited':
            return 'Too many tries. Try again later.';
        case 'unavailable':
            return 'Something went wrong. Try again in a moment.';
        default:
            return 'Couldn’t save that change. Reload and try again.';
    }
}

/*
 * What the stand-in is told when asking for the family or taking it over is refused (docs/groups-design.md
 * 3.7): `readyAt` is the server's word, the day shown in this browser's time zone. Null: nothing of its own.
 */
export function takeoverCopy(code: string, data: unknown): string | null {
    const readyAt = stringField(data, 'readyAt');
    const day = readyAt && !Number.isNaN(Date.parse(readyAt)) ? takeoverDay(readyAt) : null;
    switch (code) {
        case 'takeover-wait':
            return day && `Someone asked recently. You can ask from ${day}.`;
        case 'takeover-not-due':
            return day ? `You can take over from ${day}.` : 'The takeover has ended.';
        case 'held':
            return 'A manager paused your changes for now.';
        case 'forbidden':
            return 'You’re not the stand-in any more.';
        case 'unsupported':
            return 'This server doesn’t offer this yet.';
        default:
            return null;
    }
}

/* Any error from the families layer, worded: a coded refusal, no answer at all, or the worker's own sentence. */
export function errorCopy(error: unknown, ctx: CopyContext = {}) {
    if (error instanceof GroupApiError) {
        if (error.status === 0) return NO_ANSWER;
        if (error.status === 401 || error.code === 'signed-out')
            return 'You were signed out. Sign in again, then retry.';
        // The server knows which limit was met, and says when it ends if that is soon or tomorrow.
        if (error.code === 'rate-limited' && error.message) return error.message;
        if (error.code) return refusalCopy(error.code, error.data, ctx);
        if (error.status === 501) return 'Families aren’t available on this server.';
        return 'Something went wrong. Try again in a moment.';
    }
    // A request the client gave up on (lib/platform/api-client.ts, 30 s), in each browser's words:
    // "signal timed out" (Chromium), "The operation timed out." (Safari, Firefox). A DOMException,
    // which some runtimes don't count as an Error.
    const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
    if (
        name === 'TimeoutError' ||
        (typeof message === 'string' &&
            /^(signal timed out|the operation timed out)/i.test(message))
    )
        return 'HushOS’s server took too long to answer.';
    if (!(error instanceof Error) || !error.message) return 'Something went wrong. Try again.';
    // A request outside the groups client (the worker's, a sync's) that never reached the server
    // fails with the browser's own words, as isNetworkFailure in lib/drive/drive.ts reads them.
    if (/^(failed to fetch|load failed|networkerror\b)/i.test(error.message)) return NO_ANSWER;
    return keyChangeWords(error.message);
}

/*
 * What a roster call's outcome means for the person, or null when it landed.
 * `pending` is kept on this device and sent again: it is said as such, never
 * as a failure that lost the change.
 */
export function outcomeCopy(outcome: SendOutcome, ctx: CopyContext = {}): string | null {
    switch (outcome.status) {
        case 'landed':
            return null;
        case 'stale':
            return refusalCopy('stale', outcome.data, ctx);
        case 'membership-moved':
            return refusalCopy(outcome.code, outcome.data, ctx);
        case 'refused':
            return refusalCopy(outcome.code, outcome.data, ctx);
        case 'pending':
            return 'HushOS couldn’t reach the server. It sends this change when it can.';
        case 'awaiting-check':
            return 'This wasn’t sent. Start again.';
        case 'other-keys':
            return 'Their account changed, so this wasn’t sent. Let them in again.';
        case 'wiped':
            return 'You’re not in this family any more.';
    }
}

/* The data layer's notices, worded. Folder names are sealed, so a folder is "a family folder". */
export function noticeCopy(
    notice: GroupNotice,
    family = 'the family',
    person: (userId: string) => string | undefined = () => undefined,
    familyOf: (groupId: string) => string | undefined = () => undefined,
) {
    switch (notice.kind) {
        case 'foreign-listing': {
            // Nothing was trusted, so no alarm. A committed member list needs a manager's signature
            // and an honest server refuses this, so both had a part; no one is named, since which
            // manager it was isn't something this screen can say. The owner's name stays out of the
            // advice, so a forwarded notice says no more than it must about the person's families.
            const mine = notice.owner === null;
            const them = mine ? 'My files' : notice.count === 1 ? 'it' : 'them';
            return [
                // Your own files are in its title already.
                ...(mine
                    ? []
                    : [
                          `It names ${notice.count === 1 ? 'one' : notice.count} of the folders belonging to ${familyOf(notice.owner!) ?? 'another family'}.`,
                      ]),
                `HushOS ignored that, so nothing in ${them} changed.`,
                `Someone who manages, or managed, ${family} signed it. Tell its other members.`,
            ].join(' ');
        }
        case 'admission-dropped':
            return `${person(notice.userId) ?? 'Someone waiting to join'} wasn’t let in earlier. Let them in again.`;
        case 'record-reset':
            return `This device lost its saved check of ${family}, so HushOS checked it again.`;
        case 'changes-lost':
            return notice.count === 1
                ? `A change to ${family} was lost before it was sent. Make it again.`
                : `${notice.count} changes to ${family} were lost before they were sent. Make them again.`;
        case 'documents-cleared':
            return `A family folder’s ${notice.document === 'tags' ? 'tags' : 'settings'} couldn’t be opened during a key change, and are now empty.`;
    }
}

/* A notice's title, where it has one. */
export function noticeTitle(notice: GroupNotice, family = 'the family') {
    if (notice.kind !== 'foreign-listing') return null;
    // My files isn't a folder, and one family may name both: the titles differ.
    if (notice.owner === null) return `The member list of ${family} names your own files`;
    return notice.count === 1
        ? `The member list of ${family} names a folder that isn’t its own`
        : `The member list of ${family} names folders that aren’t its own`;
}
