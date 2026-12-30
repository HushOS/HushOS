import type { AffiliateView } from '@hushos/billing/api';
import { describe, expect, test } from 'vitest';
import {
    draftBelow,
    draftFrom,
    editPatch,
    emptyDraft,
    readDraft,
    type AffiliateDraft,
} from './affiliate-form';
import { percentText } from '@/lib/billing/percent';

/*
 * The dialog used to read each number field with Number(value) as it changed,
 * so clearing a field saved 0 and erasing to retype was impossible. These
 * cases hold the fields as text and read them only when the form is checked.
 */

const draft = (patch: Partial<AffiliateDraft>): AffiliateDraft => ({
    ...emptyDraft,
    name: 'Ada',
    slug: 'ada',
    code: 'ADA20',
    ...patch,
});

describe('reading the affiliate form', () => {
    test('an emptied field is not 0: it is an error that blocks saving', () => {
        for (const field of ['percentOff', 'commission'] as const) {
            const reading = readDraft(draft({ [field]: '' }));
            expect(reading.ok).toBe(false);
            expect(reading.input).toBeNull();
            expect(reading.errors[field]).toBeTruthy();
        }
        const months = readDraft(draft({ duration: 'repeating', durationMonths: '  ' }));
        expect(months.ok).toBe(false);
        expect(months.errors.durationMonths).toBeTruthy();
    });

    test('what Number() would have taken is refused: signs, exponents, hex and fractions of a whole', () => {
        for (const text of ['-5', '+5', '1e1', '0x10', '2.5', '20%', 'twenty'])
            expect(readDraft(draft({ percentOff: text })).errors.percentOff).toBeTruthy();
        for (const text of ['-1', '1e1', '0x10', '12.345', '.', '1.2.3'])
            expect(readDraft(draft({ commission: text })).errors.commission).toBeTruthy();
    });

    test('the ranges are the server’s: 1 to 100 off, 0 to 100% commission, 1 to 36 months', () => {
        expect(readDraft(draft({ percentOff: '0' })).ok).toBe(false);
        expect(readDraft(draft({ percentOff: '101' })).ok).toBe(false);
        expect(readDraft(draft({ percentOff: '100' })).input?.percentOff).toBe(100);
        expect(readDraft(draft({ commission: '100.01' })).ok).toBe(false);
        expect(readDraft(draft({ commission: '0' })).input?.commissionBps).toBe(0);
        expect(readDraft(draft({ commission: '100' })).input?.commissionBps).toBe(10_000);
        expect(readDraft(draft({ duration: 'repeating', durationMonths: '0' })).ok).toBe(false);
        expect(readDraft(draft({ duration: 'repeating', durationMonths: '37' })).ok).toBe(false);
        expect(
            readDraft(draft({ duration: 'repeating', durationMonths: '36' })).input?.durationMonths,
        ).toBe(36);
    });

    test('a commission is read on its digits: 0.29 is 29 basis points, and a comma is a decimal point', () => {
        expect(readDraft(draft({ commission: '0.29' })).input?.commissionBps).toBe(29);
        expect(readDraft(draft({ commission: '12,5' })).input?.commissionBps).toBe(1250);
        expect(readDraft(draft({ commission: ' 12.25 ' })).input?.commissionBps).toBe(1225);
        expect(readDraft(draft({ commission: '.5' })).input?.commissionBps).toBe(50);
        expect(readDraft(draft({ commission: '5.' })).input?.commissionBps).toBe(500);
    });

    test('months count only for a discount that repeats; another duration ignores a bad months field', () => {
        const reading = readDraft(draft({ duration: 'forever', durationMonths: '' }));
        expect(reading.ok).toBe(true);
        expect(reading.input?.durationMonths).toBeNull();
    });

    test('an email is optional, trimmed, and refused only when it is not shaped like one', () => {
        expect(readDraft(draft({ userEmail: '   ' })).input?.userEmail).toBeNull();
        expect(readDraft(draft({ userEmail: ' new@hushos.test ' })).input?.userEmail).toBe(
            'new@hushos.test',
        );
        expect(readDraft(draft({ userEmail: 'not an email' })).errors.userEmail).toBeTruthy();
    });

    test('an affiliate as saved reads back to the same numbers', () => {
        const affiliate = {
            name: 'Ada',
            slug: 'ada',
            code: 'ADA20',
            percentOff: 15,
            duration: 'repeating',
            durationMonths: 6,
            commissionBps: 1225,
            notes: null,
        } as AffiliateView;
        expect(percentText(2000)).toBe('20');
        expect(percentText(1250)).toBe('12.5');
        expect(percentText(29)).toBe('0.29');
        expect(readDraft(draftFrom(affiliate)).input).toMatchObject({
            percentOff: 15,
            durationMonths: 6,
            commissionBps: 1225,
            userEmail: null,
            notes: null,
        });
    });

    test('an edit sends only what was changed in the form, or it would undo what another operator saved since it was opened', () => {
        const opened = draft({ duration: 'repeating', durationMonths: '6' });
        const patch = (changes: Partial<AffiliateDraft>) =>
            editPatch(readDraft({ ...opened, ...changes }).input!, opened);
        expect(patch({})).toEqual({});
        expect(patch({ notes: 'IBAN by mail' })).toEqual({ notes: 'IBAN by mail' });
        expect(patch({ commission: '15', mayBringIn: true })).toEqual({
            commissionBps: 1500,
            mayBringIn: true,
        });
        // How long the discount lasts is one thing: a kind without its months would be another.
        expect(patch({ durationMonths: '12' })).toEqual({
            duration: 'repeating',
            durationMonths: 12,
        });
        expect(patch({ duration: 'forever' })).toEqual({
            duration: 'forever',
            durationMonths: null,
        });
        // An empty account field keeps the linked account; a null email would unlink it.
        expect(patch({ userEmail: ' ' })).toEqual({});
        expect(patch({ userEmail: 'new@hushos.test' })).toEqual({ userEmail: 'new@hushos.test' });
    });

    test('somebody added below another one takes the top one’s discount as it is when saved, unless it was changed', () => {
        const top = { percentOff: 15, duration: 'repeating', durationMonths: 6 } as AffiliateView;
        const opened = draftBelow(top);
        const patch = (changes: Partial<AffiliateDraft>) =>
            editPatch(
                readDraft({ ...opened, name: 'Ben', commission: '10', ...changes }).input!,
                opened,
            );
        // The form opens without a rate; its discount is untouched all the same.
        expect(patch({})).toEqual({ name: 'Ben', commissionBps: 1000 });
        expect(patch({ percentOff: '25' })).toEqual({
            name: 'Ben',
            commissionBps: 1000,
            percentOff: 25,
        });
    });
});
