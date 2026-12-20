import { writeFile } from 'node:fs/promises';
import { sha256 } from '@noble/hashes/sha2.js';
import { encode } from '../src/primitives/keys';
import type { KeptInput, KeptItem, KeptVerdict } from '../src/drive/kept';
import {
    CAROL,
    DAVE,
    garbage,
    idOf,
    keptDrive,
    keyOf,
    OWNER,
    type KeptDrive,
    type KeptDriveNode,
} from '../src/drive/kept-testkit';

/*
 * Writes crates/hushos-core/fixtures/kept-cases.json: what a device is to make of the keys and names
 * the server kept (src/drive/kept.ts and its twin). Every verdict, and every key an item is to open
 * to, is stated here by hand; nothing is asked of the code they test. The format is in kept-cases.md
 * beside it. The nonces come from a counter, so a run changes nothing unless a case did.
 * Run with `bun run --cwd packages/crypto fixtures:kept`.
 */
const fixture = new URL('../../../crates/hushos-core/fixtures/kept-cases.json', import.meta.url);

let count = 0;
crypto.getRandomValues = ((out: Uint8Array) => {
    const bytes = sha256(new TextEncoder().encode(`kept cases ${count++}`));
    for (let at = 0; at < out.length; at++) out[at] = bytes[at % 32]!;
    return out;
}) as typeof crypto.getRandomValues;

type Verdict = KeptVerdict extends infer V
    ? V extends unknown
        ? Omit<V, 'id' | 'changeSeq'>
        : never
    : never;
type Expected = {
    item: KeptDriveNode;
    verdict: Verdict;
    /* Every key the item has had at its present epoch, that a device can open. */
    keys: Uint8Array[];
};
const cases: unknown[] = [];
const bytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/* As the server sends it: whether a key was put back is said of the item. */
const asServed = (item: KeptItem) => ({
    ...item,
    keys: item.keys.map(({ keyEpoch, keyEnvelope, parentId, parentKeyEpoch, replacedBy }) => ({
        keyEpoch,
        keyEnvelope,
        parentId,
        parentKeyEpoch,
        replacedBy,
    })),
});

async function add(
    name: string,
    made: (
        drive: KeptDrive,
    ) => Promise<Expected[] | { expected: Expected[]; change: (input: KeptInput) => KeptInput }>,
    options: { family?: boolean } = {},
) {
    const drive = await keptDrive(name, options);
    const done = await made(drive);
    const { expected, change } = Array.isArray(done)
        ? { expected: done, change: (input: KeptInput) => input }
        : done;
    const input = change(drive.read());
    const there = input.page.items.map((item) => item.node.id);
    if (there.length !== expected.length) throw new Error(`${name}: ${there.length} items`);
    cases.push({
        name,
        workspaceId: input.workspaceId,
        workspaceKeys: input.workspaceKeys.map(({ version, key }) => ({
            version,
            key: encode(key),
        })),
        family: input.family && {
            version: input.family.version,
            topKey: encode(input.family.topKey),
        },
        ...(input.tries === undefined ? {} : { tries: input.tries }),
        page: {
            ...input.page,
            items: input.page.items.map(asServed),
            above: input.page.above.map(asServed),
        },
        expected: expected.map(({ item, verdict, keys }) => ({
            id: item.id,
            changeSeq: item.changeSeq,
            ...verdict,
            keys: keys.map(encode).sort(bytes),
        })),
    });
}
/* A page nothing is decided from: `change` makes it one no honest server sends. */
async function addRefused(
    name: string,
    change: (
        input: KeptInput,
        drive: KeptDrive & { item: KeptDriveNode; photos: KeptDriveNode },
    ) => KeptInput | Promise<KeptInput>,
    options: { family?: boolean } = {},
) {
    let to = cases.length;
    await add(
        name,
        async (drive) => {
            const photos = await drive.make('photos', drive.root);
            const item = await drive.make('item', photos);
            await drive.move(item, photos);
            await drive.rename(item, { by: DAVE });
            const changed = await change(drive.read(), { ...drive, item, photos });
            const expected = changed.page.items.map(() => ({ item, verdict: confirm, keys: [] }));
            return { expected, change: () => changed };
        },
        options,
    );
    for (; to < cases.length; to++) (cases[to] as { expected: unknown }).expected = null;
}
const onPage = (input: KeptInput, page: Partial<KeptInput['page']>): KeptInput => ({
    ...input,
    page: { ...input.page, ...page },
});
const only = <T>(list: readonly T[]) => {
    if (list.length !== 1) throw new Error(`${list.length} where one was expected`);
    return list[0]!;
};
const confirm = { do: 'confirm' } as const;
const repair = (parts: Partial<Extract<Verdict, { do: 'repair' }>>) =>
    ({ do: 'repair', key: null, name: null, newKeys: true, by: CAROL, ...parts }) as const;
const keptFrom = (from: KeptDriveNode[]) => from.map((folder) => folder.id).sort(bytes);
const back = (...from: KeptDriveNode[]) => ({
    key: { back: true, from: keptFrom(from), out: false },
});
/* The key change alone puts it right: no key is put back. */
const changed = (...from: KeptDriveNode[]) => ({
    key: { back: false, from: keptFrom(from), out: false },
});

