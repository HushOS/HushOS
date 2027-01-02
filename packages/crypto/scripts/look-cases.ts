import { writeFile } from 'node:fs/promises';
import { sha256 } from '@noble/hashes/sha2.js';
import { encode } from '../src/primitives/keys';
import type { LookInput, LookVerdict } from '../src/drive/look';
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

/*
 * Writes crates/hushos-core/fixtures/look-cases.json: what a key change is to do with items that failed
 * in it (src/drive/look.ts and its twin). Every verdict is stated here by hand; nothing is asked of the
 * code they test. The format is in look-cases.md beside it. The nonces come from a counter, so a run
 * changes nothing unless a case did. Run with `bun run --cwd packages/crypto fixtures:look`.
 */
const fixture = new URL('../../../crates/hushos-core/fixtures/look-cases.json', import.meta.url);

let count = 0;
crypto.getRandomValues = ((out: Uint8Array) => {
    const bytes = sha256(new TextEncoder().encode(`look cases ${count++}`));
    for (let at = 0; at < out.length; at++) out[at] = bytes[at % 32]!;
    return out;
}) as typeof crypto.getRandomValues;

type Verdict = LookVerdict extends infer V
    ? V extends unknown
        ? Omit<V, 'id' | 'changeSeq'>
        : never
    : never;
type Expected = [KeptDriveNode, Verdict][];
const cases: unknown[] = [];

async function add(
    name: string,
    made: (drive: KeptDrive) => Promise<
        | Expected
        | {
              expected: Expected;
              change: (input: LookInput) => LookInput;
              /* Each folder the look leads to, at its key epoch: whether all of it was tried. */
              folders?: [KeptDriveNode, boolean][];
          }
    >,
    options: { family?: boolean } = {},
) {
    const drive = await keptDrive(name, options);
    const done = await made(drive);
    const { expected, change, folders } = Array.isArray(done)
        ? { expected: done, change: (input: LookInput) => input, folders: undefined }
        : done;
    const input = change(drive.look(...expected.map(([item]) => item)));
    const served = <Item extends LookInput['page']['above'][number]>(item: Item) => ({
        ...item,
        // As the server sends it: what was put back or frozen is said of the item.
        keys: item.keys.map(({ keyEpoch, keyEnvelope, parentId, parentKeyEpoch, replacedBy }) => ({
            keyEpoch,
            keyEnvelope,
            parentId,
            parentKeyEpoch,
            replacedBy,
        })),
    });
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
        ...(input.known && {
            known: input.known.map((each) => ({ ...each, keys: each.keys.map(encode) })),
        }),
        ...(input.tries === undefined ? {} : { tries: input.tries }),
        page: {
            ...input.page,
            items: input.page.items.map(served),
            above: input.page.above.map(served),
        },
        expected: expected.map(([item, verdict]) => ({
            id: item.id,
            changeSeq: item.changeSeq,
            ...verdict,
        })),
        ...(folders && {
            folders: folders.map(([{ id, keyEpoch }, whole]) => ({ nodeId: id, keyEpoch, whole })),
        }),
    });
}
const rekey = (parts: Partial<Extract<Verdict, { do: 'rekey' }>> = {}) =>
    ({ do: 'rekey', again: false, name: 'own', carried: [], partial: false, ...parts }) as const;
const frozen = { do: 'freeze', sure: true } as const;
const wait = (what: 'format' | 'key' | 'folder') => ({ do: 'wait', for: what }) as const;
const onPage = (input: LookInput, page: Partial<LookInput['page']>): LookInput => ({
    ...input,
    page: { ...input.page, ...page },
});
const cut = (input: LookInput) => onPage(input, { cut: true });

