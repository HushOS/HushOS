import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import { judgeKept, keptRef, type KeptInput, type KeptVerdict } from './kept';
import { CAROL, DAVE, garbage, keptDrive, keyOf, OWNER, type KeptDriveNode } from './kept-testkit';

type Case = {
    name: string;
    workspaceId: string;
    workspaceKeys: { version: number; key: string }[];
    family: { version: number; topKey: string } | null;
    tries?: number;
    page: KeptInput['page'];
    /* Null: refused whole. */
    expected: (KeptVerdict & { keys: string[] })[] | null;
};
/* The same cases the core's twin reads; what each expects is stated by hand in scripts/kept-cases.ts. */
const { cases } = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/kept-cases.json', import.meta.url),
        'utf8',
    ),
) as { cases: Case[] };

test.each(cases)('$name', async ({ expected, ...input }) => {
    const judged = judgeKept({
        ...input,
        workspaceKeys: input.workspaceKeys.map(({ version, key }) => ({
            version,
            key: decode(key),
        })),
        family: input.family && {
            version: input.family.version,
            topKey: decode(input.family.topKey),
        },
    });
    if (!expected) {
        await expect(judged).rejects.toBeInstanceOf(CryptoError);
        return;
    }
    const { verdicts, keys } = await judged;
    const epochs = new Map(input.page.items.map(({ node }) => [node.id, node.keyEpoch]));
    const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);
    expect(
        verdicts
            .map((verdict) => ({
                ...verdict,
                keys: (keys.get(keptRef(verdict.id, epochs.get(verdict.id)!)) ?? [])
                    .map(({ key }) => encode(key))
                    .sort(),
            }))
            .sort(byId),
    ).toEqual(expected.sort(byId));
});

/*
 * Whatever an editor and honest devices do, in any order, with the owner's device looking in between:
 * a confirm never drops a key some device may still write under, and looking again and again ends with
 * every item opening, under the key its maker (or a key change) gave it, with nothing kept.
 */
const step = fc.record({
    what: fc.constantFrom('honest', 'honest', 'garbage', 'swap', 'back', 'name', 'badname', 'look'),
    item: fc.nat(5),
    to: fc.nat(3),
    dave: fc.boolean(),
});
test('no confirm loses a key, and every item is put right in the end', { timeout: 60_000 }, () =>
    fc.assert(
        fc.asyncProperty(fc.array(step, { maxLength: 14 }), async (steps) => {
            const drive = await keptDrive('any order');
            const { root, make, move, rename } = drive;
            const a = await make('a', root);
            const b = await make('b', a);
            const items = [a, b, await make('c', root)];
            for (const name of ['d', 'e', 'f']) items.push(await make(name, b));
            const folders = [root, ...items.slice(0, 3)];
            /* Every key a device can have for an item at its present epoch. */
            const given = new Map(items.map((item) => [item, [item.key]]));
            const inside = (folder: KeptDriveNode, item: KeptDriveNode): boolean =>
                folder === item ||
                (folder.parentId !== null && inside(drive.nodes.get(folder.parentId)!, item));

            async function look() {
                const { page, ...rest } = drive.read();
                const { verdicts, right } = await judgeKept({ ...rest, page });
                for (const verdict of verdicts) {
                    const item = drive.nodes.get(verdict.id)!;
                    if (verdict.do === 'confirm') {
                        expect(given.get(item)!.map(encode)).toEqual([encode(item.key)]);
                        drive.confirm(item);
                    } else if (verdict.do === 'repair') {
                        if (verdict.key) {
                            const key = right.get(item.id)!.key;
                            const to = verdict.key.out ? root : drive.nodes.get(item.parentId!)!;
                            await move(item, to, { by: OWNER, key, seen: true });
                        }
                        if (verdict.name !== null)
                            await rename(item, { by: OWNER, key: item.key, seen: true });
                        if (!verdict.newKeys) continue;
                        await drive.change(item);
                        for (const each of items)
                            if (inside(each, item)) given.set(each, [each.key]);
                        // What stands beside it was judged as the drive was before this.
                        return true;
                    } else expect(verdict).toMatchObject({ do: 'wait', for: 'folder' });
                }
                return verdicts.length > 0;
            }
            let n = 0;
            for (const { what, item: at, to, dave } of steps) {
                const item = items[at]!;
                const into = folders[to]!;
                const by = dave ? DAVE : CAROL;
                if (what === 'look') await look();
                else if (what === 'name') await rename(item, { by });
                else if (what === 'badname')
                    await rename(item, { by, envelope: garbage(`${n++}`) });
                else if (inside(into, item)) continue;
                else if (what === 'garbage')
                    await move(item, into, { by, envelope: garbage(`${n++}`) });
                else {
                    if (what === 'back') await move(item, into, { by, key: item.key });
                    else if (what === 'swap') {
                        const key = keyOf(`swap ${n++}`);
                        given.get(item)!.push(key);
                        await move(item, into, { by, key });
                    } else await move(item, into, { by });
                }
            }
            for (let looks = 0; await look(); looks++) expect(looks).toBeLessThan(40);
            // Nothing is kept, and each opens from the top with the drive as it is now.
            for (const item of items) {
                await rename(item, { by: DAVE });
                await rename(item, { by: CAROL });
            }
            const { verdicts, keys } = await judgeKept(drive.read());
            expect(verdicts.map(({ do: what }) => what)).toEqual(items.map(() => 'confirm'));
            for (const item of items)
                expect(
                    keys.get(keptRef(item.id, item.keyEpoch))!.map(({ key }) => encode(key)),
                ).toEqual([encode(item.key)]);
        }),
        { numRuns: 300 },
    ),
);
