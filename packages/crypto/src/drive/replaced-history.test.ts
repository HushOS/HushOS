import sodium from 'libsodium-wrappers';
import { beforeAll, expect, test } from 'vitest';
import { decode, encode } from '../primitives/keys';
import { sealVersion } from './drive';
import {
    historyKeyId,
    historyListBy,
    isListed,
    openHistoryEntry,
    sealHistoryEntry,
    signHistoryList,
    type HistoryList,
} from './history';
import { packRecordSignature } from './record-signature';
import { judgePast, type PastInput, type ServedPast } from './replaced-history';
import {
    digestOf,
    lineOf,
    lineOn,
    listOf,
    listedBytes,
    opensUnder,
    rekeyRing,
    type UnnamedVersion,
} from './ring';
import { sealVersionRecord } from './stored-content';

/*
 * A file with two past keys, both closed and confirmed, that a member's batch then gave its present one. Each case
 * is judged and, where something goes back, put through the key change that does it: what counts is what a reader
 * finds afterwards. A rule missing here loses somebody the earlier versions of a file, or keeps one unconfirmed.
 */
const at = {
    workspaceId: '0b0e7a52-6a6d-4a5b-8a43-0d1f3f0f7c11',
    nodeId: '5a5b1f0e-3f0c-4f0e-9d0b-6a1f7f0b2c22',
};
const MANAGER = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const STRANGER = '33333333-3333-4333-8333-333333333333';
type Pair = { publicKey: Uint8Array; privateKey: Uint8Array };
let signing: Record<string, Pair>;
beforeAll(async () => {
    await sodium.ready;
    signing = Object.fromEntries(
        [MANAGER, MEMBER, STRANGER].map((who) => [who, sodium.crypto_sign_keypair()]),
    );
});

const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const idOf = async (key: Uint8Array) => encode(await historyKeyId(key));
const ids = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Key = { key: Uint8Array; id: string; epoch: number };
const keyAt = async (epoch: number): Promise<Key> => {
    const key = random(32);
    return { key, id: await idOf(key), epoch };
};
async function version(n: number, under: Uint8Array): Promise<UnnamedVersion> {
    const [id, objectId, contentSuite] = [ids(n), ids(n + 500), 3];
    const record = { contentKey: random(32), plaintextSize: 5, thumbnailBytes: 0 };
    const ctx = { ...at, versionId: id, objectId, suite: contentSuite };
    return {
        id,
        objectId,
        contentSuite,
        contentKeyEnvelope: encode(await sealVersion(record, under, ctx)),
        signer: MEMBER,
        signature: encode(random(64)),
    } as UnnamedVersion;
}
const listFor = (keyId: string, signer: string): HistoryList => ({
    version: 1,
    ...at,
    closes: { key: decode(keyId) },
    signer: { userId: signer, keyVersion: 1 },
});
async function closed(keyId: string, versions: UnnamedVersion[], signer: string) {
    const lines = await Promise.all(versions.map(lineOf));
    const listed = listOf(
        new Uint8Array(0),
        lines.flatMap((line) => (line ? [line] : [])),
    );
    const { signature, statementDigest } = await signHistoryList(
        listFor(keyId, signer),
        listed.length / 32,
        await digestOf(listed),
        signing[signer]!.privateKey,
    );
    return {
        listed: encode(listed),
        signature: encode(signature),
        signer,
        digest: statementDigest,
    };
}
type Closed = Awaited<ReturnType<typeof closed>>;
type Row = ServedPast['entries'][number] & { signerId: string };

