import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decode } from '../primitives/keys';
import type { ReportContext } from './reports';
import { openReportKeyV3 } from './reports-v3';
import { openPerson, type SealsV3Fixture } from './seals-v3-testkit';
import { openShareKeyV5 } from './shares-v3';

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const core = read('../__fixtures__/core-seals-v3.json') as SealsV3Fixture & {
    report: { context: ReportContext; envelope: string };
};
const web = read('../../../../crates/hushos-core/fixtures/web-seals-v3.json') as SealsV3Fixture;

/* A seal that opens in the language that made it alone is a share nobody on the other apps can open. */
describe.each([
    ['core', core],
    ['web', web],
])('the shares the %s sealed', (_, fixture) => {
    it('open here, for each pair of versions', async () => {
        expect(fixture.shares.map((share) => `${share.from} to ${share.to}`)).toEqual([
            '3 to 3',
            '3 to 2',
            '2 to 3',
        ]);
        for (const { from, to, context, envelope } of fixture.shares) {
            const jamie = await openPerson(fixture.people.jamie, from);
            const maya = await openPerson(fixture.people.maya, to);
            const opened = await openShareKeyV5(
                decode(envelope),
                { ...jamie.pinned, keyVersion: context.granterKeyVersion },
                maya.opener,
                context,
            );
            expect(opened, `${from} to ${to}`).toEqual(decode(fixture.nodeKey, 32));
        }
    });
});

it('opens a report the core sealed, as the operator’s page does', async () => {
    const maya = await openPerson(core.people.maya, 3);
    const { context, envelope } = core.report;
    expect(await openReportKeyV3(decode(envelope), maya.opener, context)).toEqual(
        decode(core.nodeKey, 32),
    );
});