/* Its key. */
await add('put right since it failed', async ({ root, make }) => {
    return [[await make('item', root), rekey()]];
});
await add('a key that opens for nobody', async ({ root, make }) => {
    return [[await make('item', root, { by: CAROL, envelope: garbage('planted') }), frozen]];
});
await add('garbage over a key that is kept', async ({ root, make, move }) => {
    const item = await make('item', root);
    await move(item, root, { envelope: garbage('over it') });
    return [[item, rekey()]];
});
await add('kept keys that open for nobody either', async ({ root, make, move }) => {
    const item = await make('item', root, { by: CAROL, envelope: garbage('once') });
    await move(item, root, { envelope: garbage('twice') });
    return [[item, frozen]];
});
await add('in a folder of which nothing else opens', async ({ root, make }) => {
    const folder = await make('folder', root, { by: CAROL });
    folder.metadataEnvelope = garbage('its name');
    const item = await make('item', folder, { by: CAROL, envelope: garbage('and its one item') });
    // Nothing shows the folder's key to be the right one, and nothing has to.
    return [[item, frozen]];
});
await add('moved here out of a folder that opens for nobody', async ({ root, make, move }) => {
    const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
    const item = await make('item', shut, { by: CAROL });
    await move(item, root, { envelope: garbage('out of there') });
    // Whoever made that folder has its key. Nobody who goes by the drive's ever had one from it.
    return [[item, frozen]];
});
await add('under the key its folder had before a key change', async ({ root, make, rekey: on }) => {
    const folder = await make('folder', root);
    const good = await make('good', folder);
    const planted = await make('planted', folder, { by: CAROL, envelope: garbage('in it') });
    await on(folder);
    return [
        [good, rekey()],
        [planted, frozen],
    ];
});
await add('under a folder’s key that was swapped', async ({ root, make, move }) => {
    const folder = await make('folder', root);
    const item = await make('item', folder);
    const other = await make('other', folder, { by: CAROL, envelope: garbage('under neither') });
    await move(folder, root, { key: keyOf('the folder, swapped') });
    return [
        [item, rekey()],
        [other, frozen],
    ];
});
await add('in a folder that opens for nobody itself', async ({ root, make }) => {
    const shut = await make('shut', root, { by: CAROL, envelope: garbage('a folder') });
    const item = await make('item', shut, { by: CAROL });
    return [[item, wait('folder')]];
});
await add('frozen, then given a key of someone else’s choosing', async (drive) => {
    const { root, make, move, freeze } = drive;
    const item = await make('item', root, { by: CAROL, envelope: garbage('from the start') });
    freeze(item);
    await move(item, root, { key: keyOf('hers') });
    return [[item, rekey({ name: 'carried' })]];
});
await add('frozen, its folder re-keyed since', async (drive) => {
    const { root, make, freeze, change } = drive;
    const folder = await make('folder', root);
    const item = await make('item', folder, { by: CAROL, envelope: garbage('left behind') });
    freeze(item);
    const was = item.keyEnvelope;
    const { keyEpoch, parentKeyEpoch, keys, key, nowKey } = item;
    await change(folder);
    Object.assign(item, { keyEpoch, parentKeyEpoch, keys, key, nowKey, keyEnvelope: was });
    // The path kept with it still leads to the key its envelope names.
    return [[item, frozen]];
});

/* Its name. */
await add('noise for a name, the one before kept', async ({ root, make, rename }) => {
    const item = await make('item', root);
    await rename(item, { envelope: garbage('a name') });
    return [[item, rekey({ name: 1 })]];
});
for (const [what, text] of [
    ['no text of a name', 'not a name'],
    ['no name in it', '{"mime":null}'],
    ['a name no app takes', '{"name":"a/b"}'],
    ['a name said twice', '{"name":"a","name":"b"}'],
] as const)
    await add(`${what}, sealed under its own key: the one before goes back`, async (drive) => {
        const { root, make, named, rename } = drive;
        const item = await make('item', root);
        await rename(item, { envelope: await named(item.id, item.key, 2, { text }) });
        // She had the key while she might edit. Junk under it is no reason to drop what it replaced.
        return [[item, rekey({ name: 1 })]];
    });