await add('moved by an editor', async ({ root, make, move }) => {
    const [photos, trips] = [await make('photos', root), await make('trips', root)];
    const item = await make('item', photos);
    await move(item, trips);
    return [{ item, verdict: confirm, keys: [item.key] }];
});
await add('moved again and again, one of the folders deleted forever since', async (drive) => {
    const { root, make, move } = drive;
    const folders = [];
    for (const name of ['a', 'b', 'c']) folders.push(await make(name, root));
    const item = await make('item', folders[0]!);
    for (const to of [1, 2, 0, 2]) await move(item, folders[to]!, { by: to ? CAROL : DAVE });
    drive.remove(folders[1]!);
    return [{ item, verdict: confirm, keys: [item.key] }];
});
await add('a move whose key opens for nobody', async ({ root, make, move }) => {
    const [photos, trips] = [await make('photos', root), await make('trips', root)];
    const item = await make('item', photos);
    await move(item, trips, { envelope: garbage('once') });
    return [{ item, verdict: repair(back(photos)), keys: [item.key] }];
});
await add('the same twice, and the folder it was in deleted forever', async (drive) => {
    const { root, make, move } = drive;
    const [photos, trips] = [await make('photos', root), await make('trips', root)];
    const item = await make('item', photos);
    await move(item, trips, { envelope: garbage('first') });
    await move(item, root, { envelope: garbage('second') });
    drive.remove(photos);
    return [{ item, verdict: repair(back(photos)), keys: [item.key] }];
});
await add('garbage after honest moves by someone else: nobody is named', async (drive) => {
    const { root, make, move } = drive;
    const [photos, trips] = [await make('photos', root), await make('trips', root)];
    const item = await make('item', photos);
    await move(item, trips, { by: DAVE });
    await move(item, photos, { envelope: garbage('third') });
    return [{ item, verdict: repair({ ...back(photos, trips), by: null }), keys: [item.key] }];
});
await add('the key swapped for another that opens', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    const other = keyOf('swapped');
    await move(item, root, { key: other });
    return [{ item, verdict: repair(back(photos)), keys: [item.key, other] }];
});
await add('swapped twice', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    const [one, two] = [keyOf('swap one'), keyOf('swap two')];
    await move(item, root, { key: one });
    await move(item, photos, { key: two });
    return [{ item, verdict: repair(back(photos)), keys: [item.key, one, two] }];
});
await add('swapped, and the right key put back by whoever swapped it', async (drive) => {
    const { root, make, move } = drive;
    const photos = await make('photos', root);
    const item = await make('item', photos);
    const other = keyOf('swapped and back');
    await move(item, root, { key: other });
    await move(item, photos, { key: item.key });
    return [{ item, verdict: repair({}), keys: [item.key, other] }];
});
await add(
    'swapped and renamed under the other key: the oldest name says which is right',
    async (d) => {
        const photos = await d.make('photos', d.root);
        const item = await d.make('item', photos);
        const other = keyOf('swapped and renamed');
        await d.move(item, d.root, { key: other });
        await d.rename(item, { name: 'Their name' });
        // Their name is as good as any: it is sealed again under the right key.
        return [{ item, verdict: repair({ ...back(photos), name: 2 }), keys: [item.key, other] }];
    },
);
await add('a key put back that has had no new keys since', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    await move(item, root, { envelope: garbage('before a repair') });
    await move(item, root, { by: OWNER, key: item.key, seen: true });
    return [{ item, verdict: repair({ by: null }), keys: [item.key] }];
});
await add('folders moved into each other lead round in a circle', async ({ root, make, move }) => {
    const [a, b] = [await make('a', root), await make('b', root)];
    const item = await make('item', a);
    await move(a, b);
    await move(item, b);
    await move(item, a);
    await move(a, root);
    await move(b, a);
    await move(item, b);
    await move(item, root);
    return [a, b, item].map((each) => ({ item: each, verdict: confirm, keys: [each.key] }));
});
await add('kept under a folder’s key that was swapped', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    const other = keyOf('photos, swapped');
    await move(photos, root, { key: other });
    // By a device that still has the folder's right key: its wrap opens under the kept one only.
    await move(item, root, { key: item.key });
    return [
        { item: photos, verdict: repair(back(root)), keys: [photos.key, other] },
        { item, verdict: confirm, keys: [item.key] },
    ];
});
await add('kept under each of a swapped folder’s two keys', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const before = await make('before', photos);
    const other = keyOf('photos, swapped too');
    await move(photos, root, { key: other });
    const after = await make('after', photos);
    // A device that tried one of them only would find nothing here to repair.
    const swaps = [keyOf('before, swapped'), keyOf('after, swapped')] as const;
    await move(before, root, { key: swaps[0] });
    await move(after, root, { key: swaps[1] });
    return [
        { item: photos, verdict: repair(back(root)), keys: [photos.key, other] },
        { item: before, verdict: repair(back(photos)), keys: [before.key, swaps[0]] },
        { item: after, verdict: repair(back(photos)), keys: [after.key, swaps[1]] },
    ];
});
await add('taken out of a folder that opens for nobody', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
    const item = await make('item', photos);
    await move(item, shut);
    await move(item, photos);
    // Perhaps another key was sealed in there: nobody can say, so it isn't confirmed.
    return [{ item, verdict: repair({}), keys: [item.key] }];
});
await add('left in a folder that opens for nobody', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
    const inner = await make('inner', shut);
    const item = await make('item', photos);
    await move(item, inner);
    const key = { back: true, from: [photos.id], out: true };
    return [{ item, verdict: repair({ key }), keys: [item.key] }];
});
await add('the same bytes sent again under another folder', async ({ root, make, move }) => {
    const [photos, trips] = [await make('photos', root), await make('trips', root)];
    const item = await make('item', photos);
    await move(item, trips, { envelope: item.keyEnvelope });
    const garbled = { item, verdict: repair(back(photos)), keys: [item.key] };
    return [garbled];
});
await add('the same bytes under another folder, then moved by an honest device', async (drive) => {
    const { root, make, move } = drive;
    const [photos, trips] = [await make('photos', root), await make('trips', root)];
    const item = await make('item', photos);
    await move(item, trips, { envelope: item.keyEnvelope });
    await move(item, root);
    // Garbage under a folder whose key is known stands in nobody's way.
    return [{ item, verdict: confirm, keys: [item.key] }];
});
await add('moved inside a folder in the middle of a key change', async (drive) => {
    const { root, make, move, rekey } = drive;
    const photos = await make('photos', root);
    const [june, july] = [await make('june', photos), await make('july', photos)];
    const item = await make('item', june);
    await rekey(photos);
    await move(item, july);
    return [{ item, verdict: confirm, keys: [item.key] }];
});
await add('re-keyed by a key change that hasn’t finished', async (drive) => {
    const { root, make, move, rekey } = drive;
    const photos = await make('photos', root);
    const item = await make('item', photos);
    await move(item, root, { key: keyOf('before the change') });
    await rekey(item);
    return [{ item, verdict: { do: 'wait', for: 'key-change' }, keys: [item.key] }];
});
for (const [name, broken] of [
    ['sixty-four deep', false],
    ['sixty-four deep, with a key that opens for nobody', true],
] as const)
    await add(name, async ({ root, make, move }) => {
        let folder = root;
        for (let depth = 1; depth < 63; depth++) folder = await make(`folder ${depth}`, folder);
        const item = await make('item', folder);
        await move(item, folder, broken ? { envelope: garbage('deep') } : {});
        const verdict = broken ? repair(back(folder)) : confirm;
        return [{ item, verdict, keys: [item.key] }];
    });
