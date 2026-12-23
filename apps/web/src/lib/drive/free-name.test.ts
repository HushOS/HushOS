import { checkName } from '@hushos/crypto/drive';
import { expect, test } from 'vitest';
import { copyName, nextName } from '@/lib/drive/free-name';

/* A name that is taken gets a number in it, and is still one an item may have, or its file never lands. */
test.each([
    ['a long name', `${'é'.repeat(251)}.jpg`, `${'é'.repeat(247)} (2).jpg`],
    ['one of emoji', `${'🏝'.repeat(251)}.jpg`, `${'🏝'.repeat(247)} (2).jpg`],
    ['one that is all ending', `a.${'b'.repeat(253)}`, `a.${'b'.repeat(249)} (2)`],
    ['a short one', 'Lease.pdf', 'Lease (2).pdf'],
])('%s that is taken', (_what, name, next) => {
    expect(nextName(name, new Set([name.toUpperCase()]))).toBe(next);
    expect(checkName(next)).toBe(next);
    expect(checkName(copyName(name, new Set([name])))).toContain('(copy)');
});

test('two long names cut to the same one still get two', () => {
    const [one, other] = ['a', 'b'].map((end) => `${'x'.repeat(250)}${end}.jpg`) as [
        string,
        string,
    ];
    const taken = new Set([one, other]);
    taken.add(nextName(one, taken));
    taken.add(nextName(other, taken));
    expect(taken.size).toBe(4);
});