await add('the same, and nothing kept', async ({ root, make, named }) => {
    const item = await make('item', root, { by: CAROL });
    item.metadataEnvelope = await named(item.id, item.key, 1, { text: 'not a name' });
    return [[item, rekey({ name: 'carried' })]];
});
await add('two kept names that open: the newest', async ({ root, make, rename }) => {
    const item = await make('item', root);
    await rename(item, { by: DAVE, name: 'Dave’s name' });
    await rename(item, { envelope: garbage('over both') });
    return [[item, rekey({ name: 2 })]];
});
await add('the newest kept name doesn’t open: the one before', async ({ root, make, rename }) => {
    const item = await make('item', root);
    await rename(item, { by: DAVE, envelope: garbage('a second name') });
    await rename(item, { by: CAROL, envelope: garbage('a third') });
    return [[item, rekey({ name: 1 })]];
});
const later = JSON.stringify({ name: 'later', attributes: { 'Not yet': 'ours' } });
await add('a name with attributes of a later app', async ({ root, make, named, rename }) => {
    const item = await make('item', root);
    await rename(item, { envelope: await named(item.id, item.key, 2, { text: later }) });
    return [[item, rekey()]];
});
await add('one of those kept, noise over it', async ({ root, make, named, rename }) => {
    const item = await make('item', root);
    await rename(item, { by: DAVE, envelope: await named(item.id, item.key, 2, { text: later }) });
    await rename(item, { by: CAROL, envelope: garbage('over a later app’s') });
    return [[item, rekey({ name: 2 })]];
});
await add('a name under another of its keys', async ({ root, make, move, rename }) => {
    const item = await make('item', root);
    await move(item, root, { key: keyOf('swapped in') });
    await rename(item, { name: 'Under that one' });
    await move(item, root, { key: item.key });
    return [[item, rekey()]];
});
await add('a kept name from before its last key change', async (drive) => {
    const { root, make, move, change } = drive;
    const item = await make('item', root);
    const { metadataEnvelope, keyEpoch, key } = item;
    await change(item);
    item.names = [{ keyEpoch, metadataVersion: 1, metadataEnvelope }];
    item.metadataVersion = 2;
    item.metadataEnvelope = garbage('since');
    // By someone who lost access at that key change, and has the key from before it.
    await move(item, root, { key });
    return [[item, rekey({ name: 'carried' })]];
});
await add(
    'a marked name that opens under a key swapped in',
    async ({ root, make, move, named }) => {
        const item = await make('item', root);
        const other = keyOf('planted');
        item.metadataEnvelope = await named(item.id, other, 1, 'Looks fine');
        item.unopened = true;
        await move(item, root, { key: other });
        return [[item, rekey({ name: 'carried' })]];
    },
);
await add('a marked name is not put back either', async ({ root, make, rename }) => {
    const item = await make('item', root);
    item.unopened = true;
    await rename(item, { envelope: garbage('over a marked one') });
    return [[item, rekey({ name: 'carried' })]];
});

/* Its versions. */
await add('a version that opens for nobody, beside one that does', async (drive) => {
    const { root, make, version } = drive;
    const item = await make('item', root);
    await version(item, 'before');
    const broken = await version(item, 'now', { envelope: garbage('now', 84) });
    return [[item, rekey({ carried: [broken.id] })]];
});
await add('a version under another of its keys', async ({ root, make, move, version }) => {
    const item = await make('item', root);
    await version(item, 'first');
    await move(item, root, { key: keyOf('another') });
    await version(item, 'second');
    return [[item, rekey()]];
});
await add('a marked version that would open', async ({ root, make, version }) => {
    const item = await make('item', root);
    const marked = await version(item, 'marked');
    marked.unopened = true;
    return [[item, rekey({ carried: [marked.id] })]];
});
await add('a version of another length than its suite’s', async ({ root, make, version }) => {
    const item = await make('item', root);
    const short = await version(item, 'short', { envelope: garbage('short') });
    return [[item, rekey({ carried: [short.id] })]];
});

