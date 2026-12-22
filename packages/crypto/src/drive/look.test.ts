import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { decode } from '../primitives/keys';
import { judgeLook, type LookInput, type LookVerdict } from './look';

type Case = {
    name: string;
    workspaceId: string;
    workspaceKeys: { version: number; key: string }[];
    family: { version: number; topKey: string } | null;
    known?: { nodeId: string; keyEpoch: number; keys: string[]; whole: boolean }[];
    tries?: number;
    page: LookInput['page'];
    expected: LookVerdict[];
    folders?: { nodeId: string; keyEpoch: number; whole: boolean }[];
};
/* The same cases the core's twin reads; what each expects is stated by hand in scripts/look-cases.ts. */
const { cases } = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/look-cases.json', import.meta.url),
        'utf8',
    ),
) as { cases: Case[] };

test.each(cases)('$name', async ({ expected, folders: led, known, ...input }) => {
    const { looks, folders } = await judgeLook({
        ...input,
        workspaceKeys: input.workspaceKeys.map(({ version, key }) => ({
            version,
            key: decode(key),
        })),
        family: input.family && {
            version: input.family.version,
            topKey: decode(input.family.topKey),
        },
        ...(known && {
            known: known.map((each) => ({ ...each, keys: each.keys.map((key) => decode(key)) })),
        }),
    });
    expect(looks).toEqual(expected);
    // What the next look leaves out: only a folder there is a key for, or it would look like one
    // the page has nothing of.
    expect(folders.filter(({ keys }) => !keys.length)).toEqual([]);
    if (led)
        expect(folders.map(({ nodeId, keyEpoch, whole }) => ({ nodeId, keyEpoch, whole }))).toEqual(
            led,
        );
});

/*
 * A key change ends a link that no key of its item opens, so it has to hear when a key may be missing
 * from those found, even of an item that is healthy in itself.
 */
test('an item says when not every key kept for it was tried', async () => {
    const healthy = cases.filter(
        ({ expected, page, known, tries }) =>
            !page.cut && !known && !tries && expected.every((verdict) => verdict.do === 'rekey'),
    );
    expect(healthy.length).toBeGreaterThan(0);
    for (const { workspaceKeys, family, workspaceId, page } of healthy) {
        const input = {
            workspaceId,
            page,
            workspaceKeys: workspaceKeys.map(({ version, key }) => ({ version, key: decode(key) })),
            family: family && { version: family.version, topKey: decode(family.topKey) },
        };
        const ids = page.items.map(({ node }) => node.id);
        expect((await judgeLook(input)).cut).toEqual([]);
        expect((await judgeLook({ ...input, tries: 1 })).cut).toEqual(ids);
    }
});
