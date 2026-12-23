import { checkName } from '@hushos/crypto/drive';
import { expect, test } from 'vitest';
import { copyNames, nextName } from '@/lib/drive/free-name';

/* A name that is taken gets a number in it, and is still one an item may have, or its file never lands. */
test.each([
    ['a long name', `${'é'.repeat(251)}.jpg`, `${'é'.repeat(247)} (2).jpg`],
    ['one of emoji', `${'🏝'.repeat(251)}.jpg`, `${'🏝'.repeat(247)} (2).jpg`],
    ['one that is all ending', `a.${'b'.repeat(253)}`, `a.${'b'.repeat(249)} (2)`],
    ['a short one', 'Lease.pdf', 'Lease (2).pdf'],
])('%s that is taken', (_what, name, next) => {
    expect(nextName(name, new Set([name.toUpperCase()]))).toBe(next);
    expect(checkName(next)).toBe(next);
    expect(checkName(copyNames([name], [name])[0]!)).toContain('(copy)');
});

test('copies of a picture and its video keep one name between them, whatever is there already', () => {
    const copies = (names: string[], ...taken: string[]) => copyNames(names, new Set(taken));
    const pair = ['IMG_1.HEIC', 'IMG_1.MOV'];
    expect(copies(pair)).toEqual(pair);
    // A copy of the picture alone came before.
    expect(copies(pair, ...pair, 'img_1 (copy).heic')).toEqual([
        'IMG_1 (copy 2).HEIC',
        'IMG_1 (copy 2).MOV',
    ]);
    expect(copies(pair, 'IMG_1.HEIC')).toEqual(['IMG_1 (copy).HEIC', 'IMG_1 (copy).MOV']);
    // Two pictures of one name, the second with its video; and one that has nothing to do with them.
    expect(copies(['IMG_1.HEIC', ...pair, 'Lease.pdf'], 'Lease.doc')).toEqual([
        'IMG_1.HEIC',
        'IMG_1 (copy).HEIC',
        'IMG_1 (copy).MOV',
        'Lease.pdf',
    ]);
});

// All of a large folder selected and copied beside itself: done while the page waits, so gone through once.
test('thousands are named without a wait, also where each has copies already', () => {
    const pairs = Array.from({ length: 5_000 }, (_, n) => [`IMG_${n}.HEIC`, `IMG_${n}.MOV`]).flat();
    const once = copyNames(pairs, pairs);
    expect(copyNames(pairs, [...pairs, ...once]).at(-1)).toBe('IMG_4999 (copy 2).MOV');
    const same = Array.from({ length: 20_000 }, () => 'Scan.pdf');
    expect(copyNames(same, ['Scan.pdf']).at(-1)).toBe('Scan (copy 20000).pdf');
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
