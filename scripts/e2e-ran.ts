#!/usr/bin/env bun
/*
 * Fails when a browser test was skipped in every job of a CI run, or a spec file ran in none: a
 * skip is green, so three family specs once ran nowhere for weeks. ci.yml runs it after the browser
 * suites, on the record each of their jobs leaves (e2e/timing-reporter.ts):
 *
 *   bun scripts/e2e-ran.ts <folder of records>
 *
 * What CI can't run is named: the specs taken on demand (ON_DEMAND in e2e/areas.ts) and
 * NEEDS_PLANS below.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ON_DEMAND, SPECS } from '../e2e/areas';
import type { Recorded } from '../e2e/timing-reporter';

/* CI's servers sell no plans (BILLING_PROVIDER=none), and these need family plans to choose from. */
const NEEDS_PLANS = [
    'creating a family from Plans: where it stops',
    'creating a family from Plans: while the checkout opens, and back',
    'moving between My files and a family folder › a member moves a file from My files into a family folder and the meter doesn’t change',
    'one view for a family member, with one pool › Plans shows the family tiers beside the personal ones; one creates a family and goes to its checkout, and the meter then shows the pool',
    'one view for a family member, with one pool › a member joins: the manager sees each person’s own files rounded up, the member only their own, and leaving says what it does to their storage',
    'Pricing for someone waiting to join a family',
    'signing up for a family plan from the pricing page',
].map((name) => `families.spec.ts › ${name}`);

const folder = process.argv[2] ?? '';
const records = [...new Bun.Glob('**/*.json').scanSync(folder)];
if (records.length === 0) {
    console.error(`There is no record of a browser job in "${folder}".`);
    process.exit(1);
}

const files = new Set<string>();
const tests = new Map<string, Recorded>();
for (const record of records)
    for (const test of JSON.parse(readFileSync(join(folder, record), 'utf8')) as Recorded[]) {
        files.add(test.file);
        const key = `${test.file} › ${test.title}`;
        if (!tests.get(key)?.ran) tests.set(key, test);
    }

const onDemand = ON_DEMAND.map((spec) => `${spec}.spec.ts`);
const isIn = (name: string, part: string) => name === part || name.startsWith(`${part} › `);
const allowed = (name: string) => [...onDemand, ...NEEDS_PLANS].some((part) => isIn(name, part));
const missed = new Map([...tests].filter(([name, { ran }]) => !ran && !allowed(name)));
/* The whole file or block when none of it ran, so ten tests make one sentence. */
const widest = (name: string) => {
    const parts = name.split(' › ');
    return parts
        .map((_, index) => parts.slice(0, index + 1).join(' › '))
        .find((part) =>
            [...tests.keys()].every((other) => !isIn(other, part) || missed.has(other)),
        )!;
};
const problems = [
    ...SPECS.map((spec) => `${spec}.spec.ts`)
        .filter((file) => !files.has(file))
        .map((file) => `e2e/${file} is in no job of this run.`),
    ...NEEDS_PLANS.filter((part) => ![...tests.keys()].some((name) => isIn(name, part))).map(
        (part) => `scripts/e2e-ran.ts names e2e/${part}, which is gone.`,
    ),
    ...[
        ...new Map(
            [...missed].map(([name, { reason }]) => [widest(name), reason ? ` (“${reason}”)` : '']),
        ),
    ].map(([name, reason]) => `e2e/${name} was skipped in every job of this run${reason}.`),
];
for (const problem of problems) console.log(`::error title=A test that ran nowhere::${problem}`);
if (problems.length > 0) process.exit(1);
console.log(
    `${records.length} jobs, ${tests.size} tests: each ran in one of them, or is named as one CI can't run.`,
);