/* `present`: the key at epoch 3. `old`: the file's own of before the batch, at 2. `first`, `second`: past ones. */
async function file() {
    const [first, second, old, present] = [
        await keyAt(1),
        await keyAt(1),
        await keyAt(2),
        await keyAt(3),
    ];
    const versions = [await version(1, first.key), await version(2, second.key)];
    const lists = [
        await closed(first.id, [versions[0]!], MEMBER),
        await closed(second.id, [versions[1]!], MANAGER),
    ];
    const row = async (
        of: Key,
        list: Closed,
        under: Key,
        said: Partial<Row> = {},
        holds: Uint8Array | null = list.digest,
    ): Promise<Row> => ({
        keyId: of.id,
        keyEnvelope: await entry(of, under, holds),
        keyEpoch: under.epoch,
        ofEpoch: of.epoch,
        waits: false,
        listed: list.listed,
        signature: list.signature,
        signerId: list.signer,
        signerKeyVersion: 1,
        rest: null,
        ...said,
    });
    const entries = [await row(first, lists[0]!, present), await row(second, lists[1]!, present)];
    const kept = async (of: Key, list: Closed) => ({
        keyId: of.id,
        keyEnvelope: await entry(of, old, list.digest),
        keyEpoch: old.epoch,
    });
    const past = {
        entries,
        kept: [await kept(first, lists[0]!), await kept(second, lists[1]!)] as ServedPast['kept'],
        versions: [] as ServedPast['versions'],
    };
    return { first, second, old, present, versions, lists, row, past };
}
type File = Awaited<ReturnType<typeof file>>;
async function entry(
    of: Key,
    under: Key,
    list: Uint8Array | null,
    upgrade: Uint8Array | null = null,
    reserved: Uint8Array | null = null,
) {
    const ctx = { ...at, keyId: decode(of.id), keyEpoch: under.epoch };
    return encode(await sealHistoryEntry(ctx, under.key, { key: of.key, list, upgrade, reserved }));
}
/* A member or the manager; `STRANGER` was never on the list of members. */
const signerNow = (userId: string) =>
    userId === STRANGER ? null : { keys: [signing[userId]!.publicKey], linksLoaded: true };
const checked = (row: ServedPast['entries'][number]) => {
    const { keyId, listed, signature, signerId: signer } = row as Row;
    return historyListBy(
        listFor(keyId, signer),
        listedBytes(listed),
        decode(signature),
        signerNow(signer),
    );
};
const judge = (of: File, said: Partial<PastInput> = {}) =>
    judgePast({
        ...at,
        past: of.past,
        present: [of.present.key],
        had: [{ key: of.old.key, epoch: of.old.epoch }],
        missing: false,
        checked,
        here: () => true,
        ...said,
    });

/* The manager's key change with what goes back in it, and what is there for a reader then. */
async function after(
    of: File,
    back: Awaited<ReturnType<typeof judge>>,
    /* Keys it had before, that this device kept of an earlier change. */
    before: readonly Key[] = [],
    closer: typeof signerNow = signerNow,
) {
    const fresh = await keyAt(4);
    const ring = await rekeyRing({
        ...at,
        kind: 'file',
        history: {
            entries: of.past.entries.map((each) => ({
                ...each,
                closed: each.keyEnvelope ? null : { ...each, signerId: each.signerId },
            })),
            open: [],
            unnamed: of.past.versions.filter(({ keyId }) => keyId === null),
        },
        keys: [of.present, ...before],
        keyEpoch: of.present.epoch,
        fresh: fresh.key,
        targetEpoch: fresh.epoch,
        back: back.repair,
        signer: { userId: MANAGER, keyVersion: 1, signingKey: signing[MANAGER]!.privateKey },
        closer,
    });
    const opened = new Map(
        await Promise.all(
            ring.entries.map(async ({ keyId, keyEnvelope }) => {
                const ctx = { ...at, keyId: decode(keyId), keyEpoch: fresh.epoch };
                return [
                    keyId,
                    keyEnvelope
                        ? await openHistoryEntry(ctx, fresh.key, decode(keyEnvelope))
                        : null,
                ] as const;
            }),
        ),
    );
    /* As the server makes the list and a reader checks it: is this version on the one the entry names? */
    const confirms = async (which: UnnamedVersion, under: Key, all: UnnamedVersion[]) => {
        const held = opened.get(under.id);
        if (!held || !(await opensUnder(at, which, held.key))) return 'closed';
        const close = ring.closes.find(({ keyId }) => keyId === under.id);
        const row = of.past.entries.find(({ keyId }) => keyId === under.id) as Row;
        const lines = (await Promise.all(all.map(lineOf))).flatMap((line) => (line ? [line] : []));
        const listed = close ? listOf(new Uint8Array(0), lines) : listedBytes(row.listed);
        const digest = await historyListBy(
            listFor(under.id, close ? MANAGER : row.signerId),
            listed,
            decode(close?.signature ?? row.signature),
            { keys: [signing[close ? MANAGER : row.signerId]!.publicKey], linksLoaded: true },
        );
        const named =
            digest instanceof Uint8Array &&
            held.list !== null &&
            encode(digest) === encode(held.list);
        return named && isListed(listed, (await lineOf(which))!) ? 'confirmed' : 'unconfirmed';
    };
    return { ring, opened, confirms };
}

