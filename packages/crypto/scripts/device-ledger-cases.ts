import { writeFile } from 'node:fs/promises';
import { sealMetadata, wrapNodeKey } from '../src/drive/drive';
import { signedJson } from '../src/groups/family-v3-fixture-testkit';
import { upgrade } from '../src/groups/family-v3-testkit';
import {
    AREA,
    AREA_SEED,
    CHECKED,
    GROUP,
    OTHER_AREA,
    OTHER_AREA_SEED,
    OTHER_GROUP,
    acceptedTo,
    areaKeyAt,
    history,
    keyRowAt,
    mlDsaKeysOf,
    pattern,
    person,
    rootKeyAt,
    servedKeysOf,
    tombstoneAt,
    type History,
} from '../src/groups/group-testkit';
import { pinAfter } from '../src/groups/group-trust';
import { groupKeyPair, rosterDigest, signGroupSuccession } from '../src/groups/groups';
import { keptAreaContext, sealDeviceRecord, sealKeptArea } from '../src/groups/session-groups';
import { deriveId } from '../src/primitives/ids';
import { encode } from '../src/primitives/keys';
import type { GroupPin } from '../src/trust/pins';

/*
 * A family read from what a device kept, before the server is asked (docs/family-fast-open-design.md,
 * section 3), for both languages: `src/groups/device-ledger-cases.test.ts` and
 * `crates/hushos-core/tests/device_ledger_cases.rs` read the same file. Every expected answer is
 * stated here by hand and never taken from the code under test. Seals and signatures use fresh
 * randomness, so a run changes the whole file. `bun run fixtures:device-ledger` at the root writes it.
 */

const FAMILY = 'Lindqvist';
const root = pattern(32, 9);
const [maya, sam, kim] = [await person(1), await person(2), await person(3)];
const [maya3, sam3, kim3] = [
    (await upgrade(maya)).next,
    (await upgrade(sam)).next,
    (await upgrade(kim)).next,
];
const people = [maya, sam, kim, maya3, sam3, kim3];
const USER = kim.userId;

/* The family's other folder, which a later list retires. */
const PHOTOS_SEED = encode(pattern(16, 62));
const PHOTOS = await deriveId('workspace', GROUP, PHOTOS_SEED);
const sorted = <T extends { workspaceId: string }>(rows: T[]) =>
    rows.sort((a, b) => (a.workspaceId < b.workspaceId ? -1 : 1));

/* ------------------------------------------------------------------------- */
/* The family's lists, while its members move to identity version 3           */
/* ------------------------------------------------------------------------- */

const members = (m = maya, s = sam, k = kim, status: 'active' | 'left' = 'active') => [
    m.entry(['billing', 'members']),
    s.entry(['members']),
    k.entry([], 1, status),
];
async function family() {
    const h = await history('family', {
        format: 2,
        areas: sorted([await keyRowAt(AREA, 1), await keyRowAt(PHOTOS, 1)]),
    });
    await h.roster(maya, members()); // 1: everybody on version 2
    await h.roster(maya, members(maya3)); // 2: Maya's version 3 keys go in
    return h;
}
const h = await family();
await h.roster(maya3, members(maya3), 1, [await keyRowAt(AREA, 2)]); // 3: Maya on 3, Sam and Kim on 2
const [old, next] = [h.keys[0]!, await groupKeyPair(pattern(64, 92), 'ml-dsa-87')];
h.successions.push(
    await signGroupSuccession(
        {
            groupId: GROUP,
            oldVersion: 1,
            newVersion: 2,
            oldEd25519PublicKey: old.publicKey.ed25519PublicKey,
            oldMlDsaPublicKey: old.publicKey.mlDsaPublicKey,
            newEd25519PublicKey: next.publicKey.ed25519PublicKey,
            newMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
            lastRosterVersion: 3,
            lastRosterDigest: await rosterDigest(h.rosters[2]!.statement),
            signerUserId: maya.userId,
        },
        old,
        maya3.signer,
    ),
);
h.keys.push(next);
await h.roster(sam, members(maya3, sam3, kim3)); // 4: all on 3, under the larger family key
await h.roster(maya3, members(maya3, sam3, kim3), 2, [tombstoneAt(PHOTOS, 2)]); // 5: Photos deleted
await h.roster(maya3, members(maya3, sam3, kim3, 'left'), 2, [await keyRowAt(AREA, 3)]); // 6: Kim out

/* The same family up to its second list, then another third one. */
const other = await family();
await other.roster(
    maya3,
    members(maya3, sam),
    1,
    sorted([await keyRowAt(AREA, 2), await keyRowAt(PHOTOS, 2)]),
);
/* A family from before lists named its top folders. */
const early = await history('family', { format: 1 });
await early.roster(maya, members());

