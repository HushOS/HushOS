import { writeFile } from 'node:fs/promises';
import { sha256 } from '@noble/hashes/sha2.js';
import { encode } from '../src/primitives/keys';
import {
    CAROL,
    DAVE,
    garbage,
    keptDrive,
    keyOf,
    type KeptDrive,
    type KeptDriveNode,
} from '../src/drive/kept-testkit';
import type {
    ReplacedAnswers,
    ReplacedAsk,
    ReplacedInput,
    ReplacedVerdict,
} from '../src/drive/replaced';

/*
 * Writes crates/hushos-core/fixtures/replaced-cases.json: what a manager's device is to make of what a
 * member's batch replaced (src/drive/replaced.ts and its twin). Every verdict, question and key is
 * stated here by hand; nothing is asked of the code they test. The format is in replaced-cases.md
 * beside it. The nonces come from a counter, so a run changes nothing unless a case did.
 * Run with `bun run --cwd packages/crypto fixtures:replaced`.
 */
const fixture = new URL(
    '../../../crates/hushos-core/fixtures/replaced-cases.json',
    import.meta.url,
);

let count = 0;
crypto.getRandomValues = ((out: Uint8Array) => {
    const bytes = sha256(new TextEncoder().encode(`replaced cases ${count++}`));
    for (let at = 0; at < out.length; at++) out[at] = bytes[at % 32]!;
    return out;
}) as typeof crypto.getRandomValues;

type Bare<T> = T extends unknown ? Omit<T, 'id' | 'changeSeq'> : never;
type Verdict = Bare<ReplacedVerdict>;
type Asked = {
    ask: Partial<Bare<ReplacedAsk>>;
    /* What the kept records asked about open with, and the item's own where the present one is lost. */
    keys: { key?: Uint8Array; name?: Uint8Array; versions?: Record<string, Uint8Array> };
    settles: [answers: Partial<ReplacedAnswers>, verdict: Verdict][];
};
type Expected = { item: KeptDriveNode } & (Asked | { verdict: Verdict });
const cases: unknown[] = [];

async function add(
    name: string,
    made: (
        drive: KeptDrive,
    ) => Promise<
        Expected[] | { expected: Expected[]; change: (input: ReplacedInput) => ReplacedInput }
    >,
) {
    const drive = await keptDrive(name, { family: true });
    const done = await made(drive);
    const { expected, change } = Array.isArray(done)
        ? { expected: done, change: (input: ReplacedInput) => input }
        : done;
    const input = change(drive.replaced(...expected.map(({ item }) => item)));
    const wrapped = <T extends { keyEpoch: number; keyEnvelope: string }>(key: T) => {
        const { keyEpoch, keyEnvelope, parentId, parentKeyEpoch } = key as T & {
            parentId: string;
            parentKeyEpoch: number;
        };
        return { keyEpoch, keyEnvelope, parentId, parentKeyEpoch };
    };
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
        ...(input.changing ? { changing: true } : {}),
        page: {
            ...input.page,
            above: input.page.above.map((item) => ({ ...item, keys: item.keys.map(wrapped) })),
            items: input.page.items.map((item) => ({
                ...item,
                keys: item.keys.map(wrapped),
                replaced: { ...item.replaced, keys: item.replaced.keys.map(wrapped) },
            })),
        },
        expected: expected.map((each) => {
            const id = { id: each.item.id, changeSeq: each.item.changeSeq };
            if ('verdict' in each) return { verdict: { ...id, ...each.verdict } };
            return {
                ask: {
                    ...id,
                    key: false,
                    name: null,
                    versions: [],
                    unsettled: null,
                    within: null,
                    ...each.ask,
                },
                keys: {
                    key: each.keys.key ? encode(each.keys.key) : null,
                    name: each.keys.name ? encode(each.keys.name) : null,
                    versions: Object.fromEntries(
                        Object.entries(each.keys.versions ?? {}).map(([at, key]) => [
                            at,
                            encode(key),
                        ]),
                    ),
                },
                settles: each.settles.map(([answers, verdict]) => ({
                    answers: { versions: {}, ...answers },
                    verdict: { ...id, ...verdict },
                })),
            };
        }),
    });
}
const confirm = { do: 'confirm' } as const;
const wait = (what: Extract<Verdict, { do: 'wait' }>['for']) =>
    ({ do: 'wait', for: what }) as const;