test('what a batch sealed as it was is let go of', async () => {
    expect(await judge(await file())).toEqual({ repair: null, wait: null });
});

test('an entry that opens with nothing now is put back from the kept one', async () => {
    const of = await file();
    of.past.entries[0]!.keyEnvelope = encode(random(168));
    const verdict = await judge(of);
    expect([...verdict.repair!.entries.keys()]).toEqual([of.first.id]);
    const { confirms } = await after(of, verdict);
    expect(await confirms(of.versions[0]!, of.first, [])).toBe('confirmed');
    expect(await confirms(of.versions[1]!, of.second, [])).toBe('confirmed');
});

test.each([
    ['no list', null],
    ['another list', 'other'],
] as const)('an entry that names %s gets the one it had', async (_, list) => {
    const of = await file();
    const holds = list && random(32);
    of.past.entries[0]!.keyEnvelope = await entry(of.first, of.present, holds);
    const verdict = await judge(of);
    const { confirms } = await after(of, verdict);
    expect(await confirms(of.versions[0]!, of.first, [])).toBe('confirmed');
});

test.each(['upgrade', 'reserved'] as const)(
    'what else an entry held goes back with it: %s',
    async (part) => {
        const of = await file();
        const held = random(32);
        const parts = part === 'upgrade' ? [held, null] : [null, held];
        of.past.kept[0]!.keyEnvelope = await entry(of.first, of.old, of.lists[0]!.digest, ...parts);
        const { opened } = await after(of, await judge(of));
        expect(opened.get(of.first.id)![part]).toEqual(held);
    },
);

test('an entry nobody replaced stays, whoever signed its list', async () => {
    const of = await file();
    of.past.kept = [];
    expect(await judge(of, { checked: async () => null })).toEqual({ repair: null, wait: null });
});

/* The key the batch ended, 2, with version 3 under it: closed by the batch, so nobody has confirmed its list. */
async function ended(said: { by?: string; lists?: 'all' | 'none'; seals?: boolean } = {}) {
    const of = await file();
    const third = await version(3, of.old.key);
    const list = await closed(of.old.id, said.lists === 'none' ? [] : [third], said.by ?? MEMBER);
    const row = await of.row(of.old, list, of.present, { waits: true });
    row.rest = encode((await lineOf(third))!);
    if (said.seals === false) row.keyEnvelope = encode(random(168));
    of.past.entries.push(row);
    return { of, third };
}

test('a key a member closed as it is meant to be closed is let go of', async () => {
    expect(await judge((await ended()).of)).toEqual({ repair: null, wait: null });
});

test.each([
    ['signed by somebody who may not', { by: STRANGER }],
    ['without a version that is under the key', { lists: 'none' }],
] as const)('a list %s is signed again', async (_, said) => {
    const { of, third } = await ended(said);
    const verdict = await judge(of);
    expect([...verdict.repair!.sign.keys()]).toEqual([of.old.id]);
    const { confirms, ring } = await after(of, verdict);
    expect(ring.closes).toHaveLength(1);
    expect(await confirms(third, of.old, [third])).toBe('confirmed');
});

