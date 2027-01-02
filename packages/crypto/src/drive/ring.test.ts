import sodium from 'libsodium-wrappers';
import { beforeAll, expect, test } from 'vitest';
import { rekeyNode } from '../groups/rotation-records';
import { decode, encode } from '../primitives/keys';
import { generateKey } from './drive';
import {
    historyKeyId,
    listedVersion,
    openHistoryEntry,
    sealHistoryEntry,
    signHistoryList,
    type ListSigner,
} from './history';
import { signedFile } from '../testing';
import { digestOf, MOST_WITH_A_FILE, rekeyRing, type ServedHistory } from './ring';

/*
 * The device's part of a file's past keys (ring.ts) on a server that doesn't say what it has. What the file's next
 * entry holds decides which list a version has to be on from then on, so nothing served may stand in for it.
 */
const at = {
    workspaceId: '0b0e7a52-6a6d-4a5b-8a43-0d1f3f0f7c11',
    nodeId: '5a5b1f0e-3f0c-4f0e-9d0b-6a1f7f0b2c22',
};
const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
type Entry = ServedHistory['entries'][number];
let signing: Record<string, { publicKey: Uint8Array; privateKey: Uint8Array }>;
beforeAll(async () => {
    await sodium.ready;
    signing = { [OWNER]: sodium.crypto_sign_keypair(), [OTHER]: sodium.crypto_sign_keypair() };
});

const lineOf = (n: number) => new Uint8Array(32).fill(n);
const idOf = async (key: Uint8Array) => encode(await historyKeyId(key));
/* A list of one version that closes `key`, signed by `by`: as served, and the digest of what they signed. */
async function closedBy(key: Uint8Array, by: string, line = lineOf(1)) {
    const listed = new Uint8Array(await crypto.subtle.digest('SHA-256', line.slice()));
    const list = {
        version: 1,
        ...at,
        closes: { key: await historyKeyId(key) },
        signer: { userId: by, keyVersion: 1 },
    };
    const made = await signHistoryList(list, 1, listed, signing[by]!.privateKey);
    return {
        served: {
            listed: encode(line),
            signerId: by,
            signerKeyVersion: 1,
            signature: encode(made.signature),
        },
        digest: made.statementDigest,
    };
}
/* What a later release may have put in an entry. */
const [UPGRADE, RESERVED] = [generateKey(), generateKey()];
/* A file with one past key, its entry under the present one. */
async function file() {
    const [past, own, fresh] = [generateKey(), generateKey(), generateKey()];
    const keyId = await idOf(past);
    const { digest } = await closedBy(past, OWNER);
    const sealed = async (under: Uint8Array, keyEpoch: number): Promise<Entry> => ({
        keyId,
        keyEnvelope: encode(
            await sealHistoryEntry({ ...at, keyId: decode(keyId), keyEpoch }, under, {
                key: past,
                list: digest,
                upgrade: UPGRADE,
                reserved: RESERVED,
            }),
        ),
        keyEpoch,
        ofEpoch: 1,
        closed: null,
    });
    return { past, own, fresh, keyId, digest, sealed, entry: await sealed(own, 2) };
}
type File = Awaited<ReturnType<typeof file>>;
const knows = (userId: string): ListSigner =>
    userId === OWNER ? { keys: [signing[OWNER]!.publicKey], linksLoaded: true } : null;
async function rekeyed(
    of: File,
    served: Partial<ServedHistory>,
    how: Partial<Parameters<typeof rekeyRing>[0]> = {},
) {
    const ring = await rekeyRing({
        ...at,
        kind: 'file',
        history: { entries: [], open: [], unnamed: [], ...served },
        keys: [{ key: of.own, epoch: 2 }],
        keyEpoch: 2,
        fresh: of.fresh,
        targetEpoch: 3,
        signer: { userId: OWNER, keyVersion: 1, signingKey: signing[OWNER]!.privateKey },
        closer: knows,
        ...how,
    });
    const holds = async (keyId: string) => {
        const { keyEnvelope } = ring.entries.find((entry) => entry.keyId === keyId)!;
        if (!keyEnvelope) return null;
        const context = { ...at, keyId: decode(keyId), keyEpoch: 3 };
        return openHistoryEntry(context, of.fresh, decode(keyEnvelope));
    };
    return { ring, holds };
}
/* The past key again, without its envelope: with a list of another version that `by` signed. */
const unsealed = async (of: File, by: string): Promise<Entry> => ({
    ...of.entry,
    keyEnvelope: null,
    closed: (await closedBy(of.past, by, lineOf(9))).served,
});