await add('a hundred kept keys, every other one garbage', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    const keys = [item.key];
    for (let at = 0; at < 100; at++) {
        const key = keyOf(`of a hundred ${at}`);
        if (at % 2 && at < 99) keys.push(key);
        await move(item, root, at % 2 && at < 99 ? { key } : { envelope: garbage(`${at}`) });
    }
    return [{ item, verdict: repair(back(photos)), keys }];
});
await add('a name that opens for nobody', async ({ root, make, move, rename }) => {
    const item = await make('item', await make('photos', root));
    await move(item, root, { by: DAVE });
    await rename(item, { envelope: garbage('a name') });
    return [{ item, verdict: repair({ name: 1, newKeys: false }), keys: [item.key] }];
});
await add('a name that opens for nobody over another person’s', async ({ root, make, rename }) => {
    const item = await make('item', root);
    await rename(item, { by: DAVE, name: 'Dave’s name' });
    await rename(item, { envelope: garbage('over it') });
    return [{ item, verdict: repair({ name: 2, newKeys: false }), keys: [item.key] }];
});
await add('a key and a name that open for nobody', async ({ root, make, move, rename }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    await move(item, root, { envelope: garbage('both') });
    await rename(item, { envelope: garbage('both names') });
    return [{ item, verdict: repair({ ...back(photos), name: 1 }), keys: [item.key] }];
});
await add('a name that never opened', async ({ root, make, rename }) => {
    const item = await make('item', root);
    item.metadataEnvelope = garbage('from the start');
    await rename(item, { by: DAVE, envelope: garbage('and since') });
    // Nothing goes back. The key change carries the name as it is, and drops the one kept.
    return [{ item, verdict: repair({ by: DAVE }), keys: [item.key] }];
});
await add(
    'swapped and renamed, the name before it never opened: no key is called right',
    async (d) => {
        const photos = await d.make('photos', d.root);
        const item = await d.make('item', photos);
        item.metadataEnvelope = garbage('before any of it');
        const other = keyOf('with no witness');
        await d.move(item, d.root, { key: other });
        await d.rename(item, { name: 'Their name' });
        // Nothing goes back: the key change opens what is inside with both.
        return [{ item, verdict: repair({}), keys: [item.key, other] }];
    },
);
await add('the same, with a present key that opens for nobody', async (drive) => {
    const { root, make, move, rename } = drive;
    const photos = await make('photos', root);
    const item = await make('item', photos);
    item.metadataEnvelope = garbage('before all of it');
    const other = keyOf('with no witness either');
    await move(item, root, { key: other });
    await rename(item, { name: 'Their name' });
    await move(item, photos, { envelope: garbage('over both') });
    return [{ item, verdict: repair(changed(photos, root)), keys: [item.key, other] }];
});
await add('the same, in a folder that opens for nobody', async (drive) => {
    const { root, make, move, rename } = drive;
    const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
    const item = await make('item', root);
    item.metadataEnvelope = garbage('before that');
    const other = keyOf('with no witness, left in there');
    await move(item, root, { key: other });
    await rename(item, { name: 'Their name' });
    await move(item, shut);
    return [{ item, verdict: { do: 'stuck', what: 'key' }, keys: [item.key, other] }];
});
await add('a key that never opened', async ({ root, make, move }) => {
    const item = await make('item', root, { envelope: garbage('never') });
    await move(item, root, { envelope: garbage('nor since') });
    return [{ item, verdict: { do: 'stuck', what: 'key' }, keys: [] }];
});
await add('inside a folder whose own key has to go back first', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    const loose = await make('loose', photos);
    await move(photos, root, { envelope: garbage('the folder') });
    await move(item, photos, { envelope: garbage('the item') });
    await move(loose, photos);
    const wait = { do: 'wait', for: 'folder' } as const;
    return [
        { item: photos, verdict: repair(back(root)), keys: [photos.key] },
        { item, verdict: wait, keys: [item.key] },
        { item: loose, verdict: wait, keys: [loose.key] },
    ];
});
await add('a key and a name lost, and no name that ever opened', async (drive) => {
    const { root, make, move, rename } = drive;
    const photos = await make('photos', root);
    const item = await make('item', photos);
    item.metadataEnvelope = garbage('no name at all');
    await rename(item, { envelope: garbage('nor after') });
    await move(item, root, { envelope: garbage('and the key') });
    return [{ item, verdict: repair(back(photos)), keys: [item.key] }];
});
for (const [name, metadata] of [
    ['a name that opens to text that is none', 'not a name'],
    ['a name that opens to no object', '[]'],
    ['a name that opens to a key said twice', '{"name":"a","name":"b"}'],
] as const)
    await add(`${name}: the one before goes back`, async ({ root, make, named, rename }) => {
        const item = await make('item', root);
        await rename(item, { envelope: await named(item.id, item.key, 2, { text: metadata }) });
        return [{ item, verdict: repair({ name: 1, newKeys: false }), keys: [item.key] }];
    });
