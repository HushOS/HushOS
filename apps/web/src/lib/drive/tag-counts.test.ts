import { describe, expect, test } from 'vitest';

import { removalCount } from '@/lib/drive/tag-counts';

/* Manage tags' removal question: a count from rows still settling is no final word. */
describe('what removing a tag says it takes off', () => {
    test('says the count is so far while rows still wait for their checks', () => {
        expect(removalCount(0, true)).toBe('every item that has it (0 found so far)');
    });
    test('says the count itself once every row is settled', () => {
        expect(removalCount(1, false)).toBe('1 item');
        expect(removalCount(3, false)).toBe('3 items');
    });
});
