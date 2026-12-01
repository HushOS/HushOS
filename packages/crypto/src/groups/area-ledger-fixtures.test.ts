import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
    opensAsMade,
    opensAsServed,
    readSteps,
    runSteps,
    type MadeDocument,
    type Made,
    type Served,
} from './area-ledger-testkit';
import core from '../__fixtures__/core-area-ledger.json';
import {
    readBack,
    rotationCases,
    shapesOf,
    walk,
    type Rotated,
    type StaleChild,
} from './rotation-testkit';
import type { RotateNodeInput } from './rotation-records';
import { servedRaceMessage } from '../trust/record-acceptance';
import {
    SPECS,
    mergeResult,
    openRow,
    run,
    says,
    type DeviceCase,
    type MergeCase,
    type Outcome,
    type StoreRow,
} from '../account/device-record-testkit';

/*
 * The core's run of the shared scenarios
 * (crates/hushos-core/examples/area_ledger_fixtures.rs): every step gives
 * here what it gave in the core, and every key envelope the core's ledger made
 * opens here to the key it says. The other direction is
 * crates/hushos-core/tests/area_ledger_fixtures.rs. The nodes the core
 * walked (`rotations`) read here as both twins declare, and walk here to the
 * same records. The core's chain records (`deviceRecords`) open here and reach
 * here what they reached in the core, its own records open as sealed and
 * nowhere else, and the merge cases give here what they gave there.
 * Regenerate both with
 * `bun run fixtures:groups` at the repository root.
 */

type Scenario = { name: string; steps: Record<string, unknown>[] };
const scenarios = (
    JSON.parse(
        readFileSync(
            new URL(
                '../../../../crates/hushos-core/fixtures/area-ledger-scenarios.json',
                import.meta.url,
            ),
            'utf8',
        ),
    ) as { scenarios: Scenario[] }
).scenarios;

describe('the core’s family write rules, step for step', () => {
    it('ran every scenario, serving its ledger previous-root envelopes too', () => {
        expect(core.scenarios.map((run) => run.name)).toEqual(scenarios.map((s) => s.name));
        const labels = core.scenarios.flatMap((run) => run.served.map((s) => s.label));
        expect(labels.filter((label) => label === 'previous-root').length).toBeGreaterThanOrEqual(
            5,
        );
    });

    for (const [index, scenario] of scenarios.entries())
        it(scenario.name, async () => {
            const theirs = core.scenarios[index]!;
            const ours = await runSteps(readSteps(scenario.steps)!);
            expect(ours.outcomes).toEqual(theirs.outcomes);
            // The tag lists the core sealed, opened here in their place: the same verdicts, step
            // for step (a list under a key the change replaced refused alike).
            const documents = (theirs as { documents?: MadeDocument[] }).documents ?? [];
            expect(documents.length).toBe(ours.documents.length);
            if (documents.length > 0) {
                const crossed = await runSteps(
                    readSteps(scenario.steps)!,
                    new Map(documents.map((at) => [at.step, at.envelope])),
                );
                expect(crossed.outcomes).toEqual(theirs.outcomes);
            }
            expect(theirs.made.length).toBe(ours.made.length);
            for (const made of theirs.made as Made[])
                expect(await opensAsMade(made), JSON.stringify(made)).toBe(true);
            // The envelopes the core served its ledger, option A's previous-root label included.
            for (const served of theirs.served as Served[])
                expect(await opensAsServed(served), JSON.stringify(served)).toBe(true);
        });
});

