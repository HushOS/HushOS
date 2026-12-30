import { describe, expect, it } from 'vitest';
import fixtures from '../../../../crates/hushos-core/fixtures/family-share-repair.json';
import { endsFamilyEntry, sameFamilyEnd } from './family-shares';
import { judgeCase, listAfter, type RepairFixtures } from './family-share-repair-testkit';

/*
 * The shared cases of a family folder's list written out of turn and its repair
 * (crates/hushos-core/fixtures/family-share-repair.json), which the phones' Rust core runs too:
 * each as the file declares it.
 */
describe('a list written out of turn, as the shared cases have it', () => {
    for (const each of (fixtures as unknown as RepairFixtures).cases)
        it(each.name, async () => {
            await expect(judgeCase(fixtures as unknown as RepairFixtures, each)).resolves.toBe(
                undefined,
            );
        });
});

describe('what an end takes off the list, as the shared cases have it', () => {
    const { ends, same, sequences } = fixtures as unknown as RepairFixtures;
    for (const each of ends)
        it(each.name, () => expect(endsFamilyEntry(each.end, each.entry)).toBe(each.taken));
    for (const each of same)
        it(each.name, () => expect(sameFamilyEnd(each.a, each.b, each.closed)).toBe(each.same));
    for (const each of sequences)
        it(each.name, async () => {
            expect(await listAfter(fixtures as unknown as RepairFixtures, each.steps)).toEqual(
                each.steps.map((step) => step.expected),
            );
        });
});
