#!/usr/bin/env bun
/*
 * Fails when a browser test was skipped in every job of a CI run, or a spec file ran in none: a
 * skip is green, so three family specs once ran nowhere for weeks. ci.yml runs it after the browser
 * suites, on the record each of their jobs leaves (e2e/timing-reporter.ts):
 *
 *   bun scripts/e2e-ran.ts <folder of records>
 *
 * What CI can't run is named: the specs taken on demand (ON_DEMAND in e2e/areas.ts).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ON_DEMAND, SPECS } from '../e2e/areas';
import type { Recorded } from '../e2e/timing-reporter';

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
const allowed = (name: string) => onDemand.some((part) => isIn(name, part));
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
