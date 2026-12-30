import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
    judgedCase,
    ringCase,
    versionCase,
    type JudgedCase,
    type RingCase,
    type VersionCase,
} from './past-testkit';

/* The same cases the core's twin reads (tests/past_cases.rs); each outcome is stated by hand in scripts/past-cases.ts. */
type Case<T> = T & { name: string; expected: unknown };
const { rings, judged, versions } = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/past-cases.json', import.meta.url),
        'utf8',
    ),
) as { rings: Case<RingCase>[]; judged: Case<JudgedCase>[]; versions: Case<VersionCase>[] };

const refused = { refused: true };

test.each(rings)('ring: $name', async ({ expected, ...input }) => {
    const made = ringCase(input);
    if (JSON.stringify(expected) === JSON.stringify(refused))
        return expect(made).rejects.toThrow(/^Invalid |^This file was stored in a way /);
    expect(await made).toEqual(expected);
});

test.each(judged)('judged: $name', async ({ expected, ...input }) => {
    expect(await judgedCase(input)).toEqual(expected);
});

test.each(versions)('read: $name', async ({ expected, ...input }) => {
    expect(await versionCase(input)).toEqual(expected);
});
