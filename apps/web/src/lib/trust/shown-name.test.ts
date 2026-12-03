// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { shownAddress, shownName } from './shown-name';

/* The core holds its `shown_name` to the same table (crates/hushos-core/tests/shown_names.rs). */
const { cases, addresses } = JSON.parse(
    readFileSync(
        join(__dirname, '../../../../../crates/hushos-core/fixtures/shown-names.json'),
        'utf8',
    ),
) as {
    cases: { case: string; name: string; shown: string | null }[];
    addresses: { case: string; address: string; shown: string | null }[];
};

test.each(cases)('a name as a line shows it: $case', ({ name, shown }) => {
    expect(shownName(name)).toBe(shown);
});

test.each(addresses)('an address beside it: $case', ({ address, shown }) => {
    expect(shownAddress(address)).toBe(shown);
});
