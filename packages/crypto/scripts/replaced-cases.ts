import { writeFile } from 'node:fs/promises';
import { sha256 } from '@noble/hashes/sha2.js';
import sodium from 'libsodium-wrappers';
import { historyKeyId, sealHistoryEntry, signHistoryList } from '../src/drive/history';
import { encode } from '../src/primitives/keys';
import {
    CAROL,
    DAVE,
    garbage,
    keptDrive,
    keyOf,
    OWNER,
    type KeptDrive,
    type KeptDriveNode,
} from '../src/drive/kept-testkit';
import type { ServedPast } from '../src/drive/replaced-history';
import { digestOf, lineOf, listOf } from '../src/drive/ring';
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

/* Who may close a file's past key, with the keys each has had: Dave's can't be told now. */
await sodium.ready;
const pairOf = (who: string) =>
    sodium.crypto_sign_seed_keypair(
        sha256(new TextEncoder().encode(`replaced cases: ${who} signs`)),
    );
const SIGNERS = [
    ...[OWNER, CAROL].map((userId) => ({
        userId,
        keys: [encode(pairOf(userId).publicKey)],
        linksLoaded: true,
    })),
    { userId: DAVE, unchecked: true },
];
const HERE = [OWNER, CAROL, DAVE];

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
        ...(input.page.items.some(({ past }) => past) ? { signers: SIGNERS, here: HERE } : {}),
        page: {
            ...input.page,
            above: input.page.above.map((item) => ({ ...item, keys: item.keys.map(wrapped) })),
            items: input.page.items.map((item) => ({
                ...item,
                keys: item.keys.map(wrapped),
                // As the server has them: the past names its versions, and their records are the item's.
                versions: item.versions.map((version) => {
                    const { signer, signature, rekey } =
                        item.past?.versions.find(({ id }) => id === version.id) ?? {};
                    return signer === undefined
                        ? version
                        : { ...version, signer, signature, ...(rekey ? { rekey } : {}) };
                }),
                ...(item.past
                    ? {
                          past: {
                              ...item.past,
                              versions: item.past.versions.map(({ id, keyId }) => ({ id, keyId })),
                          },
                      }
                    : {}),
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
                [{ name: { attested: false, holds: true, unsure: true } }, wait('unchecked')],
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
                [{ name: { attested: false, holds: false, unsure: true } }, wait('unchecked')],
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

/* ---- A file with past keys ---- */

type Past = {
    /* Whether its entry opens, and what it holds. */
    entry?: 'lost' | 'no list';
    by?: string;
    versions?: ServedPast['versions'];
};
type Kept = KeptDriveNode['versions'][number];
/* A version as the server says whose it is. */
const signed = (of: Kept, keyId: Uint8Array | null) => ({
    ...of,
    plaintextSize: null,
    signer: CAROL,
    signature: encode(sha256(new TextEncoder().encode(`${of.id} signed`))),
    keyId: keyId && encode(keyId),
});
/* The key a batch ended: `key`, which the file had at `epoch`, over `under`, closed since the last confirmation. */
async function closed(
    drive: KeptDrive,
    item: KeptDriveNode,
    { key, epoch, under }: { key: Uint8Array; epoch: number; under: Kept[] },
    said: Past = {},
): Promise<ServedPast> {
    const { workspaceId } = drive.replaced(item);
    const at = { workspaceId, nodeId: item.id };
    const keyId = await historyKeyId(key);
    const lines = await Promise.all(under.map((each) => lineOf(signed(each, null))));
    const listed = listOf(
        new Uint8Array(0),
        lines.map((line) => line!),
    );
    const by = said.by ?? CAROL;
    const { signature, statementDigest } = await signHistoryList(
        { version: 1, ...at, closes: { key: keyId }, signer: { userId: by, keyVersion: 1 } },
        under.length,
        await digestOf(listed),
        pairOf(by).privateKey,
    );
    const entry = {
        key,
        list: said.entry === 'no list' ? null : statementDigest,
        upgrade: null,
        reserved: null,
    };
    return {
        entries: [
            {
                keyId: encode(keyId),
                keyEnvelope:
                    said.entry === 'lost'
                        ? garbage('entry', 168)
                        : encode(
                              await sealHistoryEntry(
                                  { ...at, keyId, keyEpoch: item.keyEpoch },
                                  item.nowKey,
                                  entry,
                              ),
                          ),
                keyEpoch: item.keyEpoch,
                ofEpoch: epoch,
                waits: true,
                listed: encode(listed),
                signerId: by,
                signerKeyVersion: 1,
                signature: encode(signature),
                rest: said.versions ? '' : encode(listed),
            },
        ],
        kept: [],
        versions: said.versions ?? [],
    };
}
/* A page on which these items have a past, and these versions are earlier ones. */
const withPast =
    (pasts: Map<KeptDriveNode, ServedPast>, earlier: readonly Kept[]) =>
    (input: ReplacedInput): ReplacedInput => ({
        ...input,
        page: {
            ...input.page,
            items: input.page.items.map((item) => ({
                ...item,
                past: [...pasts].find(([{ id }]) => id === item.node.id)?.[1] ?? null,
                versions: item.versions.map((version) => ({
                    ...version,
                    ...(earlier.some(({ id }) => id === version.id)
                        ? { earlier: true as const }
                        : {}),
                })),
            })),
        },
    });
/*
 * A file whose first version a change from before past keys sealed again, `first` under `mid`; the next change then
 * ended that key and left the version under it.
 */
async function aPast(drive: KeptDrive, how: { by?: string; second?: string } = {}) {
    const { folder, item, first } = await aFile(drive);
    const { key: before } = item;
    await drive.batch(item, { by: how.by });
    const mid = { key: item.nowKey, epoch: item.keyEpoch, under: [first] };
    await drive.batch(item, {
        by: how.second,
        versions: { [first.id]: first.contentKeyEnvelope },
    });
    return { folder, item, first, before, mid };
}
const page = (item: KeptDriveNode, past: ServedPast, earlier: readonly Kept[]) =>
    withPast(new Map([[item, past]]), earlier);

await add('an earlier version under a past key, sealed there as it was', async (drive) => {
    const { item, first, mid } = await aPast(drive);
    return {
        expected: [{ item, verdict: confirm }],
        change: page(item, await closed(drive, item, mid), [first]),
    };
});
await add('the same, though a key change marked it as opening with nothing', async (drive) => {
    const { item, first, mid } = await aPast(drive);
    first.unopened = true;
    return {
        expected: [{ item, verdict: confirm }],
        change: page(item, await closed(drive, item, mid), [first]),
    };
});
// The first of these two, with the folder in a format of a later app and the past key without a name: its past keys
// aren't looked into. An input that the comparison of the twins found.
{
    const later = structuredClone(cases.at(-2)) as Record<'name' | 'expected', unknown> & {
        page: ReplacedInput['page'];
    };
    const item = later.page.items[0]!;
    later.name = 'the first, its past key without a name, in a folder in a format of a later app';
    later.page.above[0].node.envelopeSuite = 2;
    item.past.entries[0].keyId = '';
    later.expected = [
        { verdict: { id: item.node.id, changeSeq: item.node.changeSeq, ...wait('format') } },
    ];
    cases.push(later);
}
await add('another record that opens there, in an earlier version’s place', async (drive) => {
    const { item, first } = await aFile(drive);
    const { key: before } = item;
    await drive.batch(item);
    first.contentKeyEnvelope = await drive.record(item, first, keyOf('another file'));
    const mid = { key: item.nowKey, epoch: item.keyEpoch, under: [first] };
    await drive.batch(item, { versions: { [first.id]: first.contentKeyEnvelope } });
    const { id } = first;
    return {
        expected: [
            {
                item,
                ask: { versions: [{ id, ...opens }] },
                keys: { versions: { [id]: before } },
                settles: [
                    [{ versions: { [id]: 'present' } }, confirm],
                    [{ versions: { [id]: 'kept' } }, back({ versions: [id] })],
                    [{ versions: { [id]: 'signed' } }, wait('fetch')],
                ],
            },
        ],
        change: page(item, await closed(drive, item, mid), [first]),
    };
});
await add(
    'an earlier version that opens with none of the keys, past ones among them',
    async (drive) => {
        const { item, first, before, mid } = await aPast(drive);
        const past = await closed(drive, item, { ...mid, under: [] });
        first.contentKeyEnvelope = garbage('version', 84);
        const { id } = first;
        return {
            expected: [
                {
                    item,
                    ask: { versions: [{ id, ...shut }] },
                    keys: { versions: { [id]: before } },
                    settles: [
                        [{ versions: { [id]: 'signed' } }, back({ versions: [id] })],
                        [{ versions: { [id]: 'neither' } }, wait('file')],
                    ],
                },
            ],
            change: page(item, past, [first]),
        };
    },
);
await add('the same where a past key isn’t here: it may open with that one', async (drive) => {
    const { item, first, before, mid } = await aPast(drive);
    // The key it ended was kept, and its own way there isn't on the page.
    const [own] = item.replaced.keys;
    item.replaced.keys.push({ ...own!, keyEpoch: mid.epoch, parentId: DAVE });
    const past = await closed(drive, item, { ...mid, under: [] }, { entry: 'lost' });
    first.contentKeyEnvelope = garbage('version', 84);
    const { id } = first;
    return {
        expected: [
            {
                item,
                ask: { versions: [{ id, ...unsure }], unsettled: 'key' },
                keys: { versions: { [id]: before } },
                settles: [
                    [{ versions: { [id]: 'signed' } }, wait('fetch')],
                    [{ versions: { [id]: 'kept' } }, back({ versions: [id] })],
                    [{ versions: { [id]: 'neither' } }, wait('key')],
                ],
            },
        ],
        change: page(item, past, [first]),
    };
});
await add('a past key of a file whose folder’s key is out of reach', async (drive) => {
    const { folder, item, first, before, mid } = await aPast(drive);
    const { key: outer } = folder;
    await drive.batch(folder, { key: garbage('folder') });
    // Sealed after it, under a folder's key nobody else has.
    await drive.batch(item, { versions: { [first.id]: first.contentKeyEnvelope } });
    const past = await closed(drive, item, mid);
    const { id } = first;
    return {
        expected: [
            {
                item: folder,
                ask: { key: true, name: name(shut) },
                keys: { key: outer, name: outer },
                settles: [[{}, back({ key: true, name: 1 })]],
            },
            {
                item,
                // The file's own key isn't here, so its past keys can't be compared yet.
                ask: {
                    key: true,
                    name: name(unsure),
                    versions: [{ id, ...unsure }],
                    within: folder.id,
                    unsettled: 'key',
                },
                // The first of each that was replaced since it was last confirmed.
                keys: { key: before, name: before, versions: { [id]: before } },
                settles: [
                    [
                        { versions: { [id]: 'kept' } },
                        back({ key: true, name: 1, versions: [id], within: folder.id }),
                    ],
                    [{ versions: { [id]: 'signed' } }, wait('fetch')],
                ],
            },
        ],
        change: page(item, past, [first]),
    };
});
const PAST = { past: true } as const;
await add('a past key’s entry that names no list, and all else as it was', async (drive) => {
    const { item, first, mid } = await aPast(drive);
    return {
        expected: [
            {
                item,
                ask: { past: { by: [CAROL, CAROL] } },
                keys: {},
                settles: [[{}, back(PAST)]],
            },
        ],
        change: page(item, await closed(drive, item, mid, { entry: 'no list' }), [first]),
    };
});
await add('the same after two people’s changes: nobody is named', async (drive) => {
    const { item, first, mid } = await aPast(drive, { second: DAVE });
    return {
        expected: [
            {
                item,
                ask: { past: { by: [CAROL, DAVE, CAROL, DAVE] } },
                keys: {},
                settles: [[{}, back({ ...PAST, by: null })]],
            },
        ],
        change: page(item, await closed(drive, item, mid, { entry: 'no list' }), [first]),
    };
});
await add('a past key’s entry and the name, both to go back', async (drive) => {
    const { item, first, mid, before } = await aPast(drive);
    const past = await closed(drive, item, mid, { entry: 'no list' });
    item.metadataEnvelope = garbage('name', 296);
    return {
        expected: [
            {
                item,
                ask: { name: name(shut), past: { by: [CAROL, CAROL] } },
                keys: { name: before },
                settles: [[{}, back({ ...PAST, name: 1 })]],
            },
        ],
        change: page(item, past, [first]),
    };
});
await add('a past key’s entry, while the present version’s file can’t be asked', async (drive) => {
    const { item, first } = await aFile(drive);
    const { key } = item;
    await drive.batch(item);
    first.contentKeyEnvelope = await drive.record(item, first, keyOf('another file'));
    const gone = { key: keyOf('one before'), epoch: 1, under: [] };
    const past = await closed(drive, item, gone, { entry: 'no list' });
    const { id } = first;
    return {
        expected: [
            {
                item,
                ask: { versions: [{ id, ...opens }], past: { by: [CAROL, CAROL] } },
                keys: { versions: { [id]: key } },
                settles: [
                    [{ versions: { [id]: 'unreachable' } }, wait('fetch')],
                    [{ versions: { [id]: 'present' } }, back(PAST)],
                    [{ versions: { [id]: 'neither' } }, back(PAST)],
                    [{ versions: { [id]: 'kept' } }, back({ ...PAST, versions: [id] })],
                ],
            },
        ],
        change: page(item, past, []),
    };
});
await add('a past key’s entry of something in the Trash', async (drive) => {
    const { item, first, mid } = await aPast(drive);
    item.trashedAt = '2026-12-22T00:00:00.000Z';
    return {
        expected: [{ item, verdict: wait('trash') }],
        change: page(item, await closed(drive, item, mid, { entry: 'no list' }), [first]),
    };
});
await add('a past key’s list whose signer can’t be told now', async (drive) => {
    const { item, first, mid } = await aPast(drive);
    return {
        expected: [{ item, verdict: wait('list') }],
        change: page(item, await closed(drive, item, mid, { by: DAVE }), [first]),
    };
});
await add(
    'and another version under a key that nobody has: the list is what is said',
    async (drive) => {
        const { item, first, mid } = await aPast(drive);
        const lost = await drive.version(item, 'lost', { key: keyOf('nobody has') });
        const versions = [signed(first, await historyKeyId(mid.key)), signed(lost, null)];
        return {
            expected: [{ item, verdict: wait('list') }],
            change: page(item, await closed(drive, item, mid, { by: DAVE, versions }), [
                first,
                lost,
            ]),
        };
    },
);
await add('a version under a key that nobody has, and all else as it was', async (drive) => {
    const { item, first, mid } = await aPast(drive);
    const lost = await drive.version(item, 'lost', { key: keyOf('nobody has') });
    const versions = [signed(first, await historyKeyId(mid.key)), signed(lost, null)];
    return {
        expected: [{ item, verdict: wait('unnamed') }],
        change: page(item, await closed(drive, item, mid, { versions }), [first, lost]),
    };
});
await add('and the name to go back: that one does, and what waits is still said', async (drive) => {
    const { item, first, mid, before } = await aPast(drive);
    const lost = await drive.version(item, 'lost', { key: keyOf('nobody has') });
    const versions = [signed(first, await historyKeyId(mid.key)), signed(lost, null)];
    const past = await closed(drive, item, mid, { versions });
    item.metadataEnvelope = await drive.named(item.id, item.nowKey, 1, 'Something else');
    return {
        expected: [
            {
                item,
                ask: { name: name(opens), unsettled: 'unnamed' },
                keys: { name: before },
                settles: [
                    [{ name: { attested: true, holds: true } }, wait('unnamed')],
                    [{ name: { attested: false, holds: false } }, wait('unnamed')],
                    [{ name: { attested: false, holds: true } }, back({ name: 1 })],
                ],
            },
        ],
        change: page(item, past, [first, lost]),
    };
});

/* Files whose stored pieces are checked (suite 4): compared as any other. */
await add('a file in suite 4, sealed again as it was', async (drive) => {
    const { item } = await aFile(drive);
    await drive.version(item, 'checked', { suite: 4 });
    for (const by of [CAROL, DAVE]) await drive.batch(item, { by });
    return [{ item, verdict: confirm }];
});
await add('a file in suite 4 and noise over its record', async (drive) => {
    const item = await drive.make('item', drive.root);
    const { id } = await drive.version(item, 'checked', { suite: 4 });
    const { key } = item;
    await drive.batch(item, { versions: { [id]: garbage('a record', 120) } });
    return [
        {
            item,
            ask: { versions: [{ id, ...shut }] },
            keys: { versions: { [id]: key } },
            settles: [
                [{ versions: { [id]: 'kept' } }, back({ versions: [id] })],
                [{ versions: { [id]: 'signed' } }, back({ versions: [id] })],
                [{ versions: { [id]: 'neither' } }, wait('file')],
                [{ versions: { [id]: 'unreachable' } }, wait('fetch')],
            ],
        },
    ];
});
await add('a file in suite 4 and another record that opens in its place', async (drive) => {
    const item = await drive.make('item', drive.root);
    const made = await drive.version(item, 'checked', { suite: 4 });
    const { key } = item;
    await drive.batch(item);
    made.contentKeyEnvelope = await drive.record(item, made, keyOf('another content key'));
    return [
        {
            item,
            ask: { versions: [{ id: made.id, ...opens }] },
            keys: { versions: { [made.id]: key } },
            settles: [
                [{ versions: { [made.id]: 'kept' } }, back({ versions: [made.id] })],
                [{ versions: { [made.id]: 'present' } }, confirm],
                [{ versions: { [made.id]: 'unreachable' } }, wait('fetch')],
            ],
        },
    ];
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
