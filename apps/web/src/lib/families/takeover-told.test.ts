import { renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';
import { useTakeoverTold } from './takeover-told';

/* The family's page beside its two answers: `at`, when each last arrived. `asks` counts what it asked again. */
const page = () => {
    let asks = 0;
    const ask = () => asks++;
    const first = { list: { at: 1 }, family: { at: 0 } };
    type Answers = Record<'list' | 'family', { at: number; readyAt?: string }>;
    const { rerender } = renderHook((answers: Answers) => useTakeoverTold({ ...answers, ask }), {
        initialProps: first as Answers,
    });
    return {
        shows: (list: [number, string?], family: [number, string?]) => {
            rerender({
                list: { at: list[0], readyAt: list[1] },
                family: { at: family[0], readyAt: family[1] },
            });
            return asks;
        },
    };
};

test('an answer of the family’s that comes late, with a take-over the list says has ended, is asked for again', () => {
    const { shows } = page();
    expect(shows([1], [0])).toBe(0);
    expect(shows([1], [2, 'day'])).toBe(1);
    expect(shows([1], [3])).toBe(1);
});

test('one that failed is asked for again with the next list, and two that go on differing are no loop', () => {
    const { shows } = page();
    expect(shows([2], [1])).toBe(0);
    expect(shows([3, 'day'], [1])).toBe(1);
    // It failed: nothing new arrived. Then it answered, and still differs.
    expect(shows([3, 'day'], [1])).toBe(1);
    expect(shows([3, 'day'], [4])).toBe(1);
    expect(shows([3, 'day'], [5])).toBe(1);
    expect(shows([6, 'day'], [5])).toBe(2);
    expect(shows([6, 'day'], [7, 'day'])).toBe(2);
});