/* Not everything was there to look at. */
await add('too much above it, and it opens', async ({ root, make }) => {
    const expected: Expected = [[await make('item', root), rekey()]];
    return { expected, change: cut };
});
await add('too much above it, and its name doesn’t', async ({ root, make, version }) => {
    const item = await make('item', root);
    item.metadataEnvelope = garbage('a name, cut');
    const other = await make('other', root);
    const broken = await version(other, 'cut', { envelope: garbage('a version, cut', 84) });
    const expected: Expected = [
        [item, rekey({ name: 'carried', partial: true })],
        [other, rekey({ carried: [broken.id], partial: true })],
    ];
    return { expected, change: cut };
});
await add('too much above it, and its key doesn’t', async ({ root, make }) => {
    const item = await make('item', root, { envelope: garbage('a key, cut') });
    return { expected: [[item, { do: 'freeze', sure: false }]], change: cut };
});
await add('the tries run out', async ({ root, make }) => {
    const item = await make('item', root, { envelope: garbage('with one try') });
    // The top folder takes the one there is.
    return {
        expected: [[item, { do: 'freeze', sure: false }]],
        change: (input) => ({ ...input, tries: 1 }),
    };
});

/* A folder looked at before, in the same walk. */
const before = (whole: boolean, folder: KeptDriveNode, extra: Uint8Array[] = []) => ({
    nodeId: folder.id,
    keyEpoch: folder.keyEpoch,
    keys: [folder.nowKey, ...extra],
    whole,
});
for (const whole of [true, false])
    await add(
        `in a folder whose keys are known, ${whole ? 'all' : 'not all'} of them`,
        async ({ root, make }) => {
            const folder = await make('folder', root);
            const item = await make('item', folder, { envelope: garbage(`known ${whole}`) });
            const named = await make('named', folder);
            named.metadataEnvelope = garbage(`a name, known ${whole}`);
            return {
                expected: [
                    [item, { do: 'freeze', sure: whole }],
                    [named, rekey({ name: 'carried', partial: !whole })],
                ],
                change: (input) => ({ ...input, known: [before(whole, folder)] }),
            };
        },
    );
await add('in a folder whose keys are known, with no tries left for the item', async (drive) => {
    const folder = await drive.make('folder', drive.root);
    const item = await drive.make('item', folder, { envelope: garbage('never tried') });
    return {
        expected: [[item, { do: 'freeze', sure: false }]],
        change: (input) => ({ ...input, known: [before(true, folder)], tries: 1 }),
        folders: [[folder, false]],
    };
});
await add('a folder whose keys are known, left out of this page', async (drive) => {
    const folder = await drive.make('folder', drive.root);
    const item = await drive.make('item', folder, { envelope: garbage('one it opens nothing of') });
    return {
        expected: [[item, { do: 'freeze', sure: false }]],
        change: (input) =>
            onPage(
                { ...input, known: [before(true, folder)], tries: 1 },
                { above: input.page.above.filter(({ node }) => node.id !== folder.id) },
            ),
        folders: [[folder, true]],
    };
});
await add('a key of its folder only the earlier look had', async ({ root, make, move }) => {
    const folder = await make('folder', root);
    const item = await make('item', folder);
    const former = folder.key;
    await move(folder, root, { key: keyOf('swapped since') });
    folder.keys = [];
    return {
        expected: [[item, rekey()]],
        change: (input) => ({ ...input, known: [before(true, folder, [former])] }),
    };
});