test('an entry made of the file’s own kept key keeps the list a member signed rightly', async () => {
    const { of, third } = await ended({ seals: false });
    const verdict = await judge(of);
    expect(verdict.repair!.sign.size).toBe(0);
    const { confirms, ring } = await after(of, verdict);
    expect(ring.closes).toEqual([]);
    expect(await confirms(third, of.old, [])).toBe('confirmed');
});

test.each([
    ['another list than the one signed', () => random(32), null],
    ['no list', () => null, null],
    ['something from before an upgrade', (list: Uint8Array) => list, () => random(32)],
] as const)(
    'an entry a member made that names %s gets the list signed',
    async (_, list, upgrade) => {
        const { of, third } = await ended();
        const row = of.past.entries[2]!;
        const right = await checked(row);
        if (!(right instanceof Uint8Array)) throw new Error('The list has to hold.');
        row.keyEnvelope = await entry(of.old, of.present, list(right), upgrade?.() ?? null);
        const verdict = await judge(of);
        const { confirms, opened, ring } = await after(of, verdict);
        expect(ring.closes).toEqual([]);
        expect(await confirms(third, of.old, [])).toBe('confirmed');
        expect(opened.get(of.old.id)!.upgrade).toBeNull();
    },
);

test('a list by a member who has left stays with the entry that names it, and is signed again for one that doesn’t', async () => {
    const gone = { here: (userId: string) => userId !== MEMBER };
    expect(await judge((await ended()).of, gone)).toEqual({ repair: null, wait: null });
    for (const holds of [undefined, null]) {
        const { of, third } = await ended();
        of.past.entries[2]!.keyEnvelope =
            holds === null ? await entry(of.old, of.present, null) : encode(random(168));
        const { confirms, ring } = await after(of, await judge(of, gone));
        expect(ring.closes).toHaveLength(1);
        expect(await confirms(third, of.old, [third])).toBe('confirmed');
    }
});

test('what the kept entry says holds for one left without an envelope too, whoever signed its list', async () => {
    const of = await file();
    of.past.entries[0]!.keyEnvelope = null;
    // The key itself is kept as well, as one the file had.
    const had = [of.old, of.first].map(({ key, epoch }) => ({ key, epoch }));
    const verdict = await judge(of, { had, here: () => false });
    const { confirms } = await after(of, verdict, [], () => null);
    expect(await confirms(of.versions[0]!, of.first, [])).toBe('confirmed');
});

test('one from before the last confirmation, by somebody who has left, is lost with its entry', async () => {
    const lost = async (said: Partial<PastInput>) => {
        const of = await file();
        of.past.kept = [];
        of.past.entries[0]!.keyEnvelope = encode(random(168));
        const had = [of.old, of.first].map(({ key, epoch }) => ({ key, epoch }));
        const { confirms, ring } = await after(of, await judge(of, { had, ...said }));
        expect(ring.closes).toEqual([]);
        return confirms(of.versions[0]!, of.first, []);
    };
    expect(await lost({})).toBe('confirmed');
    // It opens, and "HushOS couldn't confirm this version".
    expect(await lost({ here: () => false })).toBe('unconfirmed');
});

test('a list nobody may have signed, with no version under its key any more, is left alone', async () => {
    const { of } = await ended({ by: STRANGER });
    of.past.entries[2]!.rest = '';
    expect(await judge(of)).toEqual({ repair: null, wait: null });
    // The server takes no list for a key with nothing under it: signed again, the change would never end.
    of.past.entries[2]!.keyEnvelope = encode(random(168));
    expect((await after(of, await judge(of))).ring.closes).toEqual([]);
});