await add(
    'a name with attributes of a later app stays, and nothing is confirmed',
    async (drive) => {
        const { root, make, named, rename } = drive;
        const item = await make('item', root);
        const later = JSON.stringify({ name: 'later', attributes: { 'Not yet': 'ours' } });
        await rename(item, { envelope: await named(item.id, item.key, 2, { text: later }) });
        return [{ item, verdict: { do: 'wait', for: 'format' }, keys: [item.key] }];
    },
);
await add('and its key still goes back, with no new ones', async (drive) => {
    const { root, make, move, named, rename } = drive;
    const photos = await make('photos', root);
    const item = await make('item', photos);
    const later = JSON.stringify({ name: 'later', attributes: { 'Not yet': 'ours' } });
    await rename(item, { envelope: await named(item.id, item.key, 2, { text: later }) });
    await move(item, root, { envelope: garbage('beside a later name') });
    return [{ item, verdict: repair({ ...back(photos), newKeys: false }), keys: [item.key] }];
});
await add('in the Trash', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const [item, broken] = [await make('item', photos), await make('broken', photos)];
    await move(item, photos);
    await move(broken, photos, { envelope: garbage('trashed') });
    photos.trashedAt = '2026-12-20T00:00:00.000Z';
    return [
        { item, verdict: confirm, keys: [item.key] },
        { item: broken, verdict: { do: 'wait', for: 'trash' }, keys: [broken.key] },
    ];
});
await add('in a format from later than this client', async ({ root, make, move }) => {
    const later = await make('later', root);
    const [item, inside] = [await make('item', root), await make('inside', later)];
    await move(item, root);
    await move(inside, later);
    later.suite = item.suite = 2;
    const verdict = { do: 'wait', for: 'format' } as const;
    return [
        { item, verdict, keys: [] },
        { item: inside, verdict, keys: [inside.key] },
    ];
});
const cutShort = (input: KeptInput) => ({ ...input, page: { ...input.page, cut: true } });
await add('steps the server left out, of more than one item', async ({ root, make, move }) => {
    const [item, other] = [await make('item', root), await make('other', root)];
    await move(item, root);
    await move(other, root, { envelope: garbage('cut, one of two') });
    const verdict = { do: 'wait', for: 'alone' } as const;
    return {
        expected: [item, other].map((each) => ({ item: each, verdict, keys: [each.key] })),
        change: cutShort,
    };
});
await add('steps the server left out, of an honest move by itself', async (drive) => {
    const item = await drive.make('item', drive.root);
    await drive.move(item, drive.root);
    // Never a confirm: new keys settle it.
    return { expected: [{ item, verdict: repair({}), keys: [item.key] }], change: cutShort };
});
await add(
    'steps the server left out, the right key under one: the one found isn’t called right',
    async (d) => {
        const photos = await d.make('photos', d.root);
        const item = await d.make('item', photos);
        const other = keyOf('the only one found');
        await d.move(item, d.root, { key: other });
        await d.rename(item, { name: 'Her name' });
        d.remove(photos);
        await d.move(item, d.root, { envelope: garbage('after a cut') });
        // Its oldest name opens under the key that is out of reach, so this one isn't put back.
        return {
            expected: [{ item, verdict: repair(changed(d.root)), keys: [other] }],
            change: (input) =>
                cutShort({
                    ...input,
                    page: {
                        ...input.page,
                        steps: input.page.steps.filter(({ nodeId }) => nodeId !== photos.id),
                    },
                }),
        };
    },
);
await add('steps the server left out, the folder’s own key among them', async (drive) => {
    const { root, make, move } = drive;
    const photos = await make('photos', root);
    const item = await make('item', photos);
    await move(photos, root, { envelope: garbage('a folder, cut') });
    await move(item, photos, { envelope: garbage('in it, cut') });
    return {
        expected: [{ item, verdict: { do: 'wait', for: 'folder' }, keys: [] }],
        change: ({ page, ...input }) => ({
            ...input,
            page: {
                items: page.items.filter(({ node }) => node.id === item.id),
                above: page.items
                    .filter(({ node }) => node.id === photos.id)
                    .map((folder) => ({ ...folder, keys: [] }))
                    .concat(page.above),
                steps: page.steps.filter((step) => step.nodeId !== photos.id),
                cut: true,
            },
        }),
    };
});
await add('steps the server left out', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    await move(item, root);
    await move(item, photos, { envelope: garbage('cut') });
    await move(item, root);
    return {
        expected: [{ item, verdict: repair({}), keys: [item.key] }],
        change: cutShort,
    };
});
await add('tries that run out among an item’s own kept keys', async ({ root, make, move }) => {
    const item = await make('item', root);
    const found = [item.key, keyOf('first'), keyOf('second')];
    for (const key of [found[1]!, found[2]!, keyOf('third'), keyOf('fourth')])
        await move(item, root, { key });
    // The top folder and the item as they are, the top folder's step, then kept keys in their order.
    return {
        expected: [{ item, verdict: repair(back(root)), keys: [...found, keyOf('fourth')] }],
        change: (input) => ({ ...input, tries: 6 }),
    };
});
await add('more to try than one page may take', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    await move(item, root);
    // The two folders and the item as they are, and nothing of what was kept.
    return {
        expected: [{ item, verdict: repair({}), keys: [item.key] }],
        change: (input) => ({ ...input, tries: 3 }),
    };
});
await add(
    'in a family, moved before its own key change and not re-keyed yet',
    async ({ root, make, move, rekeyFamily }) => {
        const photos = await make('photos', root);
        const [item, broken] = [await make('item', photos), await make('broken', photos)];
        await move(item, photos);
        await rekeyFamily(root);
        await move(broken, photos, { envelope: garbage('in a family') });
        return [
            { item, verdict: confirm, keys: [item.key] },
            // Its key leads up to the old one only, which someone removed may have.
            { item: broken, verdict: repair(changed(photos)), keys: [broken.key] },
        ];
    },
    { family: true },
);
await add(
    'in a family, inside a folder in the middle of a key change',
    async ({ root, make, move, rekey }) => {
        const photos = await make('photos', root);
        const june = await make('june', photos);
        const item = await make('item', june);
        await move(item, photos, { envelope: garbage('mid change') });
        await rekey(photos);
        return [{ item, verdict: repair(changed(june)), keys: [item.key] }];
    },
    { family: true },
);
await add(
    'in a family, moved out of a folder in the middle of a key change',
    async ({ root, make, move, rekey }) => {
        const photos = await make('photos', root);
        const june = await make('june', photos);
        const item = await make('item', june);
        await rekey(photos);
        await move(item, root, { envelope: garbage('out mid change') });
        return [{ item, verdict: repair(changed(june)), keys: [item.key] }];
    },
    { family: true },
);
await add(
    'in a family, kept under a folder that has had new keys since',
    async ({ root, make, move, change }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        await move(item, root, { envelope: garbage('from before its keys changed') });
        await change(photos);
        // Whoever was in that folder before knows the key it had: only the key change opens with it.
        return [{ item, verdict: repair(changed(photos)), keys: [item.key] }];
    },
    { family: true },
);
await add(
    'in a family, kept under a folder deleted forever since',
    async ({ root, make, move, remove }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        await move(item, root, { envelope: garbage('from one that is gone') });
        remove(photos);
        return [{ item, verdict: repair(changed(photos)), keys: [item.key] }];
    },
    { family: true },
);
await add(
    'in a family, left in a folder that opens for nobody',
    async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const shut = await make('shut', root, { by: CAROL, envelope: garbage('a family folder') });
        const item = await make('item', photos);
        await move(item, shut);
        const key = { back: true, from: [photos.id], out: true };
        return [{ item, verdict: repair({ key }), keys: [item.key] }];
    },
    { family: true },
);
await add(
    'in a family',
    async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        await move(item, root, { envelope: garbage('family') });
        return [{ item, verdict: repair(back(photos)), keys: [item.key] }];
    },
    { family: true },
);

