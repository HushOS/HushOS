import type { PhraseReading } from '@hushos/crypto';
import { type SyntheticEvent, useEffect, useMemo, useState } from 'react';
import { WORDS, wordsOf } from '@/lib/account/recovery-kit';
import { authClient } from '@/lib/auth/auth-client';

/*
 * A recovery phrase as someone types it: how many of its words are recovery words, and what to say
 * about the rest, in the phones' words (HushOSKit's TypedPhrase). The list is in the worker, which
 * answers by place; nothing typed is kept or sent.
 */

/* A run of letters someone pasted is not a line of text to fill the page with. */
const short = (word: string) => (word.length > 20 ? `${word.slice(0, 20)}…` : word);

/* "3 and 13", "3, 13 and 20", "1, 2, 3 and 9 more". */
const numbers = (places: number[]) =>
    places.length <= 4
        ? `${places.slice(0, -1).join(', ')} and ${places.at(-1)}`
        : `${places.slice(0, 3).join(', ')} and ${places.length - 3} more`;

/* Which word the cursor is in or at the end of: -1 when in none, or when nobody is typing. */
function wordAt(text: string, cursor: number | null) {
    if (cursor === null) return -1;
    const before = text.slice(0, cursor);
    if (/\S$/.test(before)) return wordsOf(before).length - 1;
    return /^\S/.test(text.slice(cursor)) ? wordsOf(before).length : -1;
}

/* What is wrong already, while typing; empty when nothing is. `at`: the word being typed, which may yet become one. */
function problem(words: string[], reading: PhraseReading, at: number) {
    const unfinished = (place: number) => place === at && Boolean(reading.words[place]?.begins);
    const wrong = words.flatMap((_, place) =>
        reading.words[place]?.known || unfinished(place) ? [] : [place],
    );
    if (wrong.length === 1)
        return `Word ${wrong[0]! + 1}, “${short(words[wrong[0]!]!)}”, isn’t a recovery word.`;
    if (wrong.length > 1)
        return `Words ${numbers(wrong.map((place) => place + 1))} aren’t recovery words.`;
    if (words.length > WORDS) return `Too many words. A recovery phrase has ${WORDS}.`;
    if (words.length < WORDS || reading.valid || unfinished(at)) return '';
    return 'One word is wrong or out of order. Check them against your kit.';
}

/* Why these words can't be used, once the button is pressed; empty when they can. */
function refusal(words: string[], reading: PhraseReading) {
    const missing = WORDS - words.length;
    return (
        problem(words, reading, -1) ||
        (missing > 0 ? `${missing} ${missing === 1 ? 'word' : 'words'} missing.` : '')
    );
}

export function useTypedPhrase(text: string) {
    const words = useMemo(() => wordsOf(text), [text]);
    const [read, setRead] = useState<{ words: string[]; reading: PhraseReading } | null>(null);
    const [cursor, setCursor] = useState<number | null>(null);
    useEffect(() => {
        if (words.length === 0) return undefined;
        let newest = true;
        authClient.readPhrase(words).then(
            (reading) => newest && setRead({ words, reading }),
            // No answer: nothing is said of the words here, and using them says what is wrong.
            () => {},
        );
        return () => {
            newest = false;
        };
    }, [words]);
    // An answer about the words as they were a moment ago keeps its count, and says nothing more.
    const reading = read?.words === words ? read.reading : null;
    return {
        /* How many recovery words there are so far: a misspelt one isn't one. */
        known:
            words.length === 0 ? 0 : (read?.reading.words.filter((word) => word.known).length ?? 0),
        /* 24 recovery words in an order that can be a phrase: only then are they called right. */
        valid: reading?.valid ?? false,
        problem: reading ? problem(words, reading, wordAt(text, cursor)) : '',
        refusal: words.length === 0 || reading ? refusal(words, reading ?? NOTHING) : '',
        /* The same, for a button pressed before the worker has answered. */
        refuse: async () =>
            refusal(
                words,
                reading ?? (words.length ? await authClient.readPhrase(words) : NOTHING),
            ),
        /* For the box: where someone is typing in it. */
        box: {
            onSelect: (event: SyntheticEvent<HTMLTextAreaElement>) =>
                setCursor(event.currentTarget.selectionEnd),
            onBlur: () => setCursor(null),
        },
    };
}
const NOTHING: PhraseReading = { words: [], valid: false };