test.each([OWNER, OTHER])(
    'a past key served twice is refused, whoever signed its other list (%s)',
    async (by) => {
        const of = await file();
        const second = await unsealed(of, by);
        for (const entries of [
            [of.entry, second],
            [second, of.entry],
        ])
            await expect(rekeyed(of, { entries })).rejects.toThrow('Invalid list.');
        expect((await (await rekeyed(of, { entries: [of.entry] })).holds(of.keyId))!.list).toEqual(
            of.digest,
        );
    },
);

test('what a later release put in an entry goes along with it', async () => {
    const of = await file();
    const held = await (await rekeyed(of, { entries: [of.entry] })).holds(of.keyId);
    expect(held).toEqual({ key: of.past, list: of.digest, upgrade: UPGRADE, reserved: RESERVED });
});

test('nor may it be served as one that no list closes', async () => {
    const of = await file();
    const open = { keyId: of.keyId, count: 1, digest: encode(lineOf(9)), listed: null };
    await expect(rekeyed(of, { entries: [of.entry], open: [open] })).rejects.toThrow('Invalid');
    await expect(rekeyed(of, { open: [open, open] })).rejects.toThrow('Invalid');
});

test('the key that ends has no list yet, but for one that takes the place of a later key', async () => {
    const of = await file();
    const { served } = await closedBy(of.own, OWNER);
    const own = { ...of.entry, keyId: await idOf(of.own), keyEnvelope: null, closed: served };
    await expect(rekeyed(of, { entries: [own] })).rejects.toThrow('Invalid list.');
    const { ring } = await rekeyed(of, { entries: [of.entry, own] }, { goesBack: true });
    expect(ring.entries.map(({ keyEnvelope }) => keyEnvelope !== null)).toEqual([true, true]);
});

/* Signed all the same, the server would refuse the file each time: a batch has to be asked for again. */
test('a list is signed in the version its lines were asked for in, or the keys have changed since', async () => {
    const of = await file();
    const open = [{ keyId: await idOf(of.own), count: 1, digest: encode(lineOf(9)), listed: null }];
    const now = { userId: OWNER, keyVersion: 1, signingKey: signing[OWNER]!.privateKey };
    const upgraded = { signer: { ...now, inVersion2: { kept: () => 'in version 2' } } };
    const moved = 'Your keys changed. Try again.';
    await expect(rekeyed(of, { open }, upgraded)).rejects.toThrow(moved);
    await expect(rekeyed(of, { open, list: 2 })).rejects.toThrow(moved);
    const { ring } = await rekeyed(of, { open, list: 2 }, upgraded);
    expect(ring.closes.map(({ signature }) => signature)).toEqual(['in version 2']);
    // What a comparison found has to be signed again is compared once more.
    const sign = new Map([[of.keyId, { count: 1, digest: lineOf(9) }]]);
    const back = { keys: new Map(), entries: new Map(), names: new Map(), sign };
    await expect(rekeyed(of, { list: 2 }, { ...upgraded, back })).rejects.toThrow(
        'this is compared once more',
    );
});