const chainOf = (of: History, list: number) => acceptedTo(of, list, people);
const pinOf = async (of: History, list: number, areas: Record<string, number> = {}) => ({
    ...(await pinAfter([], await chainOf(of, list), CHECKED)),
    areas,
});

/* ------------------------------------------------------------------------- */
/* What the device kept                                                       */
/* ------------------------------------------------------------------------- */

const recordOf = async (of: History, list: number, pin?: GroupPin) => ({
    v: 1,
    cache: (await chainOf(of, list)).cache,
    pin: pin ?? (await pinOf(of, list)),
});
const seal = (value: unknown, by = root, groupId = GROUP, user = USER) =>
    sealDeviceRecord(by, user, groupId, 'chains', value);
const third = await recordOf(h, 3);
const damaged = (envelope: string) =>
    envelope.slice(0, 80) + (envelope[80] === 'A' ? 'B' : 'A') + envelope.slice(81);
const records = {
    'list 1': await seal(await recordOf(h, 1)),
    'list 3': await seal(third),
    'list 4': await seal(await recordOf(h, 4)),
    'list 5': await seal(await recordOf(h, 5)),
    'list 6': await seal(await recordOf(h, 6)),
    'list 3 with a later pin': await seal({ ...third, pin: await pinOf(h, 4) }),
    'list 3 with no list': await seal({ ...third, cache: null }),
    'list 3 of a later form': await seal({ ...third, v: 2 }),
    'list 3 with its own form unknown': await seal({
        ...third,
        cache: { ...third.cache, cacheVersion: 3 },
    }),
    'list 3 under another account key': await seal(third, pattern(32, 10)),
    'list 3 of another account': await seal(third, root, GROUP, sam.userId),
    'list 3 sealed for another family': await seal(third, root, OTHER_GROUP),
    'list 3 damaged': damaged(await seal(third)),
    'names no top folders': await seal(await recordOf(early, 1)),
};

const guards = {
    'list 1': await pinOf(h, 1),
    'list 3': await pinOf(h, 3, { [AREA]: 2, [PHOTOS]: 1 }),
    'list 4': await pinOf(h, 4, { [AREA]: 2, [PHOTOS]: 1 }),
    'list 5': await pinOf(h, 5, { [AREA]: 2, [PHOTOS]: 1 }),
    'list 6': await pinOf(h, 6),
    'list 3, another history': await pinOf(other, 3),
    'list 3, other first keys': {
        ...(await pinOf(h, 3)),
        firstEd25519PublicKey: next.publicKey.ed25519PublicKey,
    },
    'list 3, a later folder key': await pinOf(h, 3, { [AREA]: 3 }),
    'names no top folders': await pinOf(early, 1),
};

type Said = { user?: string; group?: string; workspaceId?: string; version?: number };
async function keep(
    workspaceId: string,
    version: number,
    /* What it is sealed with, and what it is sealed for, when they are not what it says it is. */
    over: { idSeed?: string; key?: Uint8Array; under?: Uint8Array<ArrayBuffer>; as?: Said } = {},
) {
    const { user = USER, group = GROUP, ...at } = over.as ?? {};
    const context = keptAreaContext(
        user,
        group,
        at.workspaceId ?? workspaceId,
        at.version ?? version,
    );
    const envelope = await sealKeptArea(over.under ?? root, context, {
        idSeed: over.idSeed ?? (workspaceId === PHOTOS ? PHOTOS_SEED : AREA_SEED),
        family: FAMILY,
        key: over.key ?? areaKeyAt(workspaceId, version),
    });
    return { workspaceId, keyVersion: version, envelope };
}
const second = await keep(AREA, 2);
const first = await keep(AREA, 1);
const kept = {
    'files 1': first,
    'files 1, said to be 2': { ...first, keyVersion: 2 },
    'files 1, sealed as 2': await keep(AREA, 2, { key: areaKeyAt(AREA, 1) }),
    'files 2': second,
    'files 2, said to be 3': { ...second, keyVersion: 3 },
    'files 2, damaged': { ...second, envelope: damaged(second.envelope) },
    'files 2, of another account': await keep(AREA, 2, { as: { user: sam.userId } }),
    'files 2, of another family': await keep(AREA, 2, { as: { group: OTHER_GROUP } }),
    'files 2, of another folder': await keep(AREA, 2, { as: { workspaceId: PHOTOS } }),
    'files 2, under another account key': await keep(AREA, 2, { under: pattern(32, 10) }),
    'files 2, with a key cut short': await keep(AREA, 2, { key: areaKeyAt(AREA, 2).slice(0, 31) }),
    'files 2, with another seed': await keep(AREA, 2, { idSeed: PHOTOS_SEED }),
    'files 2, with no seed': await keep(AREA, 2, { idSeed: 7 as never }),
    'files 3': await keep(AREA, 3),
    'photos 1': await keep(PHOTOS, 1),
    'another family’s folder': await keep(OTHER_AREA, 1, { idSeed: OTHER_AREA_SEED }),
};

