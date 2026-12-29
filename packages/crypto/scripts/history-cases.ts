import { writeFile } from 'node:fs/promises';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import sodium from 'libsodium-wrappers';

/*
 * Writes crates/hushos-core/fixtures/history-cases.json: the bytes of a past key's name, its entry, a version's
 * place on a list and the statement over the list (src/drive/history.ts and its twin). They are put together here
 * from the agreed form alone; nothing is asked of the code they test. Every key, id and nonce comes from its name,
 * so a run changes nothing unless a case did. Run with `bun run --cwd packages/crypto fixtures:history`.
 */
const fixture = new URL('../../../crates/hushos-core/fixtures/history-cases.json', import.meta.url);
await sodium.ready;

const utf8 = (text: string) => new TextEncoder().encode(text);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const seed = (name: string) => sha256(utf8(`history cases: ${name}`));
const uuid = (name: string) => {
    const hex = Buffer.from(seed(name)).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const joined = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const json = (parts: unknown[]) => utf8(JSON.stringify(parts));

const workspaceId = uuid('workspace');
const nodeId = uuid('file');
const [maya, carol] = ['Maya', 'Carol'].map((name) => ({
    userId: uuid(name),
    ...sodium.crypto_sign_seed_keypair(seed(`${name} signs`)),
    seed: seed(`${name} signs`),
    lattice: ml_dsa87.keygen(seed(`${name} signs, the other half`)),
})) as [Signer, Signer];
type Signer = {
    userId: string;
    publicKey: Uint8Array;
    privateKey: Uint8Array;
    seed: Uint8Array;
    lattice: { publicKey: Uint8Array; secretKey: Uint8Array };
};

const keyIdOf = (key: Uint8Array) =>
    sha256(joined(utf8('hushos/drive/key-id/v1'), new Uint8Array(1), key)).slice(0, 16);
const past = seed('the past key');
const keyId = keyIdOf(past);

/* Versions, each with its place on a list, or null where it has none and `refused` where nothing may be said. */
const envelope = (name: string) =>
    joined(seed(name), seed(`${name}, more`), seed(`${name}, end`)).slice(0, 84);
const signature = (name: string) => joined(seed(`${name} r`), seed(`${name} s`));
const version = (name: string) => ({
    versionId: uuid(`version ${name}`),
    objectId: uuid(`object ${name}`),
    contentSuite: 3,
    contentKeyEnvelope: b64(envelope(name)),
    bytes: 'unread' as 'unread' | { root: string },
    signer: maya.userId as string | null,
    signature: b64(signature(name)) as string | null,
    rekeySignature: null as string | null,
});
type Version = ReturnType<typeof version>;
const digestOf = (text: string) => b64(sha256(Buffer.from(text, 'base64url')));
/* The parts both versions of a line begin with. */
const lineOf = (of: Version, listVersion: number) => [
    'hushos/drive/listed',
    listVersion,
    of.versionId,
    of.objectId,
    of.contentSuite,
    digestOf(of.contentKeyEnvelope),
];
const placeOf = (of: Version, counts: string) =>
    sha256(json([...lineOf(of, 1), ['account', of.signer], digestOf(counts)]));
/* In version 2: who signed it, as the signed statement names them, and `ed25519` alone, without its head. */
const placeOfV2 = (of: Version, writer: unknown[], ed25519: Uint8Array) =>
    sha256(
        json([
            ...lineOf(of, 2),
            writer,
            of.bytes === 'unread' ? ['unread'] : ['sha256', of.bytes.root],
            b64(sha256(ed25519)),
        ]),
    );
/* A signature as a row keeps it in version 2: what the row's columns don't say, in front of the 64 bytes. */
const FORMS = { written: 1, saved: 2, resealed: 3, rekeyed: 4 };
function stored(
    name: string,
    of: {
        layout?: number;
        form?: keyof typeof FORMS;
        by?: number;
        version?: number;
        origin?: number;
        link?: string;
    } = {},
) {
    const { layout = 2, form = 'written', version: at = 3, origin = 0, link } = of;
    const head = Buffer.alloc(12);
    head.set([layout, FORMS[form], of.by ?? (link ? 2 : 1), origin ? 1 : 0]);
    head.writeUInt32BE(at, 4);
    head.writeUInt32BE(origin, 8);
    const id = Buffer.from((link ?? '').replaceAll('-', ''), 'hex');
    return b64(joined(head, id, signature(name)));
}

const first = version('first');
const second = { ...version('second'), contentSuite: 2 };
const rekeyed = {
    ...version('rekeyed'),
    signer: carol.userId,
    signature: null,
    rekeySignature: b64(signature('by the key change')),
};
const both = { ...rekeyed, signature: b64(signature('the older form')) };
/* Signed in version 2, and by a link, whose id is in the signature alone. */
const later = { ...version('later'), signature: stored('later') };
const covered = {
    ...version('covered'),
    contentSuite: 4,
    bytes: { root: b64(seed('the root of its bytes')) },
    signature: stored('covered', { version: 9 }),
};
const linkId = uuid('link');
const byLink = {
    ...version('by a link'),
    signer: null,
    signature: stored('by a link', { link: linkId, version: 2 }),
};
/* Carol locked it again under key version 5, over what Maya had signed under 3. */
const lockedLater = {
    ...rekeyed,
    signature: null,
    rekeySignature: stored('by the later key change', { form: 'rekeyed', version: 5, origin: 3 }),
};
const noSignature = { ...version('no signature'), signature: b64(seed('32 bytes')) };
const versions = [
    {
        name: 'as its writer signed it',
        version: first,
        listed: b64(placeOf(first, first.signature!)),
    },
    {
        name: 'of an earlier suite',
        version: second,
        listed: b64(placeOf(second, second.signature!)),
    },
    {
        name: 'sealed again in a key change',
        version: rekeyed,
        listed: b64(placeOf(rekeyed, rekeyed.rekeySignature)),
    },
    {
        name: 'sealed again, with the older signature still beside it',
        version: both,
        listed: b64(placeOf(both, both.rekeySignature)),
    },
    { name: 'nobody signed it', version: { ...first, signature: null }, listed: null },
    { name: 'its writer’s account is gone', version: { ...first, signer: null }, listed: null },
    {
        name: 'signed in version 2: all that is stored of the signature',
        version: later,
        listed: b64(placeOf(later, later.signature)),
    },
    {
        name: 'sealed again by a device on version 3, the same way',
        version: lockedLater,
        listed: b64(placeOf(lockedLater, lockedLater.rekeySignature)),
    },
    { name: 'a link wrote it', version: byLink, refused: true },
    { name: 'signed in a form that came after this app', version: newer(), refused: true },
    {
        name: 'with something that is no signature: as it is, which verifies for nobody',
        version: noSignature,
        listed: b64(placeOf(noSignature, noSignature.signature)),
    },
    ...[
        {
            name: 'signed in version 1, which says no key version',
            version: first,
            listed: b64(placeOfV2(first, ['account', maya.userId], signature('first'))),
        },
        {
            name: 'signed in version 2, by the key version its head names',
            version: later,
            listed: b64(placeOfV2(later, ['account', maya.userId, 3], signature('later'))),
        },
        {
            name: 'whose bytes are covered',
            version: covered,
            listed: b64(placeOfV2(covered, ['account', maya.userId, 9], signature('covered'))),
        },
        {
            name: 'sealed again: whoever did, by the number in their head',
            version: lockedLater,
            listed: b64(
                placeOfV2(
                    lockedLater,
                    ['account', carol.userId, 5],
                    signature('by the later key change'),
                ),
            ),
        },
        {
            name: 'sealed again by a member still on version 2',
            version: rekeyed,
            listed: b64(
                placeOfV2(rekeyed, ['account', carol.userId], signature('by the key change')),
            ),
        },
        {
            name: 'a link wrote it',
            version: byLink,
            listed: b64(placeOfV2(byLink, ['link', linkId, 2], signature('by a link'))),
        },
        { name: 'nobody signed it', version: { ...later, signature: null }, listed: null },
        { name: 'its writer’s account is gone', version: { ...later, signer: null }, listed: null },
        { name: 'signed in a form that came after this app', version: newer(), refused: true },
        { name: 'with something that is no signature', version: noSignature, refused: true },
        {
            name: 'in suite 4 without its bytes',
            version: { ...covered, bytes: 'unread' },
            refused: true,
        },
        { name: 'in suite 3 with a root', version: { ...covered, contentSuite: 3 }, refused: true },
        { name: 'in a suite after 4', version: { ...covered, contentSuite: 5 }, refused: true },
    ].map((each) => ({ ...each, listVersion: 2, name: `on a list of version 2: ${each.name}` })),
    { name: 'a list of version 3', listVersion: 3, version: first, refused: true },
    {
        name: 'nobody signed it, for a list of version 3',
        listVersion: 3,
        version: { ...first, signature: null },
        refused: true,
    },
    {
        name: 'an id in capitals',
        version: { ...first, versionId: first.versionId.toUpperCase() },
        refused: true,
    },
    { name: 'no suite', version: { ...first, contentSuite: 0 }, refused: true },
];

function newer(): Version {
    return { ...later, signature: stored('later', { layout: 3 }) };
}

/* Lists as they are served, each with the digest a reader gets for it, or null. */
const twoListed = joined(
    placeOf(first, first.signature!),
    placeOf(rekeyed, rekeyed.rekeySignature),
);
type Changes = {
    version?: number;
    closes?: unknown[];
    listed?: Uint8Array;
    count?: number;
    signer?: Signer;
};
function signed({
    version: at = 1,
    closes,
    listed = twoListed,
    count,
    signer = maya,
}: Changes = {}) {
    const statement = json([
        'hushos/drive/sig/history',
        at,
        'written',
        ['account', signer.userId, 4],
        workspaceId,
        nodeId,
        closes ?? ['key', b64(keyId)],
        count ?? listed.length / 32,
        b64(sha256(listed)),
    ]);
    return {
        list: {
            version: at,
            workspaceId,
            nodeId,
            closes: closes ?? ['key', b64(keyId)],
            signer: { userId: signer.userId, keyVersion: 4 },
        },
        listed: b64(listed),
        signature: b64(sodium.crypto_sign_detached(statement, signer.privateKey)),
        signingPublicKey: b64(signer.publicKey),
        statement: new TextDecoder().decode(statement),
        digest: b64(sha256(statement)),
    };
}
const good = signed();
const { statement: _, digest: __, ...served } = good;
const lists = [
    { name: 'two versions', signingSeed: b64(maya.seed), ...good },
    {
        name: 'none, which says that there were none',
        signingSeed: b64(maya.seed),
        ...signed({ listed: new Uint8Array(0) }),
    },
    { name: 'by a member', signingSeed: b64(carol.seed), ...signed({ signer: carol }) },
];
const refusedLists = [
    { name: 'one taken off', ...served, listed: b64(twoListed.slice(0, 32)) },
    { name: 'one put on', ...served, listed: b64(joined(twoListed, seed('another'))) },
    {
        name: 'in another order',
        ...served,
        listed: b64(joined(twoListed.slice(32), twoListed.slice(0, 32))),
    },
    { name: 'not whole', ...served, listed: b64(twoListed.slice(0, 63)) },
    { name: 'a count that isn’t the list’s', ...signed({ count: 3 }) },
    {
        name: 'of another key',
        ...served,
        list: { ...served.list, closes: ['key', b64(keyIdOf(seed('another key')))] },
    },
    { name: 'of another file', ...served, list: { ...served.list, nodeId: uuid('another file') } },
    {
        name: 'of another drive',
        ...served,
        list: { ...served.list, workspaceId: uuid('another workspace') },
    },
    {
        name: 'said to be another person’s',
        ...served,
        list: { ...served.list, signer: { userId: carol.userId, keyVersion: 4 } },
    },
    {
        name: 'said to be by another key of theirs',
        ...served,
        list: { ...served.list, signer: { userId: maya.userId, keyVersion: 5 } },
    },
    { name: 'under somebody else’s key', ...served, signingPublicKey: b64(carol.publicKey) },
    { name: 'of version 2, by its Ed25519 half alone', ...signed({ version: 2 }) },
    { name: 'of everything before the upgrade', ...signed({ closes: ['upgrade'] }) },
].map(({ name, list, listed, signature: by, signingPublicKey }) => ({
    name,
    list,
    listed,
    signature: by,
    signingPublicKey,
}));

/*
 * Lists of version 2, with both halves and the pair they are checked with; `expected` is the statement's digest, null
 * where the list doesn't hold and `unchecked` where the server gave no lattice half. A leaf of a batch is
 * sha256(0 || u16be(index) || sha256(statement)), a node sha256(1 || left || right).
 */
const CONTEXT = utf8('hushos/identity/v3');
const leaf = (index: number, text: string) =>
    sha256(joined(Uint8Array.of(0, index >> 8, index & 255), sha256(utf8(text))));
function batched(texts: string[], at: number, by = maya, keyVersion = 4) {
    const leaves = texts.map((text, index) => leaf(index, text));
    const root = leaves.length === 1 ? leaves[0]! : sha256(joined(Uint8Array.of(1), ...leaves));
    const batch = json([
        'hushos/drive/sig/batch',
        1,
        ['account', by.userId, keyVersion],
        texts.length,
        b64(root),
    ]);
    return {
        signature: b64(
            ml_dsa87.sign(batch, by.lattice.secretKey, { context: CONTEXT, extraEntropy: false }),
        ),
        count: texts.length,
        index: at,
        path: b64(joined(...leaves.filter((_, index) => index !== at))),
    };
}
const pairOf = (of: Signer, keyVersion = 4) => ({
    userId: of.userId,
    keyVersion,
    signingPublicKey: b64(of.publicKey),
    mlDsaPublicKey: b64(of.lattice.publicKey),
});
const v2 = signed({ version: 2 });
const empty = signed({ version: 2, listed: new Uint8Array(0) });
const [alone, second2] = [batched([v2.statement], 0), batched([empty.statement, v2.statement], 1)];
const takenOff = b64(twoListed.slice(0, 32));
const upgrade = signed({ version: 2, closes: ['upgrade'] });
const shown = {
    list: v2.list,
    listed: v2.listed,
    signature: v2.signature,
    proof: alone as typeof alone | null | 'not asked',
    keys: pairOf(maya),
    expected: v2.digest as string | null,
};
const listsV2 = [
    { name: 'both halves', signingSeed: b64(maya.seed), statement: v2.statement, ...shown },
    { name: 'the second of two in a batch', ...shown, proof: second2 },
    { name: 'only listed', ...shown, proof: 'not asked' },
    { name: 'the lattice half held back', ...shown, proof: null, expected: 'unchecked' },
    {
        name: 'none, which says that there were none',
        ...shown,
        listed: empty.listed,
        signature: empty.signature,
        proof: { ...second2, index: 0, path: b64(leaf(1, v2.statement)) },
        expected: empty.digest,
    },
    {
        name: 'the lattice half of another list',
        ...shown,
        proof: { ...second2, index: 0 },
        expected: null,
    },
    {
        name: 'the lattice half by somebody else',
        ...shown,
        proof: batched([v2.statement], 0, carol),
        expected: null,
    },
    {
        name: 'the Ed25519 half of another list',
        ...shown,
        signature: empty.signature,
        expected: null,
    },
    { name: 'one taken off', ...shown, listed: takenOff, expected: null },
    {
        name: 'one taken off, only listed',
        ...shown,
        listed: takenOff,
        proof: 'not asked',
        expected: null,
    },
    { name: 'the pair of another key version', ...shown, keys: pairOf(maya, 5), expected: null },
    { name: 'somebody else’s pair', ...shown, keys: pairOf(carol), expected: null },
    {
        name: 'of version 1, with a lattice half',
        ...shown,
        list: good.list,
        signature: good.signature,
        proof: batched([good.statement], 0),
        expected: null,
    },
    {
        name: 'of everything before the upgrade',
        ...shown,
        list: upgrade.list,
        signature: upgrade.signature,
        proof: batched([upgrade.statement], 0),
        expected: null,
    },
];

/* A list's signature as its row keeps it, for a signer of key version 4. */
const listSignatures = [
    { name: 'version 1', stored: b64(signature('x')), is: 1 },
    { name: 'version 2', stored: stored('x', { version: 4 }), is: 2 },
    { name: 'under another key version than the row says', stored: stored('x'), is: null },
    {
        name: 'signed as a record taken in',
        stored: stored('x', { version: 4, form: 'saved' }),
        is: null,
    },
    {
        name: 'signed as a key change',
        stored: stored('x', { version: 4, form: 'rekeyed', origin: 4 }),
        is: null,
    },
    { name: 'by a link', stored: stored('x', { version: 4, link: linkId }), is: null },
    {
        name: 'in a form that came after this app',
        stored: stored('x', { version: 4, layout: 3 }),
        is: null,
    },
].map((each) => ({ ...each, signature: b64(signature('x')) }));

/* Entries under the file's present key, and what is in them; null where one doesn't open. */
const present = seed('the present key');
const listDigest = sha256(utf8(good.statement));
const upgradeDigest = seed('an upgrade list’s statement');
const reserved = seed('what a later release says there');
const NONE = new Uint8Array(32);
const context = { workspaceId, nodeId, keyId: b64(keyId), keyEpoch: 9 };
function sealed(name: string, inside: Uint8Array, at: unknown[] = []) {
    const aad = json([
        'hushos/drive/history-key',
        1,
        at[0] ?? workspaceId,
        at[1] ?? nodeId,
        at[2] ?? b64(keyId),
        at[3] ?? 9,
    ]);
    const nonce = seed(`nonce of ${name}`).slice(0, 24);
    return b64(
        joined(
            nonce,
            sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(inside, aad, null, nonce, present),
        ),
    );
}
const entry = (
    name: string,
    inside: Uint8Array,
    opens: Partial<Record<'list' | 'upgrade' | 'reserved', string>> | null,
    at?: unknown[],
) => ({
    name,
    context,
    presentKey: b64(present),
    envelope: sealed(name, inside, at),
    opens: opens && { key: b64(past), list: null, upgrade: null, reserved: null, ...opens },
});
const whole = joined(past, listDigest, NONE, NONE);
const entries = [
    entry('a key and its list', whole, { list: b64(listDigest) }),
    entry('a key whose list is still to come', joined(past, NONE, NONE, NONE), {}),
    entry('with an upgrade list', joined(past, listDigest, upgradeDigest, NONE), {
        list: b64(listDigest),
        upgrade: b64(upgradeDigest),
    }),
    entry('with something in the reserved bytes', joined(past, listDigest, NONE, reserved), {
        list: b64(listDigest),
        reserved: b64(reserved),
    }),
    entry(
        'another key inside than it is named for',
        joined(seed('another key'), listDigest, NONE, NONE),
        null,
    ),
    entry('of another file', whole, null, [undefined, uuid('another file')]),
    entry('of another drive', whole, null, [uuid('another workspace')]),
    entry('served for another past key', whole, null, [
        undefined,
        undefined,
        b64(keyIdOf(seed('another key'))),
    ]),
    entry('of an earlier key change', whole, null, [undefined, undefined, undefined, 8]),
    entry('a key alone, without the lists', past, null),
    entry('without the reserved bytes', joined(past, listDigest, NONE), null),
];

await writeFile(
    fixture,
    `${JSON.stringify(
        {
            keyIds: [
                { key: b64(past), keyId: b64(keyId) },
                { key: b64(present), keyId: b64(keyIdOf(present)) },
            ],
            versions: versions.map((each) => ({ listVersion: 1, refused: false, ...each })),
            lists,
            refusedLists,
            listsV2,
            listSignatures,
            entries,
        },
        null,
        4,
    )}\n`,
);