/* Not decided by this device. */
await add('in a later format', async ({ root, make, version }) => {
    const item = await make('item', root, { envelope: garbage('later') });
    item.suite = 2;
    const folder = await make('folder', root);
    folder.suite = 2;
    const inside = await make('inside', folder, { envelope: garbage('in a later folder') });
    const file = await make('file', root);
    const newer = await version(file, 'newer', { envelope: garbage('a later suite', 84) });
    newer.contentSuite = 5;
    return [
        [item, wait('format')],
        [inside, wait('format')],
        [file, wait('format')],
    ];
});
/* A device that opened the family since its key last changed has none of its key's versions before. */
const onlyNow = (input: LookInput): LookInput => ({
    ...input,
    workspaceKeys: input.workspaceKeys.slice(-1),
});
await add(
    'in a family, kept keys from under a version of its key this device doesn’t have',
    async ({ root, make, move, rekeyFamily }) => {
        const item = await make('item', root, { by: CAROL, envelope: garbage('from the start') });
        await move(item, root, { envelope: garbage('and over it') });
        await rekeyFamily(root);
        // The steps above the kept key name the version before. Its top folder has one key at an epoch
        // whatever that is wrapped under, and here it is: nothing is missing. Else anyone holds the
        // change up by moving their own garbage once before they are removed.
        return { expected: [[item, frozen]], change: onlyNow };
    },
    { family: true },
);
await add(
    'the same once the change is over, and only the steps have its top folder’s key',
    async ({ root, make, freeze, rekeyFamily }) => {
        const item = await make('item', root);
        const beside = await make('beside', root, { by: CAROL, envelope: garbage('beside it') });
        freeze(item);
        await rekeyFamily(root);
        root.prev = null;
        beside.parentKeyEpoch = root.keyEpoch;
        return {
            expected: [
                // A device with that version may open it.
                [item, wait('key')],
                // Nothing that leads to this one is missing.
                [beside, frozen],
            ],
            change: onlyNow,
        };
    },
    { family: true },
);

/* The key its folder had at the epoch it names is past finding. */
const lost = { do: 'freeze', sure: false } as const;
/* A folder a member's batch gave a dead key, given another since: no envelope has the dead one any more. */
async function givenAgain({ root, make, rekey: on }: KeptDrive) {
    const folder = await make('folder', root);
    await on(folder);
    const dead = folder.keyEpoch;
    const before = folder.prev;
    folder.prev = null;
    await on(folder);
    folder.prev = before;
    return { folder, dead };
}
await add(
    'made in a folder whose key was dead, which has another since',
    async (drive) => {
        const { folder, dead } = await givenAgain(drive);
        const made = { by: CAROL, envelope: garbage('under the dead key') };
        const item = await drive.make('item', folder, made);
        item.parentKeyEpoch = dead;
        const honest = await drive.make('honest', folder);
        honest.parentKeyEpoch = folder.prev!.epoch;
        honest.keyEnvelope = await drive.wrap(honest, honest.key, folder, folder.prev!.epoch);
        // Whoever opened that folder could make this one, and with that key nobody but its maker did.
        return [
            [item, lost],
            [honest, rekey()],
        ];
    },
    { family: true },
);
await add(
    'the same, on a page that is cut',
    async (drive) => {
        const { folder, dead } = await givenAgain(drive);
        const item = await drive.make('item', folder, { by: CAROL, envelope: garbage('cut') });
        item.parentKeyEpoch = dead;
        // A wrap of that key may be among what was left out.
        return { expected: [[item, wait('folder')]], change: cut };
    },
    { family: true },
);
await add(
    'the same, with a key of that epoch kept for its folder',
    async (drive) => {
        const { root, make, wrap } = drive;
        const { folder, dead } = await givenAgain(drive);
        const key = keyOf('that folder, for a while');
        folder.keys.push({
            keyEpoch: dead,
            keyEnvelope: await wrap({ id: folder.id, keyEpoch: dead }, key, root),
            parentId: root.id,
            parentKeyEpoch: root.keyEpoch,
            replacedBy: { id: CAROL },
            repaired: false,
        });
        const item = await make('item', folder);
        item.parentKeyEpoch = dead;
        item.keyEnvelope = await wrap(item, item.key, folder, dead, key);
        return [[item, rekey()]];
    },
    { family: true },
);
await add(
    'an older one moved into it with noise',
    async (drive) => {
        const { folder, dead } = await givenAgain(drive);
        const item = await drive.make('item', drive.root);
        await drive.move(item, folder, { envelope: garbage('into there') });
        item.parentKeyEpoch = dead;
        // The key it had where it was is kept.
        return [[item, rekey()]];
    },
    { family: true },
);
await add(
    'in a folder that opened for nobody before a member’s batch gave it a key that does',
    async ({ root, make, rekey: on }) => {
        const folder = await make('folder', root, { by: CAROL, envelope: garbage('at first') });
        const item = await make('item', folder, { by: CAROL });
        await on(folder);
        // Every wrap there is of the folder's first key was tried, under every key of what it is in.
        return [[item, lost]];
    },
    { family: true },
);
await add(
    'the same, and its new key opens for nobody either',
    async ({ root, make, rekey: on }) => {
        const folder = await make('folder', root, {
            by: CAROL,
            envelope: garbage('at first, too'),
        });
        const item = await make('item', folder, { by: CAROL });
        await on(folder);
        folder.keyEnvelope = garbage('and then');
        // The folder is what is frozen, with this in it.
        return [[item, wait('folder')]];
    },
    { family: true },
);
await add(
    'in a folder whose first key only a version this device doesn’t have leads to',
    async ({ root, make, move, rekey: on, rekeyFamily }) => {
        const folder = await make('folder', root);
        const item = await make('item', folder);
        await move(folder, root, { envelope: garbage('over the folder’s') });
        await rekeyFamily(root);
        root.prev = null;
        await on(folder);
        return { expected: [[item, wait('key')]], change: onlyNow };
    },
    { family: true },
);