/* Folders above that lead nowhere: nothing in them opens, so what is in them waits. */
for (const [name, to] of [
    ['a folder above it that leads to itself', 'itself'],
    ['folders above it that lead round to each other', 'inner'],
] as const)
    await add(name, async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const inner = await make('inner', photos);
        const item = await make('item', inner);
        await move(item, inner);
        return {
            expected: [{ item, verdict: { do: 'wait', for: 'folder' }, keys: [] }],
            change: (input) =>
                onPage(input, {
                    steps: [],
                    above: input.page.above.map((each) =>
                        each.node.id === photos.id
                            ? {
                                  ...each,
                                  node: {
                                      ...each.node,
                                      parentId: to === 'itself' ? photos.id : inner.id,
                                  },
                              }
                            : each,
                    ),
                }),
        };
    });
await add('an item said to be in itself', async ({ root, make, move }) => {
    const item = await make('item', root);
    await move(item, root);
    return {
        expected: [{ item, verdict: { do: 'wait', for: 'folder' }, keys: [item.key] }],
        change: (input) => {
            const { node, ...rest } = only(input.page.items);
            return onPage(input, { items: [{ ...rest, node: { ...node, parentId: node.id } }] });
        },
    };
});
await add('a folder above it left out', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const item = await make('item', photos);
    await move(item, photos);
    return {
        expected: [{ item, verdict: { do: 'wait', for: 'folder' }, keys: [item.key] }],
        change: (input) =>
            onPage(input, { above: input.page.above.filter(({ node }) => node.id !== photos.id) }),
    };
});
await add('a step for a folder named nowhere else', async ({ root, make, move }) => {
    const item = await make('item', root);
    await move(item, root);
    return {
        expected: [{ item, verdict: confirm, keys: [item.key] }],
        change: (input) => {
            const nodeId = idOf('nowhere');
            const parentId = idOf('nowhere else');
            const step = { ...input.page.steps[0]!, nodeId, parentId };
            return onPage(input, { steps: [...input.page.steps, step] });
        },
    };
});

