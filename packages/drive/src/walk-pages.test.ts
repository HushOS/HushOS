import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { updateFinishes } from './walk-pages';

/* The shared cases (crates/hushos-core/fixtures/update-finishes-cases.json), which the phones read too. */
type Case = {
    name: string;
    left: { id: string; parentId: string | null; changeSeq: number }[];
    unsupported: Record<string, number>;
    update: boolean;
};
const { cases } = JSON.parse(
    readFileSync(
        new URL('../../../crates/hushos-core/fixtures/update-finishes-cases.json', import.meta.url),
        'utf8',
    ),
) as { cases: Case[] };

test.each(cases)('an update finishes it: $name', ({ left, unsupported, update }) => {
    expect(updateFinishes(left, new Map(Object.entries(unsupported)))).toBe(update);
});
