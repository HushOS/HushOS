import { writeFile } from 'node:fs/promises';
import { sha256 } from '@noble/hashes/sha2.js';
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
})) as [Signer, Signer];
type Signer = { userId: string; publicKey: Uint8Array; privateKey: Uint8Array; seed: Uint8Array };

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
    writer: ['account', maya.userId, 1] as [string, string, number],
    signature: b64(signature(name)) as string | null,
    rekeySignature: null as string | null,
});
type Version = ReturnType<typeof version>;
const placeOf = (of: Version, counts: string) =>
    sha256(
        json([
            'hushos/drive/listed',
            1,
            of.versionId,
            of.objectId,
            of.contentSuite,
            b64(sha256(Buffer.from(of.contentKeyEnvelope, 'base64url'))),
            of.writer.slice(0, 2),
            b64(sha256(Buffer.from(counts, 'base64url'))),
        ]),
    );

const first = version('first');
const second = { ...version('second'), contentSuite: 2 };
const rekeyed = {
    ...version('rekeyed'),
    writer: ['account', carol.userId, 1] as [string, string, number],
    signature: null,
    rekeySignature: b64(signature('by the key change')),
};
const both = { ...rekeyed, signature: b64(signature('the older form')) };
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
        name: 'the same whatever key version its writer had',
        version: { ...first, writer: ['account', maya.userId, 7] },
        listed: b64(placeOf(first, first.signature!)),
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
    {
        name: 'a link wrote it',
        version: { ...first, writer: ['link', uuid('link'), 1] },
        refused: true,
    },
    { name: 'a list of version 2', listVersion: 2, version: first, refused: true },
    {
        name: 'nobody signed it, for a list of version 2',
        listVersion: 2,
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
    { name: 'of version 2, signed as version 1 is', ...signed({ version: 2 }) },
    { name: 'of everything before the upgrade', ...signed({ closes: ['upgrade'] }) },
].map(({ name, list, listed, signature: by, signingPublicKey }) => ({
    name,
    list,
    listed,
    signature: by,
    signingPublicKey,
}));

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
            entries,
        },
        null,
        4,
    )}\n`,
);