test('a list signed before the last confirmation is never signed again', async () => {
    const of = await file();
    (of.past.entries[0] as Row).signerId = STRANGER;
    of.past.entries[0]!.keyEnvelope = encode(random(168));
    const verdict = await judge(of);
    expect(verdict.repair!.sign.size).toBe(0);
    expect((await after(of, verdict)).ring.closes).toEqual([]);
});

test('a version under another key than the one named gets the right name, and its place on the list', async () => {
    const { of, third } = await ended({ lists: 'none' });
    of.past.entries[2]!.rest = '';
    of.past.versions = [{ ...third, keyId: of.first.id }];
    const verdict = await judge(of);
    const { ring, confirms } = await after(of, verdict);
    expect(ring.named).toEqual([{ versionId: third.id, key: { id: of.old.id, epoch: 2 } }]);
    expect(await confirms(third, of.old, [third])).toBe('confirmed');
});

test('a version said to be under no key is named by the kept one', async () => {
    const of = await file();
    const third = await version(3, of.old.key);
    of.past.versions = [{ ...third, keyId: null }];
    const { ring, confirms } = await after(of, await judge(of));
    expect(ring.named).toEqual([{ versionId: third.id, key: { id: of.old.id, epoch: 2 } }]);
    // The key had no entry at all: the change makes one and closes it.
    expect(await confirms(third, of.old, [third])).toBe('confirmed');
});

test('a version nothing opens loses a wrong name, holds up nothing else, and keeps the file waiting', async () => {
    const of = await file();
    const lost = await version(3, random(32));
    of.past.versions = [{ ...lost, keyId: of.second.id }];
    of.past.entries[0]!.keyEnvelope = encode(random(168));
    const verdict = await judge(of);
    expect(verdict.wait).toBe('unnamed');
    const { ring, confirms } = await after(of, verdict);
    expect(ring.named).toEqual([{ versionId: lost.id, key: null }]);
    expect(await confirms(of.versions[0]!, of.first, [])).toBe('confirmed');
    // Said once, it isn't written again and again.
    of.past.versions = [{ ...lost, keyId: null }];
    of.past.entries = (await file()).past.entries.slice(0, 0);
    expect(await judge(of)).toEqual({ repair: null, wait: 'unnamed' });
});

test('a version nothing kept opens is named by a key this device has from an earlier change', async () => {
    const of = await file();
    const before = await keyAt(1);
    const found = await version(3, before.key);
    of.past.versions = [{ ...found, keyId: of.second.id }];
    const verdict = await judge(of);
    expect(verdict.wait).toBe('unnamed');
    const { ring, confirms } = await after(of, verdict, [before]);
    expect(ring.named).toEqual([{ versionId: found.id, key: { id: before.id, epoch: 1 } }]);
    expect(await confirms(found, before, [found])).toBe('confirmed');
});

test('with a key missing here nothing is written, and nothing let go of', async () => {
    // The first could be put back, but what the second held can't be told here.
    const kept = await file();
    kept.past.entries[0]!.keyEnvelope = encode(random(168));
    kept.past.kept[1]!.keyEnvelope = encode(random(168));
    expect(await judge(kept, { missing: true })).toEqual({ repair: null, wait: 'key' });
    // With all that was kept of this file open, a key missing on another way holds up nothing.
    const other = await file();
    other.past.entries[0]!.keyEnvelope = encode(random(168));
    expect((await judge(other, { missing: true })).repair!.entries.size).toBe(1);
    // Nothing is kept of an entry that doesn't open: the missing key may be the very one.
    const lost = await file();
    lost.past.entries[0]!.keyEnvelope = encode(random(168));
    lost.past.kept = [];
    expect(await judge(lost, { missing: true })).toEqual({ repair: null, wait: 'key' });
    const unnamed = await file();
    unnamed.past.versions = [{ ...(await version(3, random(32))), keyId: null }];
    expect(await judge(unnamed, { missing: true })).toEqual({ repair: null, wait: 'key' });
});

