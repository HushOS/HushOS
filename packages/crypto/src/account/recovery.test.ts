import { describe, expect, test } from 'vitest';
import { createRecovery, openRecovery, readPhrase } from './recovery';

/*
 * What the reset page and the second step say of a phrase while it is typed: green only for words
 * the reset would take, and the word that is wrong named by its place. A phrase called right here
 * and refused there leaves someone locked out looking for a mistake the page said wasn't there.
 */

const USER = '11111111-1111-4111-8111-111111111111';
/* A fixed phrase, so that the word changed below is known to change it. */
const PHRASE =
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art'.split(
        ' ',
    );
const changed = (place: number, word: string, words = PHRASE) =>
    words.map((was, at) => (at === place ? word : was));

describe('a recovery phrase as it is typed', () => {
    test('a phrase HushOS made is right, and is the one that opens the account', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const made = await createRecovery(root, USER);
        const reading = readPhrase(made.phrase.split(' '));
        expect(reading.valid).toBe(true);
        expect(reading.words.filter((word) => word.known)).toHaveLength(24);
        expect((await openRecovery(made.phrase, USER, made.recovery)).accountKey).toEqual(root);
    });

    test('a misspelt word of letters alone is not a recovery word, and only its place says so', () => {
        const typed = changed(6, 'abandun');
        const reading = readPhrase(typed);
        expect(reading.valid).toBe(false);
        expect(reading.words.flatMap((word, place) => (word.known ? [] : [place]))).toEqual([6]);
        // The answer carries no word: it can't be logged or kept as part of the phrase.
        expect(JSON.stringify(reading)).not.toMatch(/aband/);
    });

    test('24 recovery words in an order that can’t be a phrase are not right', () => {
        const swapped = changed(0, 'art', changed(23, 'abandon'));
        const reading = readPhrase(swapped);
        expect(reading.words.every((word) => word.known)).toBe(true);
        expect(reading.valid).toBe(false);
    });

    test('a shorter phrase with a right checksum is not one of HushOS’s', () => {
        // Twelve words a wallet would take.
        expect(readPhrase([...PHRASE.slice(0, 11), 'about']).valid).toBe(false);
    });

    test('a word begun is told from one that can’t become a recovery word', () => {
        const [begun, never, whole] = readPhrase(['aban', 'abanx', 'act']).words;
        expect(begun).toEqual({ known: false, begins: true });
        expect(never).toEqual({ known: false, begins: false });
        // "act" is a word, and begins "action" too.
        expect(whole).toEqual({ known: true, begins: true });
    });
});
