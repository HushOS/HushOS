import { describe, expect, it } from 'vitest';
import fixtures from '../../../../crates/hushos-core/fixtures/family-share-repair.json';
import { judgeCase, type RepairFixtures } from './family-share-repair-testkit';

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
