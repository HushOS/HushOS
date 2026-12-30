import type { AffiliateInput, AffiliateView } from '@hushos/billing/api';

/*
 * The affiliate dialog's fields as typed. Numbers stay text while someone
 * edits them, so an emptied field is empty rather than 0, and are read once,
 * on blur and on save. The server checks the same ranges again.
 */
export type AffiliateDraft = {
    name: string;
    slug: string;
    code: string;
    percentOff: string;
    duration: AffiliateInput['duration'];
    durationMonths: string;
    commission: string;
    mayBringIn: boolean;
    userEmail: string;
    notes: string;
};

export type DraftField = 'percentOff' | 'commission' | 'durationMonths' | 'userEmail';

export const emptyDraft: AffiliateDraft = {
    name: '',
    slug: '',
    code: '',
    percentOff: '20',
    duration: 'forever',
    durationMonths: '3',
    commission: '20',
    mayBringIn: false,
    userEmail: '',
    notes: '',
};

/* Basis points as the percentage an operator types: 2000 is "20", 1250 is "12.5". */
export function percentText(bps: number) {
    const whole = Math.trunc(bps / 100);
    const cents = String(bps % 100)
        .padStart(2, '0')
        .replace(/0+$/, '');
    return cents ? `${whole}.${cents}` : String(whole);
}

/*
 * Somebody new below another one: the discount of whoever is at the top there, and no rate yet,
 * since what it leaves the one above is for the operator to say.
 */
export const draftBelow = (top: AffiliateView): AffiliateDraft => ({
    ...emptyDraft,
    percentOff: String(top.percentOff),
    duration: top.duration,
    durationMonths: String(top.durationMonths ?? 3),
    commission: '',
});

export function draftFrom(affiliate: AffiliateView): AffiliateDraft {
    return {
        name: affiliate.name,
        slug: affiliate.slug,
        code: affiliate.code,
        percentOff: String(affiliate.percentOff),
        duration: affiliate.duration,
        durationMonths: String(affiliate.durationMonths ?? 3),
        commission: percentText(affiliate.commissionBps),
        mayBringIn: affiliate.mayBringIn,
        // Leaving the account empty keeps the one linked; an email replaces it.
        userEmail: '',
        notes: affiliate.notes ?? '',
    };
}

/* A whole number in a range, digits only: no sign, exponent or blank read as 0. */
function whole(text: string, min: number, max: number) {
    const trimmed = text.trim();
    if (!/^\d{1,4}$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return value >= min && value <= max ? value : null;
}

/*
 * A percentage with up to two decimals, as basis points, worked out on the
 * digits so 0.29 is 29 exactly. A comma is a decimal point too.
 */
export function basisPoints(text: string) {
    const trimmed = text.trim();
    const match = /^(\d{1,3})?(?:[.,](\d{0,2}))?$/.exec(trimmed);
    if (!match || !/\d/.test(trimmed)) return null;
    const bps = Number(match[1] ?? 0) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
    return bps <= 10_000 ? bps : null;
}

/* The form, not the address: the server applies the sign-up rule. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MESSAGES: Record<DraftField, string> = {
    percentOff: 'Enter a whole number from 1 to 100.',
    commission: 'Enter a percentage from 0 to 100, with up to two decimals.',
    durationMonths: 'Enter a whole number of months from 1 to 36.',
    userEmail: 'Enter an email address, or leave this empty.',
};

export type ReadInput = AffiliateInput & { mayBringIn: boolean };
export type DraftReading =
    | { ok: true; input: ReadInput; errors: Partial<Record<DraftField, string>> }
    | { ok: false; input: null; errors: Partial<Record<DraftField, string>> };

/* Each field by itself: a number that can't be read is null, optionals are trimmed to null. */
const valuesOf = (draft: AffiliateDraft) => ({
    name: draft.name,
    slug: draft.slug,
    code: draft.code,
    percentOff: whole(draft.percentOff, 1, 100),
    duration: draft.duration,
    // Months only for a repeating discount.
    durationMonths: draft.duration === 'repeating' ? whole(draft.durationMonths, 1, 36) : null,
    commissionBps: basisPoints(draft.commission),
    mayBringIn: draft.mayBringIn,
    userEmail: draft.userEmail.trim() || null,
    notes: draft.notes.trim() || null,
});

/* What the server wants, or what is wrong with it. */
export function readDraft(draft: AffiliateDraft): DraftReading {
    const values = valuesOf(draft);
    const { percentOff, commissionBps, durationMonths, userEmail } = values;
    const repeating = draft.duration === 'repeating';
    const errors: Partial<Record<DraftField, string>> = {};
    if (percentOff === null) errors.percentOff = MESSAGES.percentOff;
    if (commissionBps === null) errors.commission = MESSAGES.commission;
    if (repeating && durationMonths === null) errors.durationMonths = MESSAGES.durationMonths;
    if (userEmail && !EMAIL.test(userEmail)) errors.userEmail = MESSAGES.userEmail;
    if (percentOff === null || commissionBps === null || Object.keys(errors).length > 0)
        return { ok: false, input: null, errors };
    return { ok: true, errors, input: { ...values, percentOff, commissionBps } };
}

/*
 * What of a form was changed since it was opened, and nothing else: the rest may have been changed
 * by another operator meanwhile, and sending it again would undo that. How long a discount lasts is
 * one thing, its months included. The account field starts empty, which means "keep the linked
 * account"; the server reads a null email as "unlink", so none is sent. Each field is compared by
 * itself: a form for somebody new opens without a rate, and its discount is still the one it had.
 */
export function editPatch(input: ReadInput, opened: AffiliateDraft): Partial<ReadInput> {
    const before = valuesOf(opened);
    const changed = Object.entries(input).filter(
        ([key, value]) => value !== before[key as keyof ReadInput],
    );
    const patch: Partial<ReadInput> = Object.fromEntries(changed);
    if ('duration' in patch || 'durationMonths' in patch) {
        patch.duration = input.duration;
        patch.durationMonths = input.durationMonths;
    }
    if (!patch.userEmail) delete patch.userEmail;
    return patch;
}
