import { describe, expect, test } from 'vitest';
import { GroupApiError } from './api';
import { errorCopy, refusalCopy } from './copy';

describe('a place an admission could not have', () => {
    test('while the bank holds an upgrade, says the plan change comes first, not another place', () => {
        const line = refusalCopy('seats', { reason: 'upgrade-waiting' }, { family: 'Lindqvist' });
        expect(line).toBe('Confirm the plan change with your bank first.');
        expect(line).not.toMatch(/another place/);
    });
});

describe('a request the client gave up on', () => {
    test('is said in the app’s words, never the browser’s', () => {
        // Chromium's AbortSignal.timeout, then Safari's and Firefox's, then one whose name alone says it.
        const timedOut = [
            new DOMException('signal timed out', 'TimeoutError'),
            new Error('The operation timed out.'),
            Object.assign(new Error('Request aborted'), { name: 'TimeoutError' }),
        ];
        for (const error of timedOut)
            expect(errorCopy(error)).toBe('HushOS’s server took too long to answer.');
        // Anything else the worker or the server said is still said as it was.
        expect(errorCopy(new Error('Open the family’s folders first, then try again.'))).toBe(
            'Open the family’s folders first, then try again.',
        );
    });
});

describe('a limit the server held', () => {
    test('is said with the server’s own wait: a day’s limit is never "a minute"', () => {
        const said = 'That address has had several invitations today. Please try again tomorrow.';
        expect(errorCopy(new GroupApiError(said, 429, 'rate-limited', null))).toBe(said);
        expect(errorCopy(new GroupApiError('', 429, 'rate-limited', null))).toBe(
            'Too many tries. Try again later.',
        );
    });
});

describe('creating a family while waiting to join one', () => {
    test('names the family they wait to join, never as one they’re already in', () => {
        const waiting = new GroupApiError('', 409, 'in-family', {
            reason: 'waiting',
            family: { groupId: 'g1', name: 'Ortega family' },
        });
        expect(errorCopy(waiting)).toBe(
            'You’re joining Ortega family already. Decline that invitation to create your own.',
        );
        const unnamed = new GroupApiError('', 409, 'in-family', { reason: 'waiting' });
        expect(errorCopy(unnamed)).toBe(
            'You’re joining a family already. Decline that invitation to create your own.',
        );
    });
});

describe('a payer’s leave or removal while a change to the plan is under way', () => {
    test('says to try again in a moment, not to reload', () => {
        const busy = new GroupApiError('Another change…', 409, 'busy', undefined);
        expect(errorCopy(busy, { family: 'The Lindqvists' })).toBe(
            'This plan is already changing. Try again in a moment.',
        );
    });
});