await addRefused('the same item twice', (input, { item }) => {
    const row = only(input.page.items);
    const other = { ...row, keys: [], node: { ...row.node, changeSeq: item.changeSeq + 1 } };
    return onPage(input, { items: [row, other] });
});
await addRefused('the same item twice, once in a later format', (input) => {
    const row = only(input.page.items);
    return onPage(input, { items: [row, { ...row, node: { ...row.node, envelopeSuite: 2 } }] });
});
await addRefused('an item among the folders above as well', (input) =>
    onPage(input, { above: [...input.page.above, only(input.page.items)] }),
);
await addRefused('the same folder above twice', (input, { photos }) =>
    onPage(input, {
        above: [...input.page.above, input.page.above.find(({ node }) => node.id === photos.id)!],
    }),
);
await addRefused('an id in capitals', (input) => {
    const { node, ...rest } = only(input.page.items);
    return onPage(input, { items: [{ ...rest, node: { ...node, id: node.id.toUpperCase() } }] });
});
await addRefused('two top folders', (input, { root }) => {
    const top = input.page.above.find(({ node }) => node.id === root.id)!;
    const node = { ...top.node, id: idOf('another top folder') };
    return onPage(input, { above: [...input.page.above, { ...top, node }] });
});
await addRefused('a step for the drive itself', (input, { photos }) => {
    const step = {
        ...input.page.steps[0]!,
        nodeId: input.workspaceId,
        parentId: photos.id,
        parentKeyEpoch: photos.keyEpoch,
    };
    return onPage(input, { steps: [...input.page.steps, step] });
});
await addRefused('a kept key of an epoch the item hasn’t reached', (input) => {
    const { keys, ...rest } = only(input.page.items);
    return onPage(input, {
        items: [{ ...rest, keys: keys.map((key) => ({ ...key, keyEpoch: key.keyEpoch + 9 })) }],
    });
});
await addRefused('a kept name of the version the item has now', (input) => {
    const { names, node, ...rest } = only(input.page.items);
    const { metadataVersion } = node;
    const items = [{ ...rest, node, names: names.map((name) => ({ ...name, metadataVersion })) }];
    return onPage(input, { items });
});
await addRefused('a kept name of a version the item hasn’t reached', (input) => {
    const { names, ...rest } = only(input.page.items);
    const later = names.map((name) => ({ ...name, metadataVersion: 9 }));
    return onPage(input, { items: [{ ...rest, names: later }] });
});
await addRefused('an item with no change number', (input) => {
    const { node, ...rest } = only(input.page.items);
    return onPage(input, { items: [{ ...rest, node: { ...node, changeSeq: null } }] });
});
await addRefused(
    'a family’s top folder with another key than its member list names',
    (input) => ({ ...input, family: { version: 1, topKey: keyOf('not the top folder’s') } }),
    { family: true },
);

/* Last, so the cases above keep their nonces. Bytes that can't be a name's envelope in this suite, whatever the key. */
const impossible = [
    ['of ten bytes', encode(new Uint8Array(10).fill(7))],
    ['of forty bytes', encode(new Uint8Array(40).fill(7))],
    ['of a byte too many', encode(new Uint8Array(4137).fill(7))],
    ['that isn’t base64url', 'no envelope!'],
] as const;
for (const [what, envelope] of impossible)
    await add(`a name ${what}: the one before goes back`, async ({ root, make, rename }) => {
        const item = await make('item', root);
        await rename(item, { envelope });
        return [{ item, verdict: repair({ name: 1, newKeys: false }), keys: [item.key] }];
    });
await add('an oldest name of ten bytes says nothing of which key is right', async (drive) => {
    const { root, make, move, rename } = drive;
    const photos = await make('photos', root);
    const item = await make('item', photos);
    item.metadataEnvelope = impossible[0][1];
    const other = keyOf('beside ten bytes');
    await move(item, root, { key: other });
    await rename(item, { name: 'Their name' });
    await move(item, photos, { envelope: garbage('over ten bytes') });
    return [{ item, verdict: repair(changed(photos, root)), keys: [item.key, other] }];
});

await add(
    'in a family, kept only under the key the folder it is in had before its present one',
    async ({ root, make, move, change }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        await move(item, root);
        await change(photos);
        await move(item, photos, { envelope: garbage('back in it') });
        return {
            // The folder is on the page, and vouches for nothing under a key it no longer has.
            expected: [{ item, verdict: repair(changed(photos)), keys: [item.key] }],
            change: (input) =>
                onPage(input, {
                    items: input.page.items.map((each) => ({
                        ...each,
                        keys: each.keys.filter((key) => key.parentId === photos.id),
                    })),
                }),
        };
    },
    { family: true },
);