test('on a list of version 2 a file whose stored pieces are signed is named with their root', async () => {
    const of = await file();
    const ids = { versionId: OWNER, objectId: OTHER };
    const stored = await signedFile({ ...at, ...ids }, of.own, new Uint8Array(100));
    const version = {
        id: ids.versionId,
        objectId: ids.objectId,
        contentSuite: 4,
        contentKeyEnvelope: stored.envelope,
        contentRoot: stored.root,
        plaintextSize: null,
        signer: OTHER,
        signature: encode(new Uint8Array(64).fill(3)),
        rekey: null,
    };
    const signer = { userId: OWNER, keyVersion: 1, signingKey: signing[OWNER]!.privateKey };
    const over: Uint8Array[] = [];
    const kept = (_signature: Uint8Array, statement: Uint8Array) => {
        over.push(statement);
        return 'in version 2';
    };
    await rekeyed(
        of,
        { unnamed: [version], list: 2 },
        { signer: { ...signer, inVersion2: { kept } } },
    );
    const line = await listedVersion(2, {
        ...ids,
        contentSuite: 4,
        contentKeyEnvelope: decode(stored.envelope),
        bytes: { root: stored.root },
        signerId: OTHER,
        signature: new Uint8Array(64).fill(3),
        rekeySignature: null,
    });
    const list = {
        version: 2,
        ...at,
        closes: { key: await historyKeyId(of.own) },
        signer: { userId: OWNER, keyVersion: 1 },
    };
    const said = await signHistoryList(list, 1, await digestOf(line!), signer.signingKey);
    expect(over).toEqual([said.statement]);
});

test('a list beside an envelope says nothing: what the entry holds goes along', async () => {
    const of = await file();
    const { closed } = await unsealed(of, OWNER);
    const { holds } = await rekeyed(of, { entries: [{ ...of.entry, closed }] });
    expect((await holds(of.keyId))!.list).toEqual(of.digest);
});

test('a key closed without it takes the list only from whoever may have signed one', async () => {
    const of = await file();
    const keys = [
        { key: of.own, epoch: 2 },
        { key: of.past, epoch: 1 },
    ];
    const given = async (entry: Entry, closer = knows) => {
        const { holds, ring } = await rekeyed(of, { entries: [entry] }, { keys, closer });
        expect(ring.closes).toEqual([]);
        return holds(of.keyId);
    };
    const his = await unsealed(of, OWNER);
    const { digest } = await closedBy(of.past, OWNER, lineOf(9));
    expect((await given(his))!.list).toEqual(digest);
    // By nobody who may, or altered since: the key is there, and no list with it.
    const altered = { ...his, closed: { ...his.closed!, listed: encode(lineOf(8)) } };
    for (const entry of [await unsealed(of, OTHER), altered])
        expect(await given(entry)).toMatchObject({ key: of.past, list: null });
    // By somebody whose keys can't be told now: left as it is, for when they can.
    expect(await given(his, () => 'unchecked')).toBeNull();
});

test('an entry opens with a key the file had at two epochs, at either of them', async () => {
    const of = await file();
    for (const epoch of [2, 5]) {
        const { holds } = await rekeyed(
            of,
            { entries: [await of.sealed(of.own, epoch)] },
            {
                keys: [
                    { key: generateKey(), epoch: 7 },
                    { key: of.own, epoch: 2 },
                    { key: of.own, epoch: 5 },
                ],
            },
        );
        expect((await holds(of.keyId))?.key).toEqual(of.past);
    }
});

test('no more goes with one file than the server takes, and it is counted before any of it is opened or signed', async () => {
    const of = await file();
    const id = (n: number) => encode(Uint8Array.of(n >> 8, n, ...new Uint8Array(14)));
    const version = {
        id: OTHER,
        objectId: OWNER,
        contentSuite: 2,
        contentKeyEnvelope: encode(new Uint8Array(84)),
        plaintextSize: null,
        signer: null,
        signature: null,
    };
    // Refused for itself, were it read.
    const unread = { ...version, contentKeyEnvelope: '*' };
    const closed = { ...of.entry, keyEnvelope: null };
    const open = { count: 1, digest: encode(new Uint8Array(32)), listed: null };
    const many = <T>(n: number, one: (n: number) => T) =>
        Array.from({ length: n }, (_, at) => one(at));
    const served: Record<string, (n: number) => Partial<ServedHistory>> = {
        entries: (n) => ({ entries: many(n, (at) => ({ ...closed, keyId: id(at) })) }),
        open: (n) => ({ open: many(n, (at) => ({ ...open, keyId: id(at) })) }),
        unnamed: (n) => ({ unnamed: many(n, () => (n > MOST_WITH_A_FILE ? unread : version)) }),
    };
    for (const [field, history] of Object.entries(served)) {
        await expect(rekeyed(of, history(MOST_WITH_A_FILE)), field).resolves.toBeDefined();
        const over = rekeyed(of, history(MOST_WITH_A_FILE + 1), {
            // Nothing can be signed with this one.
            signer: { userId: OWNER, keyVersion: 1, signingKey: new Uint8Array(1) },
        });
        await expect(over, field).rejects.toThrow('Invalid list.');
    }
    // With what a comparison adds: one more list to sign.
    const sign = new Map([[id(MOST_WITH_A_FILE), { count: 1, digest: new Uint8Array(32) }]]);
    const back = { keys: new Map(), entries: new Map(), sign, names: new Map() };
    const [all, one] = [served.open!(MOST_WITH_A_FILE), served.open!(MOST_WITH_A_FILE - 1)];
    await expect(rekeyed(of, one, { back })).resolves.toBeDefined();
    await expect(rekeyed(of, all, { back })).rejects.toThrow('Invalid list.');
    // One that the change seals under the new key gets no name in it.
    const leave = [{ ...version, id: OWNER }];
    const unnamed = [...served.unnamed!(MOST_WITH_A_FILE).unnamed!, ...leave];
    await expect(rekeyed(of, { unnamed }, { leave })).resolves.toBeDefined();
});