test('a past key left without an envelope gets its key once that is here, and keeps its list', async () => {
    const { of, third } = await ended({ by: MANAGER });
    Object.assign(of.past.entries[2]!, { keyEnvelope: null, waits: false, rest: null });
    const { confirms, ring } = await after(of, await judge(of));
    expect(ring.closes).toEqual([]);
    expect(await confirms(third, of.old, [])).toBe('confirmed');
    // One that turned up since opens, and isn't on it.
    const late = await version(4, of.old.key);
    expect(await confirms(late, of.old, [])).toBe('unconfirmed');
    // Without the key there is nothing to do, and with one missing here it isn't settled.
    expect(await judge(of, { had: [] })).toEqual({ repair: null, wait: null });
    expect(await judge(of, { had: [], missing: true })).toEqual({ repair: null, wait: 'key' });
    // Nor while the list's signer can't be told: a key change for it would do nothing, and be asked for again.
    expect(await judge(of, { checked: async () => 'unchecked' })).toEqual({
        repair: null,
        wait: 'list',
    });
});

test('a version without a name is named by a past key that no version says the epoch of', async () => {
    const of = await file();
    of.past.entries[1]!.ofEpoch = null;
    of.past.versions = [{ ...of.versions[1]!, keyId: null }];
    const { ring, confirms } = await after(of, await judge(of));
    expect(ring.named).toEqual([
        { versionId: of.versions[1]!.id, key: { id: of.second.id, epoch: of.present.epoch } },
    ]);
    expect(await confirms(of.versions[1]!, of.second, [])).toBe('confirmed');
});

test('a past key that stayed under the file’s key before goes under the present one, with its list', async () => {
    const of = await file();
    of.past.entries[0] = await of.row(of.first, of.lists[0]!, of.old);
    of.past.kept = [];
    const { confirms, ring } = await after(of, await judge(of));
    expect(ring.closes).toEqual([]);
    expect(await confirms(of.versions[0]!, of.first, [])).toBe('confirmed');
});

test('what is kept and opens with nothing, with no key missing, stands in nobody’s way', async () => {
    const of = await file();
    of.past.kept[0]!.keyEnvelope = encode(random(168));
    expect(await judge(of)).toEqual({ repair: null, wait: null });
});

test('a list whose signer can’t be told waits, and isn’t signed again', async () => {
    const { of } = await ended({ by: STRANGER });
    expect(await judge(of, { checked: async () => 'unchecked' })).toEqual({
        repair: null,
        wait: 'list',
    });
    // Nor is one from before made again without its list meanwhile.
    const before = await file();
    before.past.kept = [];
    before.past.entries[0]!.keyEnvelope = encode(random(168));
    const past = [before.old, before.first].map(({ key, epoch }) => ({ key, epoch }));
    expect(await judge(before, { had: past, checked: async () => 'unchecked' })).toEqual({
        repair: null,
        wait: 'list',
    });
});

test('beside a version nothing opens as well: that one never hides it, and nothing is written', async () => {
    const { of } = await ended({ by: STRANGER });
    of.past.versions.push({ ...(await version(4, random(32))), keyId: of.second.id });
    expect(await judge(of, { checked: async () => 'unchecked' })).toEqual({
        repair: null,
        wait: 'list',
    });
    // Once its signer can be told, what the other one waits for hinders nothing.
    const verdict = await judge(of);
    expect([verdict.repair !== null, verdict.wait]).toEqual([true, 'unnamed']);
});

test('a version saved over since, under the file’s key of now, waits for nothing and keeps no wrong name', async () => {
    const of = await file();
    const saved = await version(3, of.present.key);
    of.past.versions = [{ ...saved, keyId: null }];
    expect(await judge(of)).toEqual({ repair: null, wait: null });
    of.past.versions = [{ ...saved, keyId: of.present.id }];
    expect(await judge(of)).toEqual({ repair: null, wait: null });
    // Nor does a key missing on another way hold it up.
    expect((await judge(of, { missing: true })).wait).toBeNull();

    of.past.versions = [{ ...saved, keyId: of.second.id }];
    const verdict = await judge(of);
    expect(verdict.wait).toBeNull();
    const { ring, confirms } = await after(of, verdict);
    expect(ring.named).toEqual([{ versionId: saved.id, key: { id: of.present.id, epoch: 3 } }]);
    expect(await confirms(saved, of.present, [saved])).toBe('confirmed');
});