/* What each half of a rule is for, where nothing above tells it from the other. */
await add(
    'in a folder whose key opens and is another than its own',
    async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        const other = keyOf('the folder, swapped');
        await move(photos, root, { key: other });
        await move(item, photos, { envelope: garbage('in a swapped folder') });
        // Put back now, it would be under the key the folder is about to lose.
        return [
            { item: photos, verdict: repair(back(root)), keys: [photos.key, other] },
            { item, verdict: { do: 'wait', for: 'folder' }, keys: [item.key] },
        ];
    },
);
await add('in a folder of two keys, no telling which is right', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    photos.metadataEnvelope = garbage('the folder’s only name');
    const item = await make('item', photos);
    const other = keyOf('the folder’s other key');
    await move(photos, root, { key: other });
    await move(item, photos, { envelope: garbage('in a folder of two keys') });
    // The folder's present key opens, and no other is to take its place: nothing to wait for.
    return [
        { item: photos, verdict: repair({}), keys: [photos.key, other] },
        { item, verdict: repair(back(photos)), keys: [item.key] },
    ];
});
await add('in a top folder that opens for nobody', async ({ root, make, move }) => {
    root.keyEnvelope = garbage('the top folder');
    const item = await make('item', root);
    await move(item, root);
    return [{ item, verdict: { do: 'wait', for: 'folder' }, keys: [] }];
});
await add('itself in the Trash, its folder not', async ({ root, make, move }) => {
    const item = await make('item', root);
    await move(item, root, { envelope: garbage('in the Trash itself') });
    item.trashedAt = '2026-12-20T00:00:00.000Z';
    return [{ item, verdict: { do: 'wait', for: 'trash' }, keys: [item.key] }];
});
await add(
    'kept under a folder that was itself in one that opens for nobody',
    async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
        const inner = await make('inner', photos);
        const item = await make('item', root);
        await move(inner, shut);
        await move(inner, photos);
        await move(item, inner, { envelope: garbage('under a key of its time in there') });
        await move(item, root);
        // Perhaps the folder had another key in there, and the item was wrapped under that one.
        return [inner, item].map((each) => ({ item: each, verdict: repair({}), keys: [each.key] }));
    },
);
await add(
    'the same, under a folder in there that opens by itself',
    async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
        const inner = await make('inner', photos);
        const deep = await make('deep', inner);
        const item = await make('item', root);
        await move(inner, shut);
        await move(inner, photos);
        await move(item, deep, { envelope: garbage('under a folder that is as it was') });
        await move(item, root);
        // That folder has only the one wrap, and it opens: its key is the only one it has had.
        return [
            { item: inner, verdict: repair({}), keys: [inner.key] },
            { item, verdict: confirm, keys: [item.key] },
        ];
    },
);
await add(
    'swapped for the key it had before a key change, which opens its name from then',
    async (drive) => {
        const { root, make, move, rename, change } = drive;
        const photos = await make('photos', root);
        const item = await make('item', photos);
        const former = { key: item.key, name: item.metadataEnvelope, keyEpoch: item.keyEpoch };
        await rename(item, {});
        await change(item);
        await move(item, root, { key: former.key });
        await rename(item, { name: 'Their name' });
        item.names.unshift({
            keyEpoch: former.keyEpoch,
            metadataVersion: 1,
            metadataEnvelope: former.name,
        });
        // Its oldest name of all says nothing: whoever lost access at the key change has that key.
        return [
            { item, verdict: repair({ ...back(photos), name: 3 }), keys: [item.key, former.key] },
        ];
    },
);
await add('the same, and no name since the key change opens', async (drive) => {
    const { root, make, move, rename, change } = drive;
    const item = await make('item', await make('photos', root));
    const former = { key: item.key, name: item.metadataEnvelope, keyEpoch: item.keyEpoch };
    await rename(item, {});
    await change(item);
    item.metadataEnvelope = garbage('since the key change');
    await move(item, root, { key: former.key });
    item.names = [{ keyEpoch: former.keyEpoch, metadataVersion: 1, metadataEnvelope: former.name }];
    // Nothing goes back, the key from before least of all: both open what is inside.
    return [{ item, verdict: repair({}), keys: [item.key, former.key] }];
});
await add('kept from before a key change, in a folder that opens for nobody', async (drive) => {
    const { root, make, move, change } = drive;
    const photos = await make('photos', root);
    const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
    const item = await make('item', photos);
    await move(item, shut);
    await move(item, photos);
    const { keys } = item;
    await change(item);
    item.keys = keys;
    await move(item, root);
    // Whatever key it had in there, it has another since.
    return [{ item, verdict: confirm, keys: [item.key] }];
});
await add('a key change that hasn’t finished, and only a name kept', async (drive) => {
    const { root, make, rekey, rename } = drive;
    const item = await make('item', root);
    await rekey(item);
    await rename(item, {});
    return [{ item, verdict: confirm, keys: [item.key] }];
});
await add(
    'in a family, the top folder’s previous key under the ordinary label',
    async ({ root, make, move, rekeyFamily, wrap }) => {
        const item = await make('item', root);
        await move(item, root);
        await rekeyFamily(root);
        const { key, epoch: keyEpoch } = root.prev!;
        root.prev!.envelope = await wrap({ id: root.id, keyEpoch }, key, null);
        return [{ item, verdict: confirm, keys: [item.key] }];
    },
    { family: true },
);
await add(
    'in a family, its top folder still under the version before its own',
    async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        await move(item, photos, { envelope: garbage('under an old version') });
        return {
            // Whoever was removed since has that version of the drive's key.
            expected: [{ item, verdict: repair(changed(photos)), keys: [item.key] }],
            change: (input) => ({
                ...input,
                workspaceKeys: [...input.workspaceKeys, { version: 2, key: keyOf('version 2') }],
                family: { ...input.family!, version: 2 },
            }),
        };
    },
    { family: true },
);
const withTries = (tries: number) => (input: KeptInput) => ({ ...input, tries });
await add(
    'tries that run out between a folder’s previous key and its present one',
    async ({ root, make, move, rekey }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        await move(item, photos);
        await rekey(photos);
        // The top folder, then the previous one: what the folder is now isn't known.
        return {
            expected: [{ item, verdict: { do: 'wait', for: 'folder' }, keys: [] }],
            change: withTries(2),
        };
    },
);
for (const [name, envelope] of [
    ['just enough tries, each pair counted once', null],
    ['the same, with a key that opens for nobody', garbage('counted once')],
] as const)
    await add(name, async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        await move(item, root, envelope ? { envelope } : {});
        // The two folders and the item as they are, the folders' two steps, and the kept key.
        return {
            expected: [
                { item, verdict: envelope ? repair(back(photos)) : confirm, keys: [item.key] },
            ],
            change: withTries(6),
        };
    });
await add(
    'tries that run out before the steps, and before the keys found last',
    async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        const other = keyOf('found first');
        await move(item, root, { key: other });
        await move(item, photos, { envelope: garbage('with tries for one of two') });
        // As they are now, the top folder's step, and then what is under its key: the item's, not the step.
        return {
            expected: [{ item, verdict: { do: 'stuck', what: 'name' }, keys: [other] }],
            change: withTries(5),
        };
    },
);
await add(
    'tries that run out after what is kept for a folder above, before the item’s own',
    async ({ root, make, move }) => {
        const photos = await make('photos', root);
        const item = await make('item', root);
        await move(photos, root);
        await move(item, photos, { envelope: garbage('after the folder’s') });
        return {
            expected: [{ item, verdict: { do: 'stuck', what: 'key' }, keys: [] }],
            // As a page of few items has it: the folder only above.
            change: (input) => {
                const [folder] = input.page.items.filter(({ node }) => node.id === photos.id);
                const items = input.page.items.filter(({ node }) => node.id === item.id);
                const page = { items, above: [folder!, ...input.page.above] };
                return { ...onPage(input, page), tries: 5 };
            },
        };
    },
);

