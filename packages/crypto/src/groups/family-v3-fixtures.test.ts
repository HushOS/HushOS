import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
    EXPECTED,
    SEALS,
    fixtureHistory,
    fixturePeople,
    openFixture,
    type FamilyV3Fixture,
} from './family-v3-fixture-testkit';
import { encode } from '../primitives/keys';

const read = (path: string) =>
    JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as FamilyV3Fixture;

/* A list or a seal that holds in the language that made it alone shuts the family out of its folders. */
test.each([
    ['core', read('../__fixtures__/core-family-v3.json')],
    ['web', read('../../../../crates/hushos-core/fixtures/web-family-v3.json')],
])(
    'a family half on version 3 that the %s signed holds here, and its seals open',
    async (_, fixture) => {
        const people = await fixturePeople();
        const mine = await fixtureHistory(people);
        expect(fixture.rosters.map((at) => at.statement)).toEqual(
            mine.rosters.map((at) => encode(at.statement)),
        );
        expect(fixture.successions[0]!.statement).toBe(encode(mine.successions[0]!.statement));
        expect(fixture.seals.map(({ kind, list, from, to }) => ({ kind, list, from, to }))).toEqual(
            SEALS,
        );
        expect(await openFixture(fixture, people)).toEqual(EXPECTED);
    },
);