/* The first key's entry as one that waits, with a list by somebody who may not and a version it never had. */
async function reopened() {
    const of = await file();
    const late = await version(3, of.first.key);
    const list = await closed(of.first.id, [of.versions[0]!, late], STRANGER);
    of.past.entries[0] = await of.row(of.first, list, of.present, { waits: true, rest: '' });
    return { of, list };
}

test('a key closed before keeps its list, though it is said to wait: nothing is signed', async () => {
    const { of } = await reopened();
    const verdict = await judge(of);
    expect(verdict.repair!.sign.size).toBe(0);
    const { ring, opened } = await after(of, verdict);
    expect(ring.closes).toEqual([]);
    expect(opened.get(of.first.id)!.list).toEqual(of.lists[0]!.digest);
});

test('an entry kept from between two changes nobody confirmed settles no list: that one is signed again', async () => {
    const { of, list } = await reopened();
    of.past.kept[0] = {
        ...of.past.kept[0]!,
        keyEnvelope: await entry(of.first, of.old, list.digest),
        since: true,
    };
    of.past.entries[0]!.rest = of.lists[0]!.listed;
    const verdict = await judge(of);
    expect([...verdict.repair!.sign.keys()]).toEqual([of.first.id]);
    const { confirms } = await after(of, verdict);
    expect(await confirms(of.versions[0]!, of.first, [of.versions[0]!])).toBe('confirmed');
});

/*
 * A manager on version 3 keys signs lists in version 2, with other lines than version 1 has. What it can't tell of its
 * own, it doesn't sign; what it wrongly waits for holds the file's comparison up until somebody else does it.
 */
test('a list of version 1 is signed again in version 2 for the records that are there, and for nothing else', async () => {
    const of = await file();
    const [listed, second] = of.versions as [UnnamedVersion, UnnamedVersion];
    // Named since, and on nobody's list: it is under the key. One that is under another key isn't.
    const [since, other] = [await version(3, of.first.key), await version(4, of.second.key)];
    const list = await closed(of.first.id, [listed], MEMBER);
    // The entry names no list, and whoever signed the one there is has left.
    of.past.entries[0] = await of.row(of.first, list, of.present, { waits: true }, null);
    of.past.kept.shift();
    const signed = async (rest: UnnamedVersion[], records = [listed, second, since, other]) => {
        const lines = (await Promise.all(rest.map(lineOf))).map((line) => line!);
        of.past.entries[0]!.rest = encode(listOf(new Uint8Array(0), lines));
        const { repair, wait } = await judge(of, { here: () => false, signs: 2, records });
        return wait ?? repair!.sign.get(of.first.id);
    };
    const inVersion2 = async (...versions: UnnamedVersion[]) => {
        const lines = await Promise.all(versions.map((each) => lineOn(each, 2)));
        const all = listOf(
            new Uint8Array(0),
            lines.map((line) => line!),
        );
        return { count: versions.length, digest: await digestOf(all) };
    };
    expect(await signed([listed])).toEqual(await inVersion2(listed));
    expect(await signed([listed, since])).toEqual(await inVersion2(listed, since));
    // A line no record is there for, and one the server gives with somebody else's signature.
    expect(await signed([listed, since], [listed])).toBe('list');
    const swapped = { ...listed, signature: encode(random(64)) };
    expect(await signed([listed], [swapped])).toBe('list');
    // On nobody's list, and not under this key.
    expect(await signed([listed, other])).toBe('list');
    // Of a link's, found under this key: a list of version 1 has no words for it, and only one of version 2 is signed.
    const ofLink = {
        ...(await version(5, of.first.key)),
        signer: null,
        signature: encode(
            packRecordSignature({
                form: 'written',
                writer: 'link',
                version: 1,
                linkId: ids(900),
                originVersion: null,
                held: false,
                signature: random(64),
            }),
        ),
    };
    of.past.versions = [{ ...ofLink, keyId: of.first.id }];
    expect(await signed([listed])).toEqual(await inVersion2(listed, ofLink));
    expect((await judge(of, { here: () => false })).wait).toBe('list');
    of.past.versions = [];
    // By whatever bytes the server says it has: nobody's list said so.
    const stored = { ...listed, contentSuite: 4, contentRoot: encode(random(32)) };
    const closedOver = await closed(of.first.id, [stored], MEMBER);
    of.past.entries[0] = await of.row(of.first, closedOver, of.present, { waits: true }, null);
    expect(await signed([stored], [stored])).toBe('list');
});