/* Text the two JSON readers could differ on, in a field no app has yet (ambiguousJson in drive.ts). */
const nested = (depth: number) => {
    const inside = depth - 1;
    return `{"name":"deep","later":${'['.repeat(inside)}${']'.repeat(inside)}}`;
};
for (const [name, text, opens] of [
    ['a name nested as deep as any may be', nested(64), true],
    ['a name nested deeper than that', nested(65), false],
    ['a name beside a number of two digits’ exponent', '{"name":"n","later":-1.5E+99}', true],
    ['a name beside a number of three', '{"name":"n","later":[1e999]}', false],
    ['a name beside a number of 64 characters', `{"name":"n","later":${'9'.repeat(64)}}`, true],
    ['a name beside a longer number', `{"name":"n","later":${'9'.repeat(65)}}`, false],
] as const)
    await add(
        `${name}${opens ? '' : ': the one before goes back'}`,
        async ({ root, make, named, rename }) => {
            const item = await make('item', root);
            await rename(item, { envelope: await named(item.id, item.key, 2, { text }) });
            const verdict = opens ? confirm : repair({ name: 1, newKeys: false });
            return [{ item, verdict, keys: [item.key] }];
        },
    );

/*
 * No name opens: the item still gets new keys, and the key change carries the name as it is. Each of
 * these stayed as it was before, with whichever key it had.
 */
await add('a name carried by a key change, the key swapped since', async (drive) => {
    const { root, make, move, change } = drive;
    const item = await make('item', await make('photos', root));
    await change(item);
    item.metadataEnvelope = garbage('carried by the key change');
    const other = keyOf('after it was carried');
    await move(item, root, { key: other });
    // No key is called right, the present one no more than the other.
    return [{ item, verdict: repair({}), keys: [item.key, other] }];
});
await add('the same, with garbage over the other key', async (drive) => {
    const { root, make, move, change } = drive;
    const photos = await make('photos', root);
    const item = await make('item', photos);
    await change(item);
    item.metadataEnvelope = garbage('carried by the key change too');
    const other = keyOf('after it was carried too');
    await move(item, root, { key: other });
    await move(item, photos, { by: DAVE, envelope: garbage('over a carried item') });
    const verdict = repair({ ...changed(photos, root), by: null });
    return [{ item, verdict, keys: [item.key, other] }];
});
await add('no name that opens, moved by an honest device', async ({ root, make, move }) => {
    const item = await make('item', await make('photos', root), { by: DAVE });
    item.metadataEnvelope = garbage('a name of Dave’s');
    await move(item, root);
    // Every key is the same one. Who wrote the name is who it is put down to, not who moved it.
    return [{ item, verdict: repair({ by: DAVE }), keys: [item.key] }];
});
await add('no name that opens, in a folder that opens for nobody', async ({ root, make, move }) => {
    const photos = await make('photos', root);
    const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
    const item = await make('item', photos);
    item.metadataEnvelope = garbage('taken in there');
    await move(item, shut);
    const key = { back: true, from: [photos.id], out: true };
    return [{ item, verdict: repair({ key }), keys: [item.key] }];
});
await add(
    'in a family, no name that opens and a key only the key change may open with',
    async ({ root, make, move, change }) => {
        const photos = await make('photos', root);
        const item = await make('item', photos);
        item.metadataEnvelope = garbage('a family’s');
        await move(item, root, { envelope: garbage('from before, with no name') });
        await change(photos);
        return [{ item, verdict: repair(changed(photos)), keys: [item.key] }];
    },
    { family: true },
);
await add('no name that opens, on a page that is cut', async ({ root, make, move }) => {
    const item = await make('item', await make('photos', root));
    item.metadataEnvelope = garbage('with steps left out');
    await move(item, root);
    // The key this name is under may be among what was left out: nothing is dropped for new keys.
    const expected = [{ item, verdict: { do: 'stuck', what: 'name' } as const, keys: [item.key] }];
    return { expected, change: cutShort };
});

/* A name a key change carried as it was is marked, and no key is tried on it from then on. */
for (const then of ['', ', then garbage over that'])
    await add(`a carried name that opens under a key swapped in since${then}`, async (drive) => {
        const { root, make, move, rename, change } = drive;
        const photos = await make('photos', root);
        const item = await make('item', photos);
        const other = keyOf(`planted before a key change${then}`);
        await rename(item, { key: other, name: 'Looks fine' });
        const { metadataEnvelope } = item;
        await change(item);
        Object.assign(item, { metadataEnvelope, unopened: true });
        await move(item, photos, { key: other });
        if (then) await move(item, photos, { envelope: garbage('over the planted key') });
        // Asked, it would say that the planted key is the right one.
        const verdict = repair(then ? changed(photos) : {});
        return [{ item, verdict, keys: [item.key, other] }];
    });
await add('a carried name, every key the same', async ({ root, make, move }) => {
    const item = await make('item', root);
    Object.assign(item, { metadataEnvelope: garbage('carried'), unopened: true });
    await move(item, root);
    return [{ item, verdict: confirm, keys: [item.key] }];
});
await add('garbage over a carried name that would open', async ({ root, make, rename }) => {
    const item = await make('item', root);
    item.unopened = true;
    await rename(item, { envelope: garbage('after the carried one') });
    // Nothing goes back: no key is tried on the one kept either.
    return [{ item, verdict: repair({}), keys: [item.key] }];
});

await writeFile(
    fixture,
    `${JSON.stringify(
        {
            about: 'What a device makes of the keys and names kept when someone else’s move or rename replaced them (packages/crypto/src/drive/kept.ts and its twin in this crate). The format and the rules are in kept-cases.md. Written by packages/crypto/scripts/kept-cases.ts; every expected verdict and key is stated there by hand.',
            cases,
        },
        null,
        4,
    )}\n`,
);
