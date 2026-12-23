import { checkName } from '@hushos/crypto/drive';
import { expect, test } from 'vitest';
import cases from '../../../../../crates/hushos-core/fixtures/free-name-cases.json';
import { copyNames, freeNames, nextName } from '@/lib/drive/free-name';

// What the phones name copies and second uploads is held to the same (crates/hushos-core/src/drive/free_name.rs).
test.each(cases.copies)('copies: $name', ({ names, taken, given }) => {
    expect(copyNames(names, new Set(taken))).toEqual(given);
    for (const name of given) expect(checkName(name)).toBe(name);
});
test.each(cases.next)('beside another: $name', ({ one, taken, given }) => {
    expect(nextName(one, new Set(taken))).toBe(given);
    expect(checkName(given)).toBe(given);
});
test.each(cases.each)('one after another: $name', ({ names, taken, later, given }) => {
    const free = freeNames(taken);
    const first = free.next(names[0]!);
    for (const name of later) free.hold(name);
    expect([first, ...names.slice(1).map((name) => free.next(name))]).toEqual(given);
});

// All of a large folder selected and copied beside itself: done while the page waits, so gone through once.
test('thousands are named without a wait, also where each has copies already', () => {
    const pairs = Array.from({ length: 5_000 }, (_, n) => [`IMG_${n}.HEIC`, `IMG_${n}.MOV`]).flat();
    const once = copyNames(pairs, pairs);
    expect(copyNames(pairs, [...pairs, ...once]).at(-1)).toBe('IMG_4999 (copy 2).MOV');
    const same = Array.from({ length: 20_000 }, () => 'Scan.pdf');
    expect(copyNames(same, ['Scan.pdf']).at(-1)).toBe('Scan (copy 20000).pdf');
    const parts = Array.from({ length: 20_000 }, (_, n) => `Film.${n}`);
    expect(copyNames(parts, parts).at(-1)).toBe('Film (copy).19999');
    const free = freeNames(['Scan.pdf']);
    expect(same.map((name) => free.next(name)).at(-1)).toBe('Scan (20001).pdf');
});