/* In a family, an item given a dead key by the key change that runs. */
for (const [name, family] of [
    ['in a family, garbage for its new key', true],
    ['the same in a personal drive, where only the owner sends any', false],
] as const)
    await add(
        name,
        async ({ root, make, rekey: on }) => {
            const item = await make('item', root);
            await on(item);
            Object.assign(item, { keyEnvelope: garbage('a batch of Sam’s') });
            item.metadataEnvelope = garbage('and the name');
            return [[item, family ? rekey({ again: true, name: 'carried' }) : wait('key')]];
        },
        { family },
    );
await add(
    'the same, with what its writers sealed kept beside it',
    async ({ root, make, version, rekey: on }) => {
        const item = await make('item', root);
        const origin = item.metadataEnvelope;
        const photo = await version(item, 'photo');
        const lost = await version(item, 'lost', { envelope: garbage('lost', 84) });
        await on(item);
        Object.assign(item, { keyEnvelope: garbage('another batch'), origin });
        item.metadataEnvelope = garbage('and the name over it');
        photo.origin = photo.contentKeyEnvelope;
        photo.contentKeyEnvelope = garbage('and the photo', 84);
        return [[item, rekey({ again: true, carried: [lost.id] })]];
    },
    { family: true },
);
await add(
    'an origin says nothing of an item whose key opens',
    async ({ root, make }) => {
        const item = await make('item', root);
        item.origin = item.metadataEnvelope;
        item.metadataEnvelope = garbage('over what is kept beside it');
        return [[item, rekey({ name: 'carried' })]];
    },
    { family: true },
);
await add(
    'neither its new key nor the one before opens',
    async ({ root, make, rekey: on }) => {
        const item = await make('item', root, { by: CAROL });
        await on(item);
        item.keyEnvelope = garbage('its new key');
        item.prev!.envelope = garbage('and the one before');
        return [[item, frozen]];
    },
    { family: true },
);
/* Under its folder's present key, with the label of the one before: as a released app wrote some. */
async function relabeled(drive: KeptDrive, opens: { name: boolean; version: boolean }) {
    const { root, make, rekey: on, wrap, version } = drive;
    const folder = await make('folder', root);
    const item = await make('item', folder);
    await version(item, 'photo', opens.version ? {} : { envelope: garbage('photo', 84) });
    if (!opens.name) item.metadataEnvelope = garbage('a name, relabeled');
    const former = { nodeId: folder.id, keyEpoch: folder.keyEpoch, keys: [folder.nowKey] };
    await on(folder);
    item.keyEnvelope = await wrap(item, item.key, folder, former.keyEpoch, folder.nowKey);
    return { item, folder, former };
}
await add('wrapped under its folder’s new key with the old label', async (drive) => {
    const { item } = await relabeled(drive, { name: true, version: true });
    return [[item, rekey()]];
});
for (const [what, opens] of [
    ['and its name opens for nobody', { name: false, version: true }],
    ['and a version opens for nobody', { name: true, version: false }],
] as const)
    await add(`the same, ${what}: nothing is carried for it`, async (drive) => {
        const { item } = await relabeled(drive, opens);
        // Its key is there all the same, so it is never said that nothing opens it.
        return [[item, { do: 'freeze', sure: false }]];
    });
