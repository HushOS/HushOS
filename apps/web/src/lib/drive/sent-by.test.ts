import { expect, it } from 'vitest';
import cases from '../../../../../crates/hushos-core/fixtures/can-run-cases.json';
import { canRun } from './sent-by';

/* The phones ask from the core's list and the web from its own: the same names on both. */
it('asks about the names the phones ask about, and no others', () => {
    const asked = (names: string[]) => names.filter(canRun);
    const ends = cases.ends.map((end) => `file.${end}`);
    expect(asked(ends)).toEqual(ends);
    expect(asked(cases.run)).toEqual(cases.run);
    expect(asked(cases.dont)).toEqual([]);
});