/* ------------------------------------------------------------------------- */
/* What there is to read                                                      */
/* ------------------------------------------------------------------------- */

const node = (n: number) => `0e0e0e0e-0e0e-4e0e-8e0e-${n.toString(16).padStart(12, '0')}`;
async function row(
    workspaceId: string,
    id: string,
    parent: { id: string; key: Uint8Array; epoch: number },
    own: { key: Uint8Array; epoch: number },
    name: string,
) {
    return {
        workspaceId,
        id,
        parentId: parent.id,
        parentKeyEpoch: parent.epoch,
        keyEpoch: own.epoch,
        keyEnvelope: encode(
            await wrapNodeKey(own.key, parent.key, {
                workspaceId,
                nodeId: id,
                parentId: parent.id,
                parentKeyEpoch: parent.epoch,
                keyEpoch: own.epoch,
            }),
        ),
        metadataVersion: 1,
        metadataEnvelope: encode(
            await sealMetadata({ name }, own.key, { workspaceId, nodeId: id, metadataVersion: 1 }),
        ),
    };
}
const top = (workspaceId: string, version: number, id: string, name: string, key?: Uint8Array) =>
    row(
        workspaceId,
        id,
        { id: workspaceId, key: areaKeyAt(workspaceId, version), epoch: version },
        { key: key ?? rootKeyAt(workspaceId, version), epoch: version },
        name,
    );
const letters = pattern(32, 200);
const files = { id: node(1), key: rootKeyAt(AREA, 2), epoch: 2 };
const rows = {
    files: await top(AREA, 2, files.id, 'Family files'),
    letter: await row(AREA, node(2), files, { key: letters, epoch: 1 }, 'letter.txt'),
    'files before the key change': await top(AREA, 1, files.id, 'Old name'),
    /* Made by somebody with the folder's key, in place of the top folder the list names. */
    'a planted top folder': await top(AREA, 2, node(3), 'Planted', pattern(32, 201)),
    'a letter under a key the folder never had': await row(
        AREA,
        node(4),
        { ...files, key: pattern(32, 202) },
        { key: letters, epoch: 1 },
        'forged.txt',
    ),
    photos: await top(PHOTOS, 1, node(5), 'Photos'),
};

/* ------------------------------------------------------------------------- */
/* The cases                                                                  */
/* ------------------------------------------------------------------------- */

const OLDER = 'This is an older member list than this device has seen.';
const SPLIT = 'This family’s member list was shown differently to this device.';
const NOT_CHECKED = 'Check the family’s member list first.';
const UNREADABLE = 'This saved family record could not be opened on this account.';
const BAD_LIST = 'Invalid member list cache.';

