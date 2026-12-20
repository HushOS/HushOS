import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { madeWith, nothingMade, type Made, type MadeItem } from './made';

/* The same cases the core reads (crates/hushos-core/tests/made_cases.rs), their digests from neither. */
const { cases } = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/made-cases.json', import.meta.url),
        'utf8',
    ),
) as { cases: { name: string; items: MadeItem[]; made: Made }[] };

test.each(cases)('$name', ({ items, made }) => {
    expect(items.reduce(madeWith, nothingMade(made.key))).toEqual(made);
});

test('what changed since gives another digest, and the order things were made in doesn’t', () => {
    const digest = (name: string) => cases.find((entry) => entry.name === name)!.made.digest;
    const tree = digest('a tree');
    expect(digest('the same tree in another order')).toBe(tree);
    const others = cases.filter(({ name }) => name.endsWith('another tree'));
    expect(others).toHaveLength(4);
    expect(new Set([tree, ...others.map(({ made }) => made.digest)]).size).toBe(5);
    expect(digest('the same tree under another key')).not.toBe(tree);
});

/*
 * What an editor of a shared folder would do with an unkeyed digest: 320 of the run's files, each as
 * it is or renamed (both lines they can compute), are enough for a subset of renames whose XOR is any
 * difference they like, so the folder adds up with someone else's file in it. Solved here as they
 * would, over GF(2), with every id but not the run's key.
 */
test('someone who can read every id can’t make a folder with another file in it add up', () => {
    const id = (n: number) => `0a1b2c3d-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
    const files = Array.from({ length: 320 }, (_, n) => ({
        id: id(n),
        parentId: id(0xf0000),
        metadataVersion: 1,
        versionId: id(0x10000 + n),
    }));
    const victim = { ...files[0]!, id: id(0xaaaaa), versionId: id(0xbbbbb) };
    /* The folder with the victim in place of one file, and the renames that would hide it under `guess`. */
    function forged(guess: string): MadeItem[] {
        const bits = (item: MadeItem) => BigInt(`0x${madeWith(nothingMade(guess), item).digest}`);
        const renamed = (item: MadeItem) => ({ ...item, metadataVersion: 2 });
        const kept = files.slice(1);
        let want = bits(files[0]!) ^ bits(victim);
        const basis: { value: bigint; from: bigint }[] = [];
        kept.forEach((item, n) => {
            let value = bits(item) ^ bits(renamed(item));
            let from = 1n << BigInt(n);
            for (const row of basis)
                if ((value ^ row.value) < value) {
                    value ^= row.value;
                    from ^= row.from;
                }
            if (value) basis.push({ value, from });
            basis.sort((a, b) => (a.value < b.value ? 1 : -1));
        });
        let chosen = 0n;
        for (const row of basis)
            if ((want ^ row.value) < want) {
                want ^= row.value;
                chosen ^= row.from;
            }
        expect(want).toBe(0n);
        return [
            victim,
            ...kept.map((item, n) => ((chosen >> BigInt(n)) & 1n ? renamed(item) : item)),
        ];
    }
    const made = files.reduce(madeWith, nothingMade());
    const as = (key: string, items: MadeItem[]) => items.reduce(madeWith, nothingMade(key));
    // The forgery works wherever the key is known: it is the key alone that stops it.
    expect(as(made.key, forged(made.key))).toEqual(made);
    expect(as(made.key, forged('00'.repeat(32))).digest).not.toBe(made.digest);
    expect(nothingMade().key).not.toBe(nothingMade().key);
});
