import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { decode, encode } from '../primitives/keys';
import { historyListBy } from './history';
import { garbage, idOf, keptDrive } from './kept-testkit';
import {
    judgeReplaced,
    settleReplaced,
    type ReplacedAnswers,
    type ReplacedAsk,
    type ReplacedInput,
    type ReplacedVerdict,
} from './replaced';
import { withRows } from './past-testkit';
import { listedBytes, MOST_WITH_A_FILE } from './ring';

type Case = {
    name: string;
    workspaceId: string;
    workspaceKeys: { version: number; key: string }[];
    family: { version: number; topKey: string } | null;
    page: ReplacedInput['page'];
    changing?: boolean;
    tries?: number;
    /* Where an item has past keys: whose signature may close one, and who is on the member list now. */
    signers?: ({ userId: string } & (
        | { unchecked: true }
        | { keys: string[]; linksLoaded: boolean }
    ))[];
    here?: string[];
    expected: (
        | { verdict: ReplacedVerdict }
        | {
              ask: ReplacedAsk;
              keys: { key: string | null; name: string | null; versions: Record<string, string> };
              settles: { answers: ReplacedAnswers; verdict: ReplacedVerdict }[];
          }
    )[];
};
/* What no honest server sends beside a kept page; the core's twin refuses the same (tests/replaced_cases.rs). */
const PARTS = {
    'two records for one version': (item: Item) =>
        item.replaced.parts.push(item.replaced.parts[1]!),
    'two for one name': (item: Item) => item.replaced.parts.push(item.replaced.parts[0]!),
    'a name’s before the first': (item: Item) => (item.replaced.parts[0]!.metadataVersion = 0),
    'a name’s after the item’s': (item: Item) =>
        (item.replaced.parts[0]!.metadataVersion = item.node.metadataVersion + 1),
    'of a name and a version': (item: Item) =>
        (item.replaced.parts[0]!.versionId = item.replaced.parts[1]!.versionId),
    'of neither': (item: Item) => (item.replaced.parts[0]!.metadataVersion = null),
    'an id in capitals': (item: Item) =>
        (item.replaced.parts[1]!.versionId = item.replaced.parts[1]!.versionId!.toUpperCase()),
    'one version twice': (item: Item) => item.versions.push(item.versions[0]!),
};
type Served = ReplacedInput['page']['items'][number];
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Item = {
    node: Served['node'];
    versions: Served['versions'][number][];
    replaced: { parts: Mutable<Served['replaced']['parts'][number]>[] };
};

/* The same cases the core's twin reads; what each expects is stated by hand in scripts/replaced-cases.ts. */
const { cases } = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/replaced-cases.json', import.meta.url),
        'utf8',
    ),
) as { cases: Case[] };

const judge = ({ workspaceKeys, family, signers, here, ...input }: Omit<Case, 'expected'>) =>
    judgeReplaced({
        ...input,
        page: {
            ...input.page,
            items: input.page.items.map((item) => ({
                ...item,
                past: item.past && withRows(item.past, item.versions),
            })),
        },
        checked: (nodeId, { keyId, listed, signature, signerId, signerKeyVersion }) => {
            const signer = signers!.find(({ userId }) => userId === signerId) ?? null;
            const list = {
                version: 1,
                workspaceId: input.workspaceId,
                nodeId,
                closes: { key: decode(keyId) },
                signer: { userId: signerId, keyVersion: signerKeyVersion },
            };
            const by =
                signer &&
                ('unchecked' in signer
                    ? ('unchecked' as const)
                    : { ...signer, keys: signer.keys.map((key) => decode(key)) });
            return historyListBy(list, listedBytes(listed), decode(signature), by);
        },
        here: (userId) => here!.includes(userId),
        workspaceKeys: workspaceKeys.map(({ version, key }) => ({ version, key: decode(key) })),
        family: family && { version: family.version, topKey: decode(family.topKey) },
    });

test.each(Object.entries(PARTS))('a page with %s is refused whole', async (_, edit) => {
    const { expected: _expected, ...input } = structuredClone(cases[0]!);
    await expect(judge(input)).resolves.toBeDefined();
    edit(input.page.items[0]! as unknown as Item);
    await expect(judge(input)).rejects.toThrow('This folder’s keys changed.');
});