/*
 * A dead key was given in the change, which closed the file's own. A look finds what the file had before; a
 * comparison puts back the key it had, and says nothing of the past where it can't tell who signed a list.
 */
test.each([
    ['by a look, whatever a comparison that wasn’t through found in later ones', true],
    ['by a comparison that couldn’t tell of its past', false],
])('a file given its key from before the change has its entries of then: %s', async (_, look) => {
    const of = await file();
    const dead = generateKey();
    const own = await idOf(of.own);
    const first = await of.sealed(dead, 3);
    const later: Entry = { ...first, keyId: own, ofEpoch: 2 };
    const version = { id: OTHER, objectId: OWNER, contentSuite: 2, plaintextSize: null };
    const unopened = { ...version, contentKeyEnvelope: encode(new Uint8Array(84)) };
    const wrong = { ...unopened, signer: null, signature: null };
    const change = (kind: 'folder' | 'file'): Parameters<typeof rekeyNode>[0] => ({
        workspaceId: at.workspaceId,
        targetEpoch: 4,
        granterUserId: OWNER,
        writers: async () => null,
        node: {
            id: at.nodeId,
            kind,
            parentId: OTHER,
            parentKeyEpoch: 3,
            keyEpoch: look ? 2 : 3,
            wrappedParentKeyEpoch: 2,
            keyEnvelope: '',
            metadataVersion: 1,
            metadataEnvelope: encode(new Uint8Array(40)),
            metadataSigner: null,
            metadataSignature: null,
            metadataUnopened: true,
            versions: [],
            shares: [],
            links: [],
            againAt: 4,
            ...(look ? { fromBefore: true } : {}),
            history: {
                entries: [first, later],
                open: [],
                unnamed: [],
                before: { entries: [of.entry], open: [], keyEpoch: 2 },
            },
        },
        replaced: {
            name: null,
            versions: new Map(),
            past: look
                ? {
                      keys: new Map(),
                      entries: new Map(),
                      sign: new Map(),
                      names: new Map([[wrong.id, { version: wrong, key: null }]]),
                  }
                : null,
        },
        judge: async () => 'resealed',
        closer: knows,
        old: of.own,
        goesBack: !look,
        fresh: of.fresh,
        parentKey: generateKey(),
        ownerKind: 'personal',
        signer: () => ({
            userId: OWNER,
            keyVersion: 1,
            signingKey: signing[OWNER]!.privateKey,
            hybridKeys: () => {
                throw new Error('Nothing is shared.');
            },
        }),
    });
    // The same said of a folder, which has no past keys.
    await expect(rekeyNode(change('folder'))).rejects.toThrow('Invalid list.');
    const { ring } = await rekeyNode(change('file'));
    expect(ring).toMatchObject({ fromBefore: true, named: [] });
    expect(ring!.entries.map(({ keyId }) => keyId)).toEqual([of.keyId]);
    const context = { ...at, keyId: decode(of.keyId), keyEpoch: 4 };
    const entry = await openHistoryEntry(context, of.fresh, decode(ring!.entries[0]!.keyEnvelope!));
    expect([entry.key, entry.list]).toEqual([of.past, of.digest]);
});