await add('the same, its folder’s keys all from an earlier look', async (drive) => {
    const { item, folder, former } = await relabeled(drive, { name: true, version: true });
    return {
        expected: [[item, rekey()]],
        change: (input) => ({
            ...input,
            known: [{ ...former, whole: true }, before(true, folder)],
        }),
    };
});
/* Nothing is certain of an item until its folder's present key was tried on it, whatever it names. */
await add('noise in a folder whose keys are known, and which isn’t on the page', async (drive) => {
    const folder = await drive.make('folder', drive.root);
    const item = await drive.make('item', folder, { envelope: garbage('its folder not sent') });
    return {
        expected: [[item, { do: 'freeze', sure: false }]],
        change: (input) => ({
            ...onPage(input, { above: input.page.above.filter((n) => n.node.id !== folder.id) }),
            known: [before(true, folder)],
        }),
    };
});
await add(
    'noise under the key its folder had before the change, whose new one opens for nobody',
    async ({ root, make, rekey: on }) => {
        const folder = await make('folder', root);
        const item = await make('item', folder, { envelope: garbage('under the one before') });
        await on(folder);
        folder.keyEnvelope = garbage('its folder’s new key');
        return [[item, { do: 'freeze', sure: false }]];
    },
    { family: true },
);
await add('two items, each judged by itself', async ({ root, make, rename }) => {
    const [a, b] = [await make('a', root), await make('b', root, { envelope: garbage('b') })];
    await rename(a, { by: OWNER, name: 'mine' });
    return [
        [a, rekey()],
        [b, frozen],
    ];
});

/* A file whose stored pieces are checked has a longer record, with a hash of its thumbnail. */
await add('versions in suite 4: one opens, one is noise', async ({ root, make, version }) => {
    const item = await make('item', root);
    await version(item, 'sound', { suite: 4 });
    const noise = await version(item, 'noise', { suite: 4, envelope: garbage('a record', 120) });
    return [[item, rekey({ carried: [noise.id] })]];
});
await add('a version said to be in suite 4, with the record of suite 3', async (drive) => {
    const item = await drive.make('item', drive.root);
    const said = await drive.version(item, 'said');
    said.contentSuite = 4;
    return [[item, rekey({ carried: [said.id] })]];
});

await writeFile(
    fixture,
    `${JSON.stringify(
        {
            about: 'What a key change does with items that don’t open (packages/crypto/src/drive/look.ts and its twin in this crate). The format and the rules are in look-cases.md. Written by packages/crypto/scripts/look-cases.ts; every expected verdict is stated there by hand.',
            cases,
        },
        null,
        4,
    )}\n`,
);