type Case = {
    name: string;
    /*
     * Lists the server serves first, one after another, each up to this one and held to the same guard;
     * and whether it is accepted.
     */
    serves?: { list: 1 | 2 | 3; accepted: boolean }[];
    record: keyof typeof records;
    guard: keyof typeof guards;
    areas: (keyof typeof kept)[];
    /* The folders that open, or why nothing of the family does. */
    opens: string[] | { refused: string };
    /* Read in this order: the name of each, or null for one that doesn't open. */
    reads?: [keyof typeof rows, string | null][];
};
const FILES: Case['reads'] = [
    ['letter', null], // before the folder it is in
    ['files', 'Family files'],
    ['letter', 'letter.txt'],
    ['a planted top folder', null],
    ['a letter under a key the folder never had', null],
    ['files before the key change', null],
];
const refuse = (
    name: string,
    record: Case['record'],
    guard: Case['guard'],
    refused: string,
): Case => ({
    name,
    record,
    guard,
    areas: ['files 2'],
    opens: { refused },
    reads: [['files', null]],
});
const shut = (kept: Case['areas'][number]): Case => ({
    name: `the key kept as "${kept}" opens nothing`,
    record: 'list 3',
    guard: 'list 3',
    areas: [kept],
    opens: [],
    reads: [['files', null]],
});
const cases: Case[] = [
    {
        name: 'Maya is on version 3, Sam and Kim on 2',
        record: 'list 3',
        guard: 'list 3',
        areas: ['files 2', 'photos 1'],
        opens: [AREA, PHOTOS],
        reads: [...FILES, ['photos', 'Photos']],
    },
    {
        name: 'everybody is on version 3, under the larger family key',
        record: 'list 4',
        guard: 'list 4',
        areas: ['files 2', 'photos 1'],
        opens: [AREA, PHOTOS],
        reads: FILES,
    },
    {
        name: 'the guard is from when everybody was on version 2',
        record: 'list 4',
        guard: 'list 1',
        areas: ['files 2'],
        opens: [AREA],
        reads: [...FILES, ['photos', null]],
    },
    {
        name: 'everybody is on version 2',
        record: 'list 1',
        guard: 'list 1',
        areas: ['files 1'],
        opens: [AREA],
        reads: [
            ['files', null],
            ['files before the key change', 'Old name'],
        ],
    },
    {
        name: 'one folder whose key doesn’t open leaves the other',
        record: 'list 3',
        guard: 'list 3',
        areas: ['files 2, damaged', 'photos 1'],
        opens: [PHOTOS],
        reads: [
            ['files', null],
            ['photos', 'Photos'],
        ],
    },
    {
        name: 'a folder deleted since opens no more',
        record: 'list 5',
        guard: 'list 5',
        areas: ['photos 1', 'files 2'],
        opens: [AREA],
        reads: [
            ['photos', null],
            ['files', 'Family files'],
        ],
    },
    {
        ...refuse(
            'the server’s list was refused in this session, and the kept one is from before that',
            'list 3',
            'list 3',
            NOT_CHECKED,
        ),
        serves: [{ list: 1, accepted: false }],
    },
    {
        name: 'the server’s list was refused, and then one was accepted',
        serves: [
            { list: 1, accepted: false },
            { list: 3, accepted: true },
        ],
        record: 'list 3',
        guard: 'list 3',
        areas: ['files 2'],
        opens: [AREA],
        reads: FILES,
    },
    refuse(
        'the guard has reached the larger family key, the list hasn’t',
        'list 3',
        'list 4',
        OLDER,
    ),
    refuse('the list is from before a key change the guard saw', 'list 1', 'list 3', OLDER),
    refuse('the record’s own pin is past its list', 'list 3 with a later pin', 'list 3', OLDER),
    refuse(
        'the guard saw another list of the same number',
        'list 3',
        'list 3, another history',
        SPLIT,
    ),
    refuse('the guard began with other family keys', 'list 3', 'list 3, other first keys', SPLIT),
    refuse('Kim isn’t in the family any more', 'list 6', 'list 6', NOT_CHECKED),
    refuse('the record has no list', 'list 3 with no list', 'list 3', NOT_CHECKED),
    refuse('the record is of a form nobody knows', 'list 3 of a later form', 'list 3', UNREADABLE),
    refuse(
        'the list is of a form nobody knows',
        'list 3 with its own form unknown',
        'list 3',
        BAD_LIST,
    ),
    refuse(
        'the account’s key was changed',
        'list 3 under another account key',
        'list 3',
        UNREADABLE,
    ),
    refuse('the record is another account’s', 'list 3 of another account', 'list 3', UNREADABLE),
    refuse(
        'the record is another family’s',
        'list 3 sealed for another family',
        'list 3',
        UNREADABLE,
    ),
    refuse('the record is damaged', 'list 3 damaged', 'list 3', UNREADABLE),
    {
        name: 'a list that names no top folder opens none',
        record: 'names no top folders',
        guard: 'names no top folders',
        areas: ['files 1'],
        opens: [],
        reads: [['files before the key change', null]],
    },
    {
        name: 'the guard saw a later key of the folder',
        record: 'list 3',
        guard: 'list 3, a later folder key',
        areas: ['files 2', 'files 3'],
        opens: [],
        reads: [['files', null]],
    },
    ...(
        [
            'files 1',
            'files 1, said to be 2',
            'files 1, sealed as 2',
            'files 2, said to be 3',
            'files 2, damaged',
            'files 2, of another account',
            'files 2, of another family',
            'files 2, of another folder',
            'files 2, under another account key',
            'files 2, with a key cut short',
            'files 2, with another seed',
            'files 2, with no seed',
            'files 3',
            'another family’s folder',
        ] as const
    ).map(shut),
];

const file = {
    account: { userId: USER, root: encode(root), signingPublicKey: kim.served.signingPublicKey },
    groupId: GROUP,
    family: FAMILY,
    records,
    guards,
    kept,
    rows,
    cases,
    /* The same family as the server serves it, for the core to accept and keep something of its own. */
    served: {
        firstKeys: h.keys[0]!.publicKey,
        rosters: h.rosters.map(signedJson),
        successions: h.successions.map(signedJson),
        mlDsaKeys: mlDsaKeysOf(...people),
        me: [servedKeysOf(kim), servedKeysOf(kim3)],
        areas: [
            {
                workspaceId: AREA,
                idSeed: AREA_SEED,
                keys: [1, 2].map((v) => encode(areaKeyAt(AREA, v))),
            },
            { workspaceId: PHOTOS, idSeed: PHOTOS_SEED, keys: [encode(areaKeyAt(PHOTOS, 1))] },
        ],
    },
};
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/device-ledger-cases.json', import.meta.url),
    `${JSON.stringify(file, null, 4)}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/device-ledger-cases.json');
