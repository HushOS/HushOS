// @vitest-environment node
import { expect, test } from 'vitest';
import { beginAt, NOTHING_PICKED, rangeTo, setAll, toggle, type Order } from './range-selection';

/* A list by its letters. */
const list = (letters: string): Order => ({
    count: letters.length,
    idAt: (index) => letters[index]!,
    indexOf: (id) => letters.indexOf(id),
});
const TEN = list('abcdefghij');
const word = ({ picked }: { picked: ReadonlySet<string> }) => [...picked].sort().join('');

test('a drag picks what it passes, lets it go on its way back, and turns past where it began', () => {
    let now = beginAt(NOTHING_PICKED, 'd');
    const seen = ['d', 'g', 'e', 'd', 'b', 'c'].map((id) => word((now = rangeTo(now, id, TEN))));
    expect(seen).toEqual(['d', 'defg', 'de', 'd', 'bcd', 'cd']);
});

test('what was picked before a drag stays as it was, also where the drag passed over it and went back', () => {
    let now = ['b', 'f', 'j'].reduce(toggle, NOTHING_PICKED);
    now = beginAt(now, 'e');
    expect(word((now = rangeTo(now, 'h', TEN)))).toBe('befghj');
    expect(word((now = rangeTo(now, 'e', TEN)))).toBe('befj');
    // The next one begins beside all of that.
    now = rangeTo(beginAt(now, 'a'), 'b', TEN);
    expect(word(rangeTo(now, 'a', TEN))).toBe('abefj');
});

test('what arrives or leaves meanwhile moves neither the range’s beginning nor what was picked', () => {
    let now = rangeTo(beginAt(toggle(NOTHING_PICKED, 'h'), 'c'), 'e', TEN);
    // Another month above, one of the range gone, and one more inside it.
    const later = list('xyzabcdnfghij');
    expect(word((now = rangeTo(now, 'f', later)))).toBe('cdfhn');
    expect(word((now = rangeTo(now, 'c', later)))).toBe('ch');
    expect(word(rangeTo(now, 'z', later))).toBe('abchz');
});

test('a range runs from the last one pressed, added or taken out; with none, or one that is gone, from itself', () => {
    let now = ['b', 'd'].reduce(toggle, NOTHING_PICKED);
    expect(word((now = rangeTo(now, 'f', TEN)))).toBe('bdef');
    now = toggle(now, 'e');
    expect(word(now)).toBe('bdf');
    expect(word(rangeTo(now, 'h', TEN))).toBe('bdefgh');
    expect(word(rangeTo(NOTHING_PICKED, 'c', TEN))).toBe('c');
    const without = list('abcdfghij');
    expect(word((now = rangeTo(now, 'i', without)))).toBe('bdfi');
    expect(word(rangeTo(now, 'g', without))).toBe('bdfghi');
    // Nowhere to run to: as it was.
    expect(rangeTo(now, 'z', TEN)).toBe(now);
});

test('a month taken in or let go leaves the rest, and a range after it still begins where one was pressed', () => {
    let now = setAll(toggle(NOTHING_PICKED, 'b'), 'efg', true);
    expect(word(now)).toBe('befg');
    expect(word((now = rangeTo(now, 'd', TEN)))).toBe('bcdefg');
    expect(word((now = setAll(now, 'def', false)))).toBe('bcg');
    expect(word(rangeTo(now, 'a', TEN))).toBe('abcg');
});