test.each(cases)('$name', async ({ expected, ...input }) => {
    const { verdicts, asks, held } = await judge(input);
    expect(verdicts).toEqual(expected.flatMap((each) => ('verdict' in each ? [each.verdict] : [])));
    const questions = expected.flatMap((each) => ('ask' in each ? [each] : []));
    expect(asks).toEqual(questions.map(({ ask }) => ask));
    for (const { ask, keys, settles } of questions) {
        const has = held.get(ask.id)!;
        expect({
            key: has.key && encode(has.key),
            name: has.name && encode(has.name.key),
            versions: Object.fromEntries(
                [...has.versions].map(([id, { key }]) => [id, encode(key)]),
            ),
        }).toEqual(keys);
        for (const { answers, verdict } of settles)
            expect(settleReplaced(ask, answers)).toEqual(verdict);
    }
});

test('a file with more past keys or versions than a key change takes waits, and nothing is compared', async () => {
    const { expected: _, ...input } = structuredClone(
        cases.find(
            ({ name }) => name === 'a past key’s entry that names no list, and all else as it was',
        )!,
    );
    const [item] = input.page.items;
    const past = item!.past!;
    const [entry] = past.entries;
    const keyId = (n: number) => encode(Uint8Array.of(n >> 8, n, ...new Uint8Array(14)));
    const row = { keyEnvelope: null, waits: false } as const;
    const rows = {
        entries: (n: number) => ({ ...entry!, ...row, keyId: keyId(n) }),
        kept: (n: number) => ({ keyId: keyId(n), keyEnvelope: garbage('kept', 168), keyEpoch: 1 }),
        versions: () => ({ id: item!.versions[0]!.id, keyId: null }),
    };
    const before = await judge(input);
    expect(before.asks).toHaveLength(1);
    for (const field of ['entries', 'kept', 'versions'] as const) {
        const list = past[field] as unknown[];
        const had = [...list];
        for (let n = had.length; n < MOST_WITH_A_FILE; n++) list.push(rows[field](n));
        expect((await judge(input)).asks, field).toEqual(before.asks);
        list.push(rows[field](MOST_WITH_A_FILE));
        const { asks, verdicts } = await judge(input);
        expect(asks, field).toEqual([]);
        expect(verdicts, field).toEqual([expect.objectContaining({ do: 'wait', for: 'unnamed' })]);
        list.splice(0, list.length, ...had);
    }
});

test('an earlier version that opens with nothing may be under a past key that isn’t here: its file is asked', async () => {
    const drive = await keptDrive('earlier', { family: true });
    const item = await drive.make('item', drive.root);
    const version = await drive.version(item, 'first');
    const shut = garbage('version', 84);
    for (let batch = 0; batch < 3; batch++)
        await drive.batch(item, { versions: { [version.id]: shut } });
    const judged = async (missing: boolean) => {
        const input = drive.replaced(item);
        const [served] = input.page.items;
        const { keys } = served!.replaced;
        // A wrap of a key it had, under one of the folder's that nobody here has.
        const keyEpoch = served!.node.keyEpoch - 1;
        const lost = { ...keys[0]!, keyEpoch, parentId: idOf('gone'), parentKeyEpoch: 1 };
        const past = {
            entries: [
                {
                    keyId: encode(new Uint8Array(16)),
                    keyEnvelope: garbage('entry', 168),
                    keyEpoch: served!.node.keyEpoch,
                    ofEpoch: keyEpoch,
                    waits: false,
                    listed: '',
                    signature: garbage('signature', 64),
                    signerId: idOf('manager'),
                    signerKeyVersion: 1,
                    rest: null,
                },
            ],
            kept: [],
            versions: [],
        };
        const { asks } = await judgeReplaced({
            ...input,
            page: {
                ...input.page,
                items: [
                    {
                        ...served!,
                        past,
                        versions: [{ ...served!.versions[0]!, earlier: true }],
                        replaced: { ...served!.replaced, keys: missing ? [...keys, lost] : keys },
                    },
                ],
            },
        });
        return asks[0]!.versions[0];
    };
    expect(await judged(false)).toMatchObject({ opens: false, shut: true });
    expect(await judged(true)).toMatchObject({ opens: false, shut: false });
});
