import { expect, test } from 'vitest';
import { answerSince } from './fresh';

/*
 * The Replace question deletes for good on what these answers say, so one kept from before it was
 * asked must never pass for "nobody else has it", whatever the query is doing now.
 */

const ASKED = 1_000;
const query = (over: Partial<Parameters<typeof answerSince>[0]>) => ({
    data: [] as unknown,
    dataUpdatedAt: ASKED,
    fetchStatus: 'idle',
    isError: false,
    ...over,
});

test('an answer from before the question never counts', () => {
    const before = { dataUpdatedAt: ASKED - 1 };
    expect(answerSince(query(before), ASKED)).toBe('missing');
    // On its way again, or waiting offline for a connection that may never come.
    expect(answerSince(query({ ...before, fetchStatus: 'fetching' }), ASKED)).toBe('loading');
    expect(answerSince(query({ ...before, fetchStatus: 'paused' }), ASKED)).toBe('missing');
});

test('one from since does, also while it is asked for again', () => {
    expect(answerSince(query({}), ASKED)).toBe('answered');
    expect(answerSince(query({ fetchStatus: 'fetching' }), ASKED)).toBe('answered');
});

test('a failed one is missing, with whatever it kept', () => {
    expect(answerSince(query({ isError: true }), ASKED)).toBe('missing');
    expect(answerSince(query({ data: undefined, dataUpdatedAt: 0 }), 0)).toBe('missing');
});
