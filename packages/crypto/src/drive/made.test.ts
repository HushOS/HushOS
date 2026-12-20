import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { madeWith, type Made, type MadeItem } from './made';

/* The same cases the core reads (crates/hushos-core/tests/made_cases.rs), their digests from neither. */
const { cases } = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/made-cases.json', import.meta.url),
        'utf8',
    ),
) as { cases: { name: string; items: MadeItem[]; made: Made }[] };

test.each(cases)('$name', ({ items, made }) => {
    expect(items.reduce<Made | undefined>(madeWith, undefined)).toEqual(made);
});

test('what changed since gives another digest, and the order things were made in doesn’t', () => {
    const digest = (name: string) => cases.find((entry) => entry.name === name)!.made.digest;
    const tree = digest('a tree');
    expect(digest('the same tree in another order')).toBe(tree);
    const others = cases.filter(({ name }) => name.endsWith('another tree'));
    expect(others).toHaveLength(4);
    expect(new Set([tree, ...others.map(({ made }) => made.digest)]).size).toBe(5);
});