describe('the nodes the core walked, read here', () => {
    type Walked = {
        name: string;
        target: number;
        nodes: RotateNodeInput[];
        refused: string | null;
        stale: StaleChild | null;
        writes: unknown;
        rotated: Rotated[];
        served: Record<string, unknown>[][];
        expected: unknown[][];
        rekeyedInputs: unknown[];
    };
    const walked = (core as unknown as { rotations: Walked[] }).rotations;

    it('walked every case, the shared ones refused', async () => {
        const cases = await rotationCases();
        expect(walked.map((w) => w.name)).toEqual(cases.map((c) => c.name));
        expect(walked.flatMap((w) => w.rekeyedInputs).length).toBeGreaterThanOrEqual(10);
        expect(walked.filter((w) => w.refused).length).toBe(2);
    });

    it.each(walked.map((w, index) => [w.name, index] as const))('%s', async (_, index) => {
        const c = (await rotationCases())[index]!;
        const theirs = walked[index]!;
        if (c.refused) {
            // Both twins refuse the node, with exactly this message, and write nothing of it.
            expect(theirs.refused).toBe(c.refused);
            expect(theirs.rotated).toEqual([]);
            expect((await walk({ ...c, nodes: theirs.nodes })).refused).toBe(c.refused);
            return;
        }
        // What the core's walk wrote: the records each case says, re-keyed, re-sealed or dropped.
        expect(shapesOf(theirs.rotated)).toEqual(c.shapes);
        expect(theirs.writes ?? undefined).toEqual(c.writes);
        // Read here, on a fresh member's ledger, with the worker's own verdicts.
        const read = await readBack({ ...c, nodes: theirs.nodes }, theirs.rotated, theirs.served);
        expect(read.verdicts).toEqual(c.expected);
        expect(read.verdicts).toEqual(theirs.expected);
        if (c.key) expect(read.key).toBe(c.key);
        // And the core's nodes, walked by the worker, come out the same, with the same writes after.
        const again = await walk({ ...c, nodes: theirs.nodes, stale: theirs.stale ?? undefined });
        expect(shapesOf(again.rotated)).toEqual(c.shapes);
        expect(again.writes).toEqual(c.writes);
    });
});

describe('the chain records the core sealed, accepted here', () => {
    type Run = DeviceCase & { outcome: Outcome };
    const records = (
        core as unknown as {
            deviceRecords: {
                cases: Run[];
                stores: { envelope: string; rows: StoreRow[] };
                mergePins: { name: string; result: unknown }[];
                raceMessages: string[];
            };
        }
    ).deviceRecords;

    it('ran every case, two continuing the core’s cache without fetching from version 1', () => {
        expect(records.cases.map((c) => c.name)).toEqual(SPECS.map((spec) => spec.name));
        const continued = records.cases.filter(
            (c) => c.start > 0 && c.outcome.status === 'accepted' && !c.outcome.fromVersionOne,
        );
        expect(continued.map((c) => c.name)).toEqual([
            'continues-the-cache',
            'warm-record-at-the-committed-version',
        ]);
    });

    it.each(records.cases.map((c, index) => [c.name, index] as const))('%s', async (_, index) => {
        const theirs = records.cases[index]!;
        const { outcome } = await run(theirs);
        // As this twin declares the case, and exactly what the core reached on the same bytes.
        expect(says(outcome, SPECS[index]!.expected), JSON.stringify(outcome)).toBe(true);
        expect(outcome).toEqual(theirs.outcome);
    });

    it('opens the core’s own records as sealed and nowhere else', async () => {
        expect(records.stores.rows).toHaveLength(5);
        for (const row of records.stores.rows)
            expect(await openRow(records.stores.envelope, row), row.name).toEqual(row.value);
    });

    it('gives every merge case what it states and what the core gave', () => {
        const { cases } = JSON.parse(
            readFileSync(
                new URL(
                    '../../../../crates/hushos-core/fixtures/merge-pin-cases.json',
                    import.meta.url,
                ),
                'utf8',
            ),
        ) as { cases: MergeCase[] };
        expect(records.mergePins.map((m) => m.name)).toEqual(cases.map((c) => c.name));
        for (const [index, c] of cases.entries()) {
            const ours = mergeResult(c);
            expect(ours, c.name).toEqual(c.expected);
            expect(ours, c.name).toEqual(records.mergePins[index]!.result);
        }
    });

    it('says the core’s words after three overtaken runs', () => {
        expect(records.raceMessages).toEqual([servedRaceMessage(false), servedRaceMessage(true)]);
    });
});