const back = (parts: Partial<Extract<Verdict, { do: 'put-back' }>>) =>
    ({
        do: 'put-back',
        key: false,
        name: null,
        versions: [],
        within: null,
        by: CAROL,
        ...parts,
    }) as const;
/* The present record opens; or opens with none of the item's keys, all of them being here; or may elsewhere. */
const opens = { opens: true, shut: false, by: [CAROL] };
const shut = { opens: false, shut: true, by: [CAROL] };
const unsure = { opens: false, shut: false, by: [CAROL] };
const name = (kept: typeof shut, version = 1, current = true) => ({ version, current, ...kept });
/* A file in a folder of the family's, with one version. */
async function aFile({ root, make, version }: KeptDrive) {
    const folder = await make('photos', root);
    const item = await make('item', folder);
    return { folder, item, first: await version(item, 'first') };
}

await add('sealed again as it was, once and three times', async (drive) => {
    const { item } = await aFile(drive);
    const other = await drive.make('folder', drive.root);
    await drive.batch(item);
    for (const by of [CAROL, DAVE, CAROL]) await drive.batch(other, { by });
    return [
        { item, verdict: confirm },
        { item: other, verdict: confirm },
    ];
});
await add('everything unreadable, the key among it', async (drive) => {
    const { item, first } = await aFile(drive);
    const { key } = item;
    await drive.batch(item, {
        key: garbage('key'),
        name: garbage('name'),
        versions: { [first.id]: garbage('version', 84) },
    });
    const { id } = first;
    return [
        {
            item,
            ask: { key: true, name: name(shut), versions: [{ id, ...shut }] },
            keys: { key, name: key, versions: { [id]: key } },
            settles: [
                // The stored file says so, or, for one nothing opens, its writer's signature.
                [{ versions: { [id]: 'kept' } }, back({ key: true, name: 1, versions: [id] })],
                [{ versions: { [id]: 'signed' } }, back({ key: true, name: 1, versions: [id] })],
                [{ versions: { [id]: 'unreachable' } }, wait('fetch')],
                [{}, wait('fetch')],
                // Never written, and still the rest goes back.
                [{ versions: { [id]: 'neither' } }, back({ key: true, name: 1 })],
            ],
        },
    ];
});
await add('the key fine, what is under it unreadable, by two people', async (drive) => {
    const { item, first } = await aFile(drive);
    const second = await drive.version(item, 'second');
    const { key } = item;
    await drive.batch(item, { versions: { [first.id]: garbage('first', 84) } });
    const next = item.nowKey;
    await drive.batch(item, {
        by: DAVE,
        versions: { [first.id]: garbage('again', 84), [second.id]: garbage('second', 84) },
    });
    if (next === item.nowKey) throw new Error('The same key.');
    const by = [CAROL, DAVE];
    return [
        {
            item,
            ask: {
                versions: [
                    { id: first.id, ...shut, by },
                    { id: second.id, ...shut, by },
                ],
            },
            keys: { versions: { [first.id]: key, [second.id]: key } },
            settles: [
                [
                    { versions: { [first.id]: 'kept', [second.id]: 'kept' } },
                    back({ versions: [first.id, second.id], by: null }),
                ],
                [
                    { versions: { [first.id]: 'neither', [second.id]: 'kept' } },
                    back({ versions: [second.id], by: null }),
                ],
                [{ versions: { [first.id]: 'neither', [second.id]: 'neither' } }, wait('file')],
                [{ versions: { [first.id]: 'kept', [second.id]: 'unreachable' } }, wait('fetch')],
            ],
        },
    ];
});
await add('another record that opens, in a version’s place', async (drive) => {
    const { item, first } = await aFile(drive);
    const { key } = item;
    await drive.batch(item);
    // As the changed record is: under the item's new key, for this version, with another content key.
    first.contentKeyEnvelope = await drive.record(item, first, keyOf('another file'));
    const { id } = first;
    return [
        {
            item,
            ask: { versions: [{ id, ...opens }] },
            keys: { versions: { [id]: key } },
            settles: [
                [{ versions: { [id]: 'present' } }, confirm],
                [{ versions: { [id]: 'kept' } }, back({ versions: [id] })],
                [{ versions: { [id]: 'neither' } }, wait('file')],
                // A signature doesn't say which of two that open is the file's.
                [{ versions: { [id]: 'signed' } }, wait('fetch')],
            ],
        },
    ];
});
await add('another name that opens, in the name’s place', async (drive) => {
    const { item } = await aFile(drive);
    const { key } = item;
    await drive.batch(item);
    item.metadataEnvelope = await drive.named(item.id, item.nowKey, 1, 'Something else');
    return [
        {
            item,
            ask: { name: name(opens) },
            keys: { name: key },
            settles: [
                [{ name: { attested: true, holds: true } }, confirm],
                [{ name: { attested: false, holds: true } }, back({ name: 1 })],
                [{ name: { attested: false, holds: false } }, wait('signature')],
                [{}, wait('signature')],
            ],
        },
    ];
});
await add('an unreadable name goes back whoever signed it', async (drive) => {
    const { item } = await aFile(drive);
    const { key } = item;
    await drive.batch(item, { name: garbage('name') });
    return [
        {
            item,
            ask: { name: name(shut) },
            keys: { name: key },
            settles: [
                [{ name: { attested: false, holds: false } }, back({ name: 1 })],
                [{}, back({ name: 1 })],
            ],
        },
    ];
});
await add('a name given since that opens stands, the kept one before it or not', async (drive) => {
    const { item } = await aFile(drive);
    await drive.batch(item, { name: garbage('name') });
    await drive.rename(item, { name: 'Given since' });
    return [{ item, verdict: confirm }];
});
await add('a name given since that nothing opens: the one before goes back', async (drive) => {
    const { item } = await aFile(drive);
    const { key } = item;
    await drive.batch(item, { name: garbage('name') });
    await drive.rename(item, { envelope: garbage('given since', 296) });
    return [
        {
            item,
            ask: { name: name(shut, 1, false) },
            keys: { name: key },
            settles: [[{}, back({ name: 1 })]],
        },
    ];
});
await add('the newest of the names before it that opens', async (drive) => {
    const { item } = await aFile(drive);
    await drive.batch(item);
    await drive.rename(item, { name: 'Second' });
    const { nowKey: key } = item;
    await drive.batch(item, { by: DAVE });
    await drive.rename(item, { envelope: garbage('third', 296) });
    await drive.batch(item, { name: garbage('fourth', 296) });
    await drive.rename(item, { envelope: garbage('fifth', 296) });
    return [
        {
            item,
            ask: { name: { ...name(shut, 2, false), by: [DAVE] } },
            keys: { name: key },
            settles: [[{}, back({ name: 2, by: DAVE })]],
        },
    ];
});
await add('a name nothing opens, and none before it that does', async (drive) => {
    const { item } = await aFile(drive);
    item.metadataEnvelope = garbage('from before', 296);
    await drive.batch(item, { name: garbage('from before', 296) });
    return [{ item, verdict: confirm }];
});
await add('a name and a version that a key change carried are tried with no key', async (drive) => {
    const { item, first } = await aFile(drive);
    const { key } = item;
    await drive.batch(item);
    item.unopened = first.unopened = true;
    const { id } = first;
    return [
        {
            item,
            ask: { name: name(shut), versions: [{ id, ...shut }] },
            keys: { name: key, versions: { [id]: key } },
            settles: [[{ versions: { [id]: 'signed' } }, back({ name: 1, versions: [id] })]],
        },
    ];
});
await add('a folder and what is in it, both under nothing', async (drive) => {
    const { folder, item, first } = await aFile(drive);
    const [outer, inner] = [folder.key, item.key];
    await drive.batch(folder, { key: garbage('folder'), name: garbage('its name') });
    // Sealed after it, under a folder's key nobody else has.
    await drive.batch(item);
    const { id } = first;
    return [
        {
            item: folder,
            ask: { key: true, name: name(shut) },
            keys: { key: outer, name: outer },
            settles: [[{}, back({ key: true, name: 1 })]],
        },
        {
            item,
            // The folder's key is out of reach, so nothing is certain of what is under it.
            ask: {
                key: true,
                name: name(unsure),
                versions: [{ id, ...unsure }],
                within: folder.id,
            },
            keys: { key: inner, name: inner, versions: { [id]: inner } },
            settles: [
                [
                    { versions: { [id]: 'kept' } },
                    back({ key: true, name: 1, versions: [id], within: folder.id }),
                ],
                [{ versions: { [id]: 'signed' } }, wait('fetch')],
            ],
        },
    ];
});
await add(
    'two folders under nothing: what is below goes back within the outer one',
    async (drive) => {
        const outer = await drive.make('outer', drive.root);
        const inner = await drive.make('inner', outer);
        const item = await drive.make('item', inner);
        const [first, second, third] = [outer.key, inner.key, item.key];
        for (const folder of [outer, inner]) await drive.batch(folder, { key: garbage(folder.id) });
        await drive.batch(item);
        const asked = (key: Uint8Array, within: string | null, kept = unsure) => ({
            ask: { key: true, name: name(kept), within },
            keys: { key, name: key },
            settles: [[{}, back({ key: true, name: 1, within })]] as Asked['settles'],
        });
        return [
            { item: outer, ...asked(first, null, shut) },
            { item: inner, ...asked(second, outer.id) },
            { item, ...asked(third, outer.id) },
        ];
    },
);
await add(
    'nothing kept of it opens, and its folder has no key: it waits for that',
    async (drive) => {
        const { folder, item } = await aFile(drive);
        const { key } = folder;
        await drive.batch(item, { manager: true });
        item.keyEnvelope = garbage('before');
        await drive.batch(item);
        item.replaced.keys.splice(1);
        await drive.batch(folder, { key: garbage('folder') });
        return [
            { item, verdict: wait('folder') },
            {
                item: folder,
                ask: { key: true, name: name(shut) },
                keys: { key, name: key },
                settles: [[{}, back({ key: true, name: 1 })]],
            },
        ];
    },
);
await add('the key its record was kept under isn’t on the page', async (drive) => {
    const { item } = await aFile(drive);
    await drive.batch(item);
    item.replaced.keys.length = 0;
    return [{ item, verdict: wait('key') }];
});
await add('not all of the way up is on the page', async (drive) => {
    const { folder, item } = await aFile(drive);
    await drive.batch(item, { name: garbage('name') });
    return {
        expected: [{ item, verdict: wait('folder') }],
        change: (input) => ({
            ...input,
            page: {
                ...input.page,
                above: input.page.above.filter(({ node }) => node.id !== folder.id),
            },
        }),
    };
});
await add(
    'a name given since, in a folder whose key is out of reach: the one before waits',
    async (drive) => {
        const { folder, item, first } = await aFile(drive);
        const [outer, inner] = [folder.key, item.key];
        await drive.batch(folder, { key: garbage('folder') });
        await drive.batch(item);
        await drive.rename(item, { name: 'Given since' });
        const { id } = first;
        return [
            {
                item: folder,
                ask: { key: true, name: name(shut) },
                keys: { key: outer, name: outer },
                settles: [[{}, back({ key: true, name: 1 })]],
            },
            {
                item,
                ask: {
                    key: true,
                    versions: [{ id, ...unsure }],
                    unsettled: 'name',
                    within: folder.id,
                },
                keys: { key: inner, versions: { [id]: inner } },
                settles: [
                    [
                        { versions: { [id]: 'kept' } },
                        back({ key: true, versions: [id], within: folder.id }),
                    ],
                ],
            },
        ];
    },
);
await add('an earlier key of the family’s that isn’t here', async (drive) => {
    const { root, make, batch, rekeyFamily } = drive;
    const item = await make('item', root);
    await batch(item, { name: garbage('name') });
    await rekeyFamily(root);
    root.prev = null;
    await drive.rewrap(item);
    return {
        expected: [{ item, verdict: wait('key') }],
        change: (input) => ({
            ...input,
            workspaceKeys: input.workspaceKeys.filter(({ version }) => version > 1),
        }),
    };
});
await add('the same, with the earlier key', async (drive) => {
    const { root, make, batch, rekeyFamily } = drive;
    const item = await make('item', root);
    const { key } = item;
    await batch(item, { name: garbage('name') });
    await rekeyFamily(root);
    root.prev = null;
    await drive.rewrap(item);
    return [
        {
            item,
            ask: { name: name(shut) },
            keys: { name: key },
            settles: [[{}, back({ name: 1 })]],
        },
    ];
});
await add('kept under a key that opens for nobody, all else here', async (drive) => {
    const { item } = await aFile(drive);
    // As from two batches, the first of which was never kept: there is nothing to put back.
    await drive.batch(item, { manager: true });
    item.keyEnvelope = garbage('before');
    await drive.batch(item);
    item.replaced.keys.splice(1);
    return [{ item, verdict: confirm }];
});
await add('in the Trash, or in a folder that is', async (drive) => {
    const { folder, item } = await aFile(drive);
    const other = await drive.make('other', drive.root);
    const fine = await drive.make('fine', folder);
    await drive.batch(item, { name: garbage('name') });
    await drive.batch(other, { name: garbage('name') });
    await drive.batch(fine);
    folder.trashedAt = other.trashedAt = '2026-12-22T00:00:00.000Z';
    return [
        { item, verdict: wait('trash') },
        { item: other, verdict: wait('trash') },
        // Nothing has to be written for this one.
        { item: fine, verdict: confirm },
    ];
});
await add('in the Trash, in a key change that is under way', async (drive) => {
    const { item } = await aFile(drive);
    const { key } = item;
    await drive.batch(item, { name: garbage('name') });
    item.trashedAt = '2026-12-22T00:00:00.000Z';
    return {
        change: (input) => ({ ...input, changing: true }),
        expected: [
            {
                item,
                ask: { name: name(shut) },
                keys: { name: key },
                settles: [[{}, back({ name: 1 })]],
            },
        ],
    };
});
await add('in a format of a later app, the item or a folder above it', async (drive) => {
    const { folder, item } = await aFile(drive);
    const [other, third] = [
        await drive.make('other', drive.root),
        await drive.make('third', drive.root),
    ];
    const later = await drive.version(third, 'later');
    for (const each of [item, other, third]) await drive.batch(each);
    folder.suite = other.suite = 2;
    later.contentSuite = 99;
    return [item, other, third].map((each) => ({ item: each, verdict: wait('format') }));
});
await add(
    'moved since, with a key that doesn’t open: the move is put right first',
    async (drive) => {
        const { item } = await aFile(drive);
        await drive.batch(item);
        await drive.move(item, drive.root, { envelope: garbage('moved') });
        return [{ item, verdict: wait('key') }];
    },
);
await add('on a page that is cut, one item and two', async (drive) => {
    const { item } = await aFile(drive);
    await drive.batch(item);
    return {
        // The same, but something of it may have been left out.
        expected: [{ item, verdict: wait('key') }],
        change: (input) => ({ ...input, page: { ...input.page, cut: true } }),
    };
});
await add('on a page that is cut, two items', async (drive) => {
    const { item } = await aFile(drive);
    const other = await drive.make('other', drive.root);
    await drive.batch(item);
    await drive.batch(other);
    return {
        expected: [
            { item, verdict: wait('alone') },
            { item: other, verdict: wait('alone') },
        ],
        change: (input) => ({ ...input, page: { ...input.page, cut: true } }),
    };
});

await writeFile(
    fixture,
    `${JSON.stringify(
        {
            about: 'What a manager’s device makes of what a member’s batch of a key change replaced in a family folder (packages/crypto/src/drive/replaced.ts and its twin in this crate). The format and the rules are in replaced-cases.md. Written by packages/crypto/scripts/replaced-cases.ts; every expected verdict, question and key is stated there by hand.',
            cases,
        },
        null,
        4,
    )}\n`,
);
