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

describe('a limit the server held', () => {
    test('is said with the server’s own wait: a day’s limit is never "a minute"', () => {
        const said = 'That address has had several invitations today. Please try again tomorrow.';
        expect(errorCopy(new GroupApiError(said, 429, 'rate-limited', null))).toBe(said);
        expect(errorCopy(new GroupApiError('', 429, 'rate-limited', null))).toBe(
            'Too many tries. Try again later.',
        );
    });
});