/*
 * A list somebody on version 3 keys closed a key with, its version's line as such a list has it. Whether its signature
 * holds is history.test.ts's to say.
 */
test('a list of version 2 is compared by its own lines, and never signed again as one of version 1', async () => {
    const of = await file();
    const listed = encode((await lineOn(of.versions[0]!, 2))!);
    const digest = random(32);
    const list = { listed, signature: encode(random(76)), signer: MEMBER, digest };
    of.past.entries[0] = await of.row(of.first, list, of.present, { waits: true });
    of.past.kept.shift();
    of.past.versions = [{ ...of.versions[0]!, keyId: of.first.id }];
    const said = {
        checked: async (row: ServedPast['entries'][number]) =>
            row.keyId === of.first.id ? digest : checked(row),
    };
    expect(await judge(of, said)).toEqual({ repair: null, wait: null });
    // One that isn't on it would have to go on a list this app doesn't sign: nothing is written.
    of.past.versions.push({ ...(await version(3, of.first.key)), keyId: of.first.id });
    expect(await judge(of, said)).toEqual({ repair: null, wait: 'list' });
    // An entry that names no list yet gets that one.
    of.past.versions.pop();
    of.past.entries[0]!.keyEnvelope = await entry(of.first, of.present, null);
    const verdict = await judge(of, said);
    expect(encode(verdict.repair!.entries.get(of.first.id)!.list!)).toBe(encode(digest));
    expect(verdict.repair!.sign.size).toBe(0);
});

test('a file in suite 4 is on a list of version 2 by the stored bytes its row names, and waits where it names none', async () => {
    const of = await file();
    const { id, objectId, ...rest } = of.versions[0]!;
    const sealed = await sealVersionRecord(
        {
            suite: 4,
            contentKey: random(32),
            plaintextSize: 5,
            thumbnailBytes: 0,
            thumbnailHash: null,
        },
        of.first.key,
        { ...at, versionId: id, objectId },
    );
    const signed = {
        ...rest,
        id,
        objectId,
        contentSuite: 4,
        contentKeyEnvelope: encode(sealed),
        contentRoot: encode(random(32)),
    };
    const digest = random(32);
    const listed = encode((await lineOn(signed, 2))!);
    const list = { listed, signature: encode(random(76)), signer: MEMBER, digest };
    of.past.entries[0] = await of.row(of.first, list, of.present, { waits: true });
    of.past.kept.shift();
    const judged = (row: UnnamedVersion) => {
        of.past.versions = [{ ...row, keyId: of.first.id }];
        return judge(of, {
            checked: async (row: ServedPast['entries'][number]) =>
                row.keyId === of.first.id ? digest : checked(row),
        });
    };
    expect(await judged(signed)).toEqual({ repair: null, wait: null });
    // Neither is ever put right by a list this app would sign without them.
    expect(await judged({ ...signed, contentRoot: encode(random(32)) })).toEqual({
        repair: null,
        wait: 'list',
    });
    expect(await judged({ ...signed, contentRoot: null })).toEqual({ repair: null, wait: 'list' });
});
