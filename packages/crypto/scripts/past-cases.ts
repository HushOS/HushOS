import { writeFile } from 'node:fs/promises';
import { sha256 } from '@noble/hashes/sha2.js';
import sodium from 'libsodium-wrappers';

/*
 * Writes crates/hushos-core/fixtures/past-cases.json: what a file's past keys become in a key change (src/drive/ring.ts),
 * what a manager's device makes of them after somebody else's (src/drive/replaced-history.ts), and what a reader finds
 * an earlier version under (src/drive/past-versions.ts), with the twins of all three. Every outcome is stated here by
 * hand, and every byte is put together from the agreed form alone; nothing is asked of the code they test. The format
 * and the rules are in past-cases.md beside it. Every key, id and nonce comes from its name, so a run changes nothing
 * unless a case did. Run with `bun run --cwd packages/crypto fixtures:past`.
 */
const fixture = new URL('../../../crates/hushos-core/fixtures/past-cases.json', import.meta.url);
await sodium.ready;

const utf8 = (text: string) => new TextEncoder().encode(text);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const raw = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'));
const seed = (name: string) => sha256(utf8(`past cases: ${name}`));
const uuid = (name: string) => {
    const hex = Buffer.from(seed(name)).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const joined = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const json = (parts: unknown[]) => utf8(JSON.stringify(parts));
const noise = (name: string, length: number) =>
    joined(
        ...Array.from({ length: Math.ceil(length / 32) }, (_, at) => seed(`${name} ${at}`)),
    ).slice(0, length);

const at = { workspaceId: uuid('workspace'), nodeId: uuid('file') };
const person = (name: string) => ({
    userId: uuid(name),
    seed: seed(`${name} signs`),
    ...sodium.crypto_sign_seed_keypair(seed(`${name} signs`)),
});
type Person = ReturnType<typeof person>;
/* Maya manages the family, or owns the drive. Carol is a member, Dave has left, and Eve was never one. */
const [maya, carol, dave, eve] = ['Maya', 'Carol', 'Dave', 'Eve'].map(person) as [
    Person,
    Person,
    Person,
    Person,
];
/* Whose signature may close a key here: all the keys each has had. */
const signer = (who: Person, said: { keys?: Uint8Array[]; linksLoaded?: boolean } = {}) => ({
    userId: who.userId,
    keys: (said.keys ?? [who.publicKey]).map(b64),
    linksLoaded: said.linksLoaded ?? true,
});
const unchecked = (who: Person) => ({ userId: who.userId, unchecked: true });
const SIGNERS = [signer(maya), signer(carol), signer(dave)];

let nonces = 0;
function seal(inside: Uint8Array, key: Uint8Array, aad: unknown[]) {
    const nonce = seed(`nonce ${nonces++}`).slice(0, 24);
    const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
        inside,
        json(aad),
        null,
        nonce,
        key,
    );
    return b64(joined(nonce, sealed));
}

type Key = { key: Uint8Array; id: string; epoch: number };
const key = (name: string, epoch: number): Key => {
    const bytes = seed(`the key ${name}`);
    const named = sha256(joined(utf8('hushos/drive/key-id/v1'), new Uint8Array(1), bytes));
    return { key: bytes, id: b64(named.slice(0, 16)), epoch };
};
const held = ({ key: bytes, epoch }: Key) => ({ key: b64(bytes), epoch });

/* What an entry holds. */
type Inside = { list?: string | null; upgrade?: string | null; reserved?: string | null };
const holds = (of: Key, inside: Inside = {}) => ({
    key: b64(of.key),
    list: null,
    upgrade: null,
    reserved: null,
    ...inside,
});
const entry = (of: Key, under: Key, inside: Inside = {}, epoch = under.epoch) => {
    const part = (digest?: string | null) => (digest ? raw(digest) : new Uint8Array(32));
    return seal(
        joined(of.key, part(inside.list), part(inside.upgrade), part(inside.reserved)),
        under.key,
        ['hushos/drive/history-key', 1, at.workspaceId, at.nodeId, of.id, epoch],
    );
};
/* Sealed, and opened by nobody. */
const shutEntry = (name: string) => b64(noise(name, 168));

type Version = {
    id: string;
    objectId: string;
    contentSuite: number;
    contentKeyEnvelope: string;
    signer: string | null;
    signature: string | null;
    rekey?: { signature: string } | null;
};
function version(name: string, under: Key, said: Partial<Version> = {}): Version {
    const [id, objectId] = [uuid(`version ${name}`), uuid(`object ${name}`)];
    const contentSuite = said.contentSuite ?? 3;
    // Of the first suite the content's key alone; since then its size and its thumbnail's beside it.
    const record = noise(`record ${name}`, contentSuite === 1 ? 32 : 44);
    const { workspaceId, nodeId } = at;
    const aad = ['hushos/drive/content-key', contentSuite, workspaceId, nodeId, id, objectId];
    return {
        id,
        objectId,
        contentSuite,
        contentKeyEnvelope: seal(record, under.key, aad),
        signer: carol.userId,
        signature: b64(noise(`signature ${name}`, 64)),
        ...said,
    };
}
/* A version's line on a list. */
function line(of: Version) {
    const hashed = (text: string) => b64(sha256(raw(text)));
    return sha256(
        json([
            'hushos/drive/listed',
            1,
            of.id,
            of.objectId,
            of.contentSuite,
            hashed(of.contentKeyEnvelope),
            ['account', of.signer],
            hashed(of.rekey?.signature ?? of.signature!),
        ]),
    );
}
const lines = (...versions: Version[]) =>
    joined(...versions.map(line).sort((a, b) => Buffer.compare(a, b)));
/* The list that closes a key over these versions, signed. */
function list(of: Key, versions: Version[], by: Person = maya, keyVersion = 1) {
    const listed = lines(...versions);
    const statement = json([
        'hushos/drive/sig/history',
        1,
        'written',
        ['account', by.userId, keyVersion],
        at.workspaceId,
        at.nodeId,
        ['key', of.id],
        versions.length,
        b64(sha256(listed)),
    ]);
    return {
        listed: b64(listed),
        signature: b64(sodium.crypto_sign_detached(statement, by.privateKey)),
        by,
        keyVersion,
        /* What an entry names it by. */
        digest: b64(sha256(statement)),
        count: versions.length,
        listedDigest: b64(sha256(listed)),
    };
}
type List = ReturnType<typeof list>;
const closed = (of: List) => ({
    listed: of.listed,
    signerId: of.by.userId,
    signerKeyVersion: of.keyVersion,
    signature: of.signature,
});

/* ---- The entries of a file's next key ---- */

const rings: unknown[] = [];
const REFUSED = { refused: true } as const;
type RingEntry = {
    keyId: string;
    keyEnvelope: string | null;
    keyEpoch: number;
    ofEpoch: number | null;
    closed: ReturnType<typeof closed> | null;
};
type Open = { keyId: string; count: number; digest: string; listed: string | null };
type Repair = {
    keys: Record<string, ReturnType<typeof held>>;
    entries: Record<string, ReturnType<typeof holds>>;
    sign: Record<string, { count: number; digest: string }>;
    names: Record<string, { id: string; epoch: number } | null>;
};
const nothing: Repair = { keys: {}, entries: {}, sign: {}, names: {} };
type RingInput = {
    kind: 'folder' | 'file';
    history: { entries: RingEntry[]; open: Open[]; unnamed: Version[] } | null;
    keys: Key[];
    keyEpoch: number;
    fresh: Key;
    back: (Repair & { versions: Version[] }) | null;
    leave: Version[];
    signers: unknown[];
    goesBack: boolean;
};
type RingOut = {
    entries: { keyId: string; holds: ReturnType<typeof holds> | null }[];
    closes: List[];
    named: { versionId: string; key: { id: string; epoch: number } | null }[];
};
/* The keys of every ring case: two from before, the file's own and its next. */
const [older, old, own, fresh] = [key('older', 1), key('old', 2), key('own', 3), key('fresh', 4)];
function ring(
    name: string,
    said: Partial<Omit<RingInput, 'history'>> & {
        history?: Partial<NonNullable<RingInput['history']>> | null;
    },
    expected: (Partial<RingOut> & { of?: Key[] }) | typeof REFUSED,
) {
    const { history, keys = [own], fresh: next = fresh, ...rest } = said;
    rings.push({
        name,
        ...at,
        kind: 'file',
        history: history === null ? null : { entries: [], open: [], unnamed: [], ...history },
        keys: keys.map(held),
        keyEpoch: own.epoch,
        fresh: b64(next.key),
        targetEpoch: next.epoch,
        back: null,
        leave: [],
        signer: { userId: maya.userId, keyVersion: 1, signingSeed: b64(maya.seed) },
        signers: SIGNERS,
        goesBack: false,
        ...rest,
        expected:
            'refused' in expected
                ? expected
                : {
                      keyId: next.id,
                      entries: expected.entries ?? [],
                      closes: (expected.closes ?? []).map((each, index) => ({
                          keyId: expected.of![index]!.id,
                          signature: each.signature,
                      })),
                      named: expected.named ?? [],
                  },
    });
}
const past = (of: Key, keyEnvelope: string | null, said: Partial<RingEntry> = {}): RingEntry => ({
    keyId: of.id,
    keyEnvelope,
    keyEpoch: own.epoch,
    ofEpoch: of.epoch,
    closed: null,
    ...said,
});
/* The key that ends, as the work says it: how many versions are under it, and the digest of their lines. */
const ends = (of: Key, versions: Version[], listed = false): Open => {
    const { count, listedDigest, listed: all } = list(of, versions);
    return { keyId: of.id, count, digest: listedDigest, listed: listed ? all : null };
};
const [v1, v2, v3] = [version('one', own), version('two', own), version('three', old)];
const [o1, o2] = [version('older one', older), version('older two', older)];
const olderList = list(older, [o1]);
const oldList = list(old, [v3], carol);
const UPGRADE = b64(seed('an upgrade list’s statement'));
const RESERVED = b64(seed('what a later release says there'));

ring('a file with its present version alone', { history: null }, {});
ring(
    'the first key to end: its versions are signed for, and it gets an entry',
    {
        history: { open: [ends(own, [v1, v2])] },
    },
    {
        entries: [{ keyId: own.id, holds: holds(own, { list: list(own, [v1, v2]).digest }) }],
        closes: [list(own, [v1, v2])],
        of: [own],
    },
);
ring(
    'past keys go along with all they hold',
    {
        history: {
            entries: [
                past(
                    older,
                    entry(older, own, {
                        list: olderList.digest,
                        upgrade: UPGRADE,
                        reserved: RESERVED,
                    }),
                ),
                past(old, entry(old, own, { list: oldList.digest })),
            ],
            open: [ends(own, [v1])],
        },
    },
    {
        entries: [
            {
                keyId: older.id,
                holds: holds(older, {
                    list: olderList.digest,
                    upgrade: UPGRADE,
                    reserved: RESERVED,
                }),
            },
            { keyId: old.id, holds: holds(old, { list: oldList.digest }) },
            { keyId: own.id, holds: holds(own, { list: list(own, [v1]).digest }) },
        ],
        closes: [list(own, [v1])],
        of: [own],
    },
);
ring(
    'one whose list is still to come goes along without',
    {
        history: { entries: [past(older, entry(older, own))] },
    },
    { entries: [{ keyId: older.id, holds: holds(older) }] },
);
ring(
    'a list served beside an entry says nothing',
    {
        history: {
            entries: [
                past(older, entry(older, own, { list: olderList.digest }), {
                    closed: closed(list(older, [o1, o2])),
                }),
            ],
        },
    },
    { entries: [{ keyId: older.id, holds: holds(older, { list: olderList.digest }) }] },
);
ring(
    'an entry that nothing opens goes along as missing, and the rest is carried',
    {
        history: {
            entries: [
                past(older, shutEntry('older')),
                past(old, entry(old, own, { list: oldList.digest })),
            ],
        },
    },
    {
        entries: [
            { keyId: older.id, holds: null },
            { keyId: old.id, holds: holds(old, { list: oldList.digest }) },
        ],
    },
);
ring(
    'an entry of another length, or in no letters of ours',
    {
        history: { entries: [past(older, b64(noise('short', 136)))] },
    },
    { entries: [{ keyId: older.id, holds: null }] },
);
ring(
    'an entry that says another key than it is served for',
    {
        history: {
            entries: [
                past(
                    older,
                    seal(joined(old.key, new Uint8Array(96)), own.key, [
                        'hushos/drive/history-key',
                        1,
                        at.workspaceId,
                        at.nodeId,
                        older.id,
                        own.epoch,
                    ]),
                ),
            ],
        },
    },
    { entries: [{ keyId: older.id, holds: null }] },
);
ring(
    'an entry that stayed under a key from before opens with that one',
    {
        history: {
            entries: [
                past(older, entry(older, old, { list: olderList.digest }), { keyEpoch: old.epoch }),
            ],
        },
        keys: [own, old],
    },
    { entries: [{ keyId: older.id, holds: holds(older, { list: olderList.digest }) }] },
);
ring(
    'and not where that key is said to be of another epoch',
    {
        history: {
            entries: [
                past(older, entry(older, old, { list: olderList.digest }), { keyEpoch: old.epoch }),
            ],
        },
        keys: [own, { ...old, epoch: 1 }],
    },
    { entries: [{ keyId: older.id, holds: null }] },
);
ring(
    'a key the file had at two epochs opens an entry at either',
    {
        history: {
            entries: [
                past(older, entry(older, old, { list: olderList.digest }), { keyEpoch: old.epoch }),
            ],
        },
        keys: [own, { ...old, epoch: 1 }, old],
    },
    { entries: [{ keyId: older.id, holds: holds(older, { list: olderList.digest }) }] },
);

ring(
    'a key the file had before and has again is named at the epoch it has now',
    {
        history: { unnamed: [v1] },
        keys: [own, { ...own, epoch: 1 }],
    },
    {
        entries: [{ keyId: own.id, holds: holds(own, { list: list(own, [v1]).digest }) }],
        closes: [list(own, [v1])],
        of: [own],
        named: [{ versionId: v1.id, key: { id: own.id, epoch: 3 } }],
    },
);

const bare = version('nobody signed', own, { signer: null, signature: null });
const relocked = version('sealed again', own, {
    signer: dave.userId,
    signature: null,
    rekey: { signature: b64(noise('by the key change', 64)) },
});
const legacy = version('of the first suite', own, { contentSuite: 1 });
const lost = version('lost', key('nobody has', 1));
ring(
    'versions nobody named get their key’s name, and are signed for with the rest',
    {
        history: { open: [ends(own, [v1], true)], unnamed: [v2, relocked, legacy] },
    },
    {
        entries: [
            {
                keyId: own.id,
                holds: holds(own, { list: list(own, [v1, v2, relocked, legacy]).digest }),
            },
        ],
        closes: [list(own, [v1, v2, relocked, legacy])],
        of: [own],
        named: [v2, relocked, legacy].map(({ id }) => ({
            versionId: id,
            key: { id: own.id, epoch: 3 },
        })),
    },
);
ring(
    'one that nobody signed has a name and is on no list',
    {
        history: { unnamed: [bare, v1] },
    },
    {
        entries: [{ keyId: own.id, holds: holds(own, { list: list(own, [v1]).digest }) }],
        closes: [list(own, [v1])],
        of: [own],
        named: [bare, v1].map(({ id }) => ({ versionId: id, key: { id: own.id, epoch: 3 } })),
    },
);
ring(
    'one that no key here opens is said to have none',
    {
        history: { unnamed: [lost] },
    },
    { named: [{ versionId: lost.id, key: null }] },
);
ring(
    'but not one said to be in suite 4 with another suite’s record',
    { history: { unnamed: [{ ...v2, contentSuite: 4 }] } },
    REFUSED,
);
ring(
    'nor one in a suite nobody knows yet, however long its record',
    { history: { unnamed: [{ ...legacy, contentSuite: 5 }] } },
    REFUSED,
);
ring(
    'one under a key kept of a move makes that a past key as well',
    {
        history: { open: [ends(own, [v1])], unnamed: [v3] },
        keys: [own, { ...old, epoch: own.epoch }],
    },
    {
        entries: [
            { keyId: own.id, holds: holds(own, { list: list(own, [v1]).digest }) },
            { keyId: old.id, holds: holds(old, { list: list(old, [v3]).digest }) },
        ],
        closes: [list(own, [v1]), list(old, [v3])],
        of: [own, old],
        named: [{ versionId: v3.id, key: { id: old.id, epoch: 3 } }],
    },
);
ring(
    'one under a key closed before is named and never put on its list',
    {
        history: {
            entries: [past(older, entry(older, own, { list: olderList.digest }))],
            unnamed: [o2],
        },
    },
    {
        entries: [{ keyId: older.id, holds: holds(older, { list: olderList.digest }) }],
        named: [{ versionId: o2.id, key: { id: older.id, epoch: 1 } }],
    },
);
ring(
    'and at the file’s own epoch where no version says the key’s',
    {
        history: {
            entries: [
                past(older, entry(older, own, { list: olderList.digest }), { ofEpoch: null }),
            ],
            unnamed: [o2],
        },
    },
    {
        entries: [{ keyId: older.id, holds: holds(older, { list: olderList.digest }) }],
        named: [{ versionId: o2.id, key: { id: older.id, epoch: 3 } }],
    },
);
ring(
    'a key that ends and isn’t here is signed for, and its entry is left out',
    {
        history: { open: [ends(old, [v3])] },
    },
    {
        entries: [{ keyId: old.id, holds: null }],
        closes: [list(old, [v3])],
        of: [old],
    },
);

const lateList = list(older, [o1, o2]);
const whole = past(older, null, { closed: closed(olderList) });
ring(
    'a key closed by a device without it is put in once it is here, with the list of then',
    {
        history: { entries: [whole] },
        keys: [own, older],
    },
    { entries: [{ keyId: older.id, holds: holds(older, { list: olderList.digest }) }] },
);
ring(
    'by any key its signer has had',
    {
        history: { entries: [whole] },
        keys: [own, older],
        signers: [signer(maya, { keys: [eve.publicKey, maya.publicKey], linksLoaded: false })],
    },
    { entries: [{ keyId: older.id, holds: holds(older, { list: olderList.digest }) }] },
);
ring(
    'without a list where nobody who may has signed that one',
    {
        history: { entries: [past(older, null, { closed: closed(list(older, [o1], eve)) })] },
        keys: [own, older],
    },
    { entries: [{ keyId: older.id, holds: holds(older) }] },
);
ring(
    'nor where the list was altered since',
    {
        history: {
            entries: [
                past(older, null, { closed: { ...closed(olderList), listed: lateList.listed } }),
            ],
        },
        keys: [own, older],
    },
    { entries: [{ keyId: older.id, holds: holds(older) }] },
);
ring(
    'and left as it is while whose signature it is can’t be told',
    {
        history: { entries: [whole] },
        keys: [own, older],
        signers: [unchecked(maya)],
    },
    { entries: [{ keyId: older.id, holds: null }] },
);
ring(
    'or one of their keys may be missing here',
    {
        history: { entries: [whole] },
        keys: [own, older],
        signers: [signer(maya, { keys: [eve.publicKey], linksLoaded: false })],
    },
    { entries: [{ keyId: older.id, holds: null }] },
);
ring(
    'or the key is still missing',
    { history: { entries: [whole] } },
    {
        entries: [{ keyId: older.id, holds: null }],
    },
);

ring(
    'a past key served twice',
    {
        history: {
            entries: [
                past(older, entry(older, own)),
                past(older, null, { closed: closed(olderList) }),
            ],
        },
    },
    REFUSED,
);
ring(
    'one served as closed and as still to be',
    {
        history: { entries: [past(older, entry(older, own))], open: [ends(older, [o1])] },
    },
    REFUSED,
);
ring(
    'one served as still to be closed twice',
    {
        history: { open: [ends(own, [v1]), ends(own, [v1, v2])] },
    },
    REFUSED,
);
ring(
    'the key that ends served as one that is closed',
    {
        history: { entries: [past(own, null, { closed: closed(list(own, [v1])) })] },
    },
    REFUSED,
);
ring(
    'but one that takes the place of a later key may have been',
    {
        history: { entries: [past(own, null, { closed: closed(list(own, [v1])) })] },
        goesBack: true,
    },
    { entries: [{ keyId: own.id, holds: holds(own, { list: list(own, [v1]).digest }) }] },
);
ring(
    'a list that isn’t given, though a version is found for it',
    {
        history: { open: [ends(own, [v1])], unnamed: [v2] },
    },
    REFUSED,
);
ring(
    'a list of a length no list has',
    {
        history: {
            open: [{ ...ends(own, [v1], true), listed: b64(noise('a list', 63)) }],
            unnamed: [v2],
        },
    },
    REFUSED,
);
ring(
    'a digest of a length no digest has',
    {
        history: { open: [{ ...ends(own, [v1]), digest: b64(noise('a digest', 31)) }] },
    },
    REFUSED,
);
ring(
    'a name of a length no name has',
    {
        history: {
            entries: [{ ...past(older, entry(older, own)), keyId: b64(noise('a name', 15)) }],
        },
    },
    REFUSED,
);
ring('a folder, which has no past keys', { kind: 'folder', history: null }, REFUSED);
ring(
    'a folder said to have a key that ends',
    { kind: 'folder', history: { open: [ends(own, [v1])] } },
    REFUSED,
);

/* What a manager's device puts right in the same change. */
ring(
    'an entry that goes back holds what it held, whatever the one there does',
    {
        history: { entries: [past(older, entry(older, own, { list: b64(seed('another')) }))] },
        back: {
            ...nothing,
            versions: [],
            keys: { [old.id]: held(old) },
            entries: { [older.id]: holds(older, { list: olderList.digest, reserved: RESERVED }) },
        },
    },
    {
        entries: [
            {
                keyId: older.id,
                holds: holds(older, { list: olderList.digest, reserved: RESERVED }),
            },
        ],
    },
);
ring(
    'the same for one that came without its entry: not the list served with it',
    {
        history: { entries: [past(older, null, { closed: closed(lateList) })] },
        back: {
            ...nothing,
            versions: [],
            keys: { [old.id]: held(old) },
            entries: { [older.id]: holds(older, { list: olderList.digest, reserved: RESERVED }) },
        },
    },
    {
        entries: [
            {
                keyId: older.id,
                holds: holds(older, { list: olderList.digest, reserved: RESERVED }),
            },
        ],
    },
);
ring(
    'a list that is made again is signed for this device, and its entry names it',
    {
        history: { entries: [past(older, entry(older, own, { list: b64(seed('another')) }))] },
        back: {
            ...nothing,
            versions: [],
            entries: { [older.id]: holds(older) },
            sign: { [older.id]: { count: 2, digest: lateList.listedDigest } },
        },
    },
    {
        entries: [{ keyId: older.id, holds: holds(older, { list: lateList.digest }) }],
        closes: [lateList],
        of: [older],
    },
);
ring(
    'a version named for another key than it is under is taken off that one’s list',
    {
        history: { open: [ends(own, [v1, v3], true)] },
        back: {
            ...nothing,
            versions: [v3],
            keys: { [old.id]: held(old) },
            names: { [v3.id]: { id: old.id, epoch: 2 } },
        },
    },
    {
        entries: [
            { keyId: own.id, holds: holds(own, { list: list(own, [v1]).digest }) },
            { keyId: old.id, holds: holds(old, { list: list(old, [v3]).digest }) },
        ],
        closes: [list(own, [v1]), list(old, [v3])],
        of: [own, old],
        named: [{ versionId: v3.id, key: { id: old.id, epoch: 2 } }],
    },
);
ring(
    'one the comparison found no key for may be under one that this device has',
    {
        history: { entries: [], unnamed: [o1] },
        keys: [own, older],
        back: { ...nothing, versions: [o1], names: { [o1.id]: null } },
    },
    {
        entries: [{ keyId: older.id, holds: holds(older, { list: olderList.digest }) }],
        closes: [olderList],
        of: [older],
        named: [{ versionId: o1.id, key: { id: older.id, epoch: 1 } }],
    },
);
ring(
    'a version this change seals under the new key is on the list of none that ends',
    {
        history: { open: [ends(own, [v1, v2], true)], unnamed: [v3] },
        leave: [v2, v3],
    },
    {
        entries: [{ keyId: own.id, holds: holds(own, { list: list(own, [v1]).digest }) }],
        closes: [list(own, [v1])],
        of: [own],
    },
);

/* ---- What a manager's device makes of them after somebody else's change ---- */

/*
 * A file with two past keys that a manager's device has confirmed, whose own key, `mid`, a member's batch then ended:
 * at epoch 2, `now` at 3.
 */
const [first, second, mid, now] = [key('first', 1), key('second', 1), key('mid', 2), key('now', 3)];
const [f1, s1, m1] = [
    version('first’s', first),
    version('second’s', second),
    version('mid’s', mid),
];
const [firstList, secondList] = [list(first, [f1], carol), list(second, [s1])];
type PastEntry = {
    keyId: string;
    keyEnvelope: string | null;
    keyEpoch: number;
    ofEpoch: number | null;
    waits: boolean;
    listed: string;
    signerId: string;
    signerKeyVersion: number;
    signature: string;
    rest: string | null;
};
const row = (of: Key, by: List, said: Partial<PastEntry> = {}, under = now): PastEntry => ({
    keyId: of.id,
    keyEnvelope: entry(of, under, { list: by.digest }),
    keyEpoch: under.epoch,
    ofEpoch: of.epoch,
    waits: false,
    ...closed(by),
    rest: null,
    ...said,
});
const keptEntry = (of: Key, inside: Inside, said: { since?: true; envelope?: string } = {}) => ({
    keyId: of.id,
    keyEnvelope: said.envelope ?? entry(of, mid, inside),
    keyEpoch: mid.epoch,
    ...(said.since ? { since: true } : {}),
});
const rows = (one: Partial<PastEntry> = {}, two: Partial<PastEntry> = {}) => [
    row(first, firstList, one),
    row(second, secondList, two),
];
const firstKept = keptEntry(first, { list: firstList.digest });
const secondKept = keptEntry(second, { list: secondList.digest });
/* The key the batch ended, with a version under it: closed since, so nobody has confirmed its list. */
const ended = (by: List, said: Partial<PastEntry> = {}) =>
    row(mid, by, { waits: true, rest: b64(lines(m1)), ...said });

const judged: unknown[] = [];
type Named = Version & { keyId: string | null };
type JudgedInput = {
    past: {
        entries: PastEntry[];
        kept: ReturnType<typeof keptEntry>[];
        versions: Named[];
    };
    present: Key[];
    had: Key[];
    missing: boolean;
    signers: unknown[];
    here: Person[];
};
const FINE = { repair: null, wait: null };
const waits = (what: 'key' | 'list' | 'unnamed') => ({ repair: null, wait: what });
/* A repair takes the file's kept keys along. */
const puts = (parts: Partial<Repair>, wait: 'unnamed' | null = null, had: Key[] = [mid]) => ({
    repair: {
        ...nothing,
        keys: Object.fromEntries(had.map((each) => [each.id, held(each)])),
        ...parts,
    },
    wait,
});
function judge(
    name: string,
    said: Partial<Omit<JudgedInput, 'past'>> & { past?: Partial<JudgedInput['past']> },
    expected: ReturnType<typeof puts> | ReturnType<typeof waits> | typeof FINE,
) {
    const { past: given, present = [now], had = [mid], here = [maya, carol], ...rest } = said;
    judged.push({
        name,
        ...at,
        past: { entries: rows(), kept: [firstKept, secondKept], versions: [], ...given },
        present: present.map(({ key: bytes }) => b64(bytes)),
        had: had.map(held),
        missing: false,
        signers: SIGNERS,
        ...rest,
        here: here.map(({ userId }) => userId),
        expected,
    });
}
const under = (of: Version, keyId: Key | null): Named => ({ ...of, keyId: keyId?.id ?? null });

judge('sealed again as they were', {}, FINE);
judge(
    'an entry that opens with nothing',
    { past: { entries: rows({ keyEnvelope: shutEntry('first') }) } },
    puts({
        entries: { [first.id]: holds(first, { list: firstList.digest }) },
    }),
);
judge(
    'one that names no list',
    { past: { entries: rows({ keyEnvelope: entry(first, now) }) } },
    puts({
        entries: { [first.id]: holds(first, { list: firstList.digest }) },
    }),
);
judge(
    'one that names another',
    {
        past: { entries: rows({ keyEnvelope: entry(first, now, { list: b64(seed('another')) }) }) },
    },
    puts({ entries: { [first.id]: holds(first, { list: firstList.digest }) } }),
);
judge(
    'one that lost what else it held',
    {
        past: {
            kept: [
                keptEntry(first, { list: firstList.digest, upgrade: UPGRADE, reserved: RESERVED }),
                secondKept,
            ],
        },
    },
    puts({
        entries: {
            [first.id]: holds(first, {
                list: firstList.digest,
                upgrade: UPGRADE,
                reserved: RESERVED,
            }),
        },
    }),
);
for (const [what, inside] of [
    ['it held from before an upgrade', { list: firstList.digest, upgrade: UPGRADE }],
    ['a later release put there', { list: firstList.digest, reserved: RESERVED }],
] as const)
    judge(
        `one that lost only what ${what}`,
        { past: { kept: [keptEntry(first, inside), secondKept] } },
        puts({ entries: { [first.id]: holds(first, inside) } }),
    );
judge(
    'one that nobody replaced stays, whoever signed its list',
    {
        past: { kept: [] },
        signers: [],
        here: [],
    },
    FINE,
);
judge(
    'one that stayed under the key from before',
    {
        past: {
            entries: [row(first, firstList, {}, mid), row(second, secondList)],
            kept: [secondKept],
        },
    },
    puts({ entries: { [first.id]: holds(first, { list: firstList.digest }) } }),
);
judge(
    'one without an envelope, the kept one there, though nobody here signed its list',
    {
        past: { entries: rows({ keyEnvelope: null }) },
        signers: [],
        here: [],
    },
    puts({ entries: { [first.id]: holds(first, { list: firstList.digest }) } }),
);
judge(
    'one lost, with none kept: made again of the key, with the list of then',
    {
        past: { entries: rows({ keyEnvelope: shutEntry('first') }), kept: [] },
        had: [mid, first],
    },
    puts({ entries: { [first.id]: holds(first, { list: firstList.digest }) } }, null, [mid, first]),
);
judge(
    'the same, while a key that this one doesn’t need is missing',
    {
        past: { entries: rows({ keyEnvelope: shutEntry('first') }), kept: [] },
        had: [mid, first],
        missing: true,
    },
    puts({ entries: { [first.id]: holds(first, { list: firstList.digest }) } }, null, [mid, first]),
);
judge(
    'the same, its list by somebody who has left: without one',
    {
        past: { entries: rows({ keyEnvelope: shutEntry('first') }), kept: [] },
        had: [mid, first],
        here: [maya],
    },
    puts({ entries: { [first.id]: holds(first) } }, null, [mid, first]),
);
judge(
    'the same, its list by nobody who may: never signed again',
    {
        past: {
            entries: [
                row(first, list(first, [f1], eve), { keyEnvelope: shutEntry('first') }),
                row(second, secondList),
            ],
            kept: [],
        },
        had: [mid, first],
        here: [maya, carol, eve],
    },
    puts({ entries: { [first.id]: holds(first) } }, null, [mid, first]),
);
judge(
    'the same, while whose signature it is can’t be told',
    {
        past: { entries: rows({ keyEnvelope: shutEntry('first') }), kept: [] },
        had: [mid, first],
        signers: [signer(maya), unchecked(carol)],
    },
    waits('list'),
);
judge(
    'one of which nothing is here, and no key is missing',
    {
        past: { entries: rows({ keyEnvelope: shutEntry('first') }), kept: [] },
    },
    FINE,
);
judge(
    'the same, with a key missing',
    {
        past: { entries: rows({ keyEnvelope: shutEntry('first') }), kept: [] },
        missing: true,
    },
    waits('key'),
);
judge(
    'what is kept opens with nothing, and no key is missing',
    {
        past: { kept: [keptEntry(first, {}, { envelope: shutEntry('kept') }), secondKept] },
    },
    FINE,
);
judge(
    'the same, with a key missing: nothing is written, though another could go back',
    {
        past: {
            entries: rows({}, { keyEnvelope: shutEntry('second') }),
            kept: [keptEntry(first, {}, { envelope: shutEntry('kept') }), secondKept],
        },
        missing: true,
    },
    waits('key'),
);
judge(
    'a key missing on another way holds up nothing',
    {
        past: { entries: rows({ keyEnvelope: shutEntry('first') }) },
        missing: true,
    },
    puts({ entries: { [first.id]: holds(first, { list: firstList.digest }) } }),
);

const midList = list(mid, [m1], carol);
const midAgain = { count: 1, digest: midList.listedDigest };
judge(
    'a key a member closed as it is meant to be',
    { past: { entries: [...rows(), ended(midList)] } },
    FINE,
);
judge(
    'its list by nobody who may: made again',
    {
        past: { entries: [...rows(), ended(list(mid, [m1], eve))] },
    },
    puts({ entries: { [mid.id]: holds(mid) }, sign: { [mid.id]: midAgain } }),
);
judge(
    'the same, its entry naming none',
    {
        past: {
            entries: [...rows(), ended(list(mid, [m1], eve), { keyEnvelope: entry(mid, now) })],
        },
    },
    puts({ entries: { [mid.id]: holds(mid) }, sign: { [mid.id]: midAgain } }),
);
judge(
    'its list without a version that is under it',
    {
        past: { entries: [...rows(), ended(list(mid, [], carol))] },
    },
    puts({ entries: { [mid.id]: holds(mid) }, sign: { [mid.id]: midAgain } }),
);
judge(
    'its list with one more, deleted since',
    {
        past: { entries: [...rows(), ended(list(mid, [m1, version('deleted', mid)], carol))] },
    },
    FINE,
);
judge(
    'its list while whose signature it is can’t be told',
    {
        past: { entries: [...rows(), ended(midList)] },
        signers: [signer(maya), unchecked(carol)],
    },
    waits('list'),
);
judge(
    'its entry lost: made of the file’s own kept key, with the list there is',
    {
        past: { entries: [...rows(), ended(midList, { keyEnvelope: shutEntry('mid') })] },
    },
    puts({ entries: { [mid.id]: holds(mid, { list: midList.digest }) } }),
);
for (const [what, inside] of [
    ['no list', {}],
    ['another list', { list: b64(seed('another')) }],
    ['something from before an upgrade', { list: midList.digest, upgrade: UPGRADE }],
] as const)
    judge(
        `its entry names ${what}`,
        {
            past: {
                entries: [...rows(), ended(midList, { keyEnvelope: entry(mid, now, inside) })],
            },
        },
        puts({ entries: { [mid.id]: holds(mid, { list: midList.digest }) } }),
    );
judge(
    'its list by a member who has left since, named by its entry',
    {
        past: { entries: [...rows(), ended(midList)] },
        here: [maya],
    },
    FINE,
);
judge(
    'the same, its entry lost: signed again',
    {
        past: { entries: [...rows(), ended(midList, { keyEnvelope: shutEntry('mid') })] },
        here: [maya],
    },
    puts({ entries: { [mid.id]: holds(mid) }, sign: { [mid.id]: midAgain } }),
);
const empty = list(mid, [], eve);
judge(
    'its list by nobody who may, with nothing under it any more',
    {
        past: { entries: [...rows(), ended(empty, { rest: '' })] },
    },
    FINE,
);
judge(
    'the same, its entry lost: an entry, and no list',
    {
        past: { entries: [...rows(), ended(empty, { rest: '', keyEnvelope: shutEntry('mid') })] },
    },
    puts({ entries: { [mid.id]: holds(mid) } }),
);

const late = version('late', first);
const reopened = (rest: string) =>
    row(first, list(first, [f1, late], eve), { waits: true, rest }, now);
judge(
    'a key closed before, said to wait: it keeps the list it had',
    {
        past: { entries: [reopened(''), row(second, secondList)] },
    },
    puts({ entries: { [first.id]: holds(first, { list: firstList.digest }) } }),
);
judge(
    'one whose kept entry was itself made since: its list is signed again',
    {
        past: {
            entries: [reopened(b64(lines(f1))), row(second, secondList)],
            kept: [
                keptEntry(first, { list: list(first, [f1, late], eve).digest }, { since: true }),
                secondKept,
            ],
        },
    },
    puts({
        entries: { [first.id]: holds(first) },
        sign: { [first.id]: { count: 1, digest: firstList.listedDigest } },
    }),
);

judge(
    'a version named for another key than it is under',
    {
        past: {
            entries: [...rows(), ended(list(mid, [], carol), { rest: '' })],
            versions: [under(m1, first)],
        },
    },
    puts({
        entries: { [mid.id]: holds(mid) },
        sign: { [mid.id]: midAgain },
        names: { [m1.id]: { id: mid.id, epoch: 2 } },
    }),
);
judge(
    'one named rightly, and on its key’s list',
    {
        past: { entries: [...rows(), ended(midList, { rest: '' })], versions: [under(m1, mid)] },
    },
    FINE,
);
judge(
    'one said to be under none, whose key was kept',
    {
        past: { versions: [under(m1, null)] },
    },
    puts({ names: { [m1.id]: { id: mid.id, epoch: 2 } } }),
);
judge(
    'the same, though its entry says no epoch',
    {
        past: { entries: rows({ ofEpoch: null }), versions: [under(f1, null)] },
        had: [mid, first],
    },
    puts({ names: { [f1.id]: { id: first.id, epoch: 1 } } }, null, [mid, first]),
);
judge(
    'one said to be under none, whose key an entry has',
    { past: { versions: [under(s1, null)] } },
    puts({ names: { [s1.id]: { id: second.id, epoch: 1 } } }),
);
judge(
    'the same, of no epoch that is known',
    {
        past: { entries: rows({}, { ofEpoch: null }), versions: [under(s1, null)] },
    },
    puts({ names: { [s1.id]: { id: second.id, epoch: 3 } } }),
);
judge(
    'one that nothing opens loses a wrong name, and holds up nothing else',
    {
        past: {
            entries: rows({ keyEnvelope: shutEntry('first') }),
            versions: [under(lost, second)],
        },
    },
    puts(
        {
            entries: { [first.id]: holds(first, { list: firstList.digest }) },
            names: { [lost.id]: null },
        },
        'unnamed',
    ),
);
judge(
    'one that nothing opens and that has no name',
    { past: { versions: [under(lost, null)] } },
    waits('unnamed'),
);
judge(
    'the same, with a key missing',
    {
        past: { versions: [under(lost, null)] },
        missing: true,
    },
    waits('key'),
);
judge(
    'one that nothing opens, beside a list that waits: the list is what is said',
    {
        past: { entries: [...rows(), ended(midList)], versions: [under(lost, null)] },
        signers: [signer(maya), unchecked(carol)],
    },
    waits('list'),
);
const saved = version('saved over since', now);
judge(
    'one saved over since, under the file’s key of now, without a name',
    {
        past: { versions: [under(saved, null)] },
        missing: true,
    },
    FINE,
);
judge('one saved over since, named rightly', { past: { versions: [under(saved, now)] } }, FINE);
judge(
    'one saved over since, named for a past key: that name goes',
    {
        past: { versions: [under(saved, second)] },
    },
    puts({ names: { [saved.id]: null } }),
);
judge(
    'one under a key that a move left waiting beside the present one',
    {
        past: { versions: [under(m1, null)] },
        present: [now, mid],
    },
    FINE,
);

/* ---- What a reader finds a version under ---- */

const versions: unknown[] = [];
const pastKey = (by: List, inside: Inside | null = { list: by.digest }) => ({
    keyId: first.id,
    keyEnvelope: inside && entry(first, now, inside),
    keyEpoch: now.epoch,
    ofEpoch: first.epoch,
    ...closed(by),
});
function read(
    name: string,
    said: {
        version?: Version;
        pastKey?: ReturnType<typeof pastKey>;
        presentKey?: Key | null;
        signers?: unknown[];
    },
    expected: 'present' | 'listed' | 'unlisted' | 'unchecked' | 'closed',
) {
    const { version: of = f1, pastKey: by = pastKey(firstList), presentKey = now } = said;
    versions.push({
        name,
        ...at,
        presentKey: presentKey && b64(presentKey.key),
        version: { ...of, pastKey: by },
        signers: said.signers ?? SIGNERS,
        /* `closed`: neither key opens it here. */
        expected:
            expected === 'present'
                ? null
                : expected === 'closed'
                  ? { key: null, epoch: null, listed: 'unchecked' }
                  : { key: b64(first.key), epoch: 1, listed: expected },
    });
}
read('on the list its entry names', {}, 'listed');
read(
    'by any key its signer has had',
    {
        signers: [signer(carol, { keys: [eve.publicKey, carol.publicKey], linksLoaded: false })],
    },
    'listed',
);
read(
    'under the present key, whatever past one it is served with',
    {
        version: version('first’s', now),
        signers: [],
    },
    'present',
);
read('under the past key and not on its list', { version: late }, 'unlisted');
const longer = list(first, [f1, late], carol);
read(
    'on another list for the same key than its entry names',
    {
        version: late,
        pastKey: { ...pastKey(longer), keyEnvelope: entry(first, now, { list: firstList.digest }) },
    },
    'unlisted',
);
read('said to be another writer’s', { version: { ...f1, signer: maya.userId } }, 'unlisted');
read(
    'with another signature',
    { version: { ...f1, signature: b64(noise('another', 64)) } },
    'unlisted',
);
read('with another record under the same key', { version: version('first’s', first) }, 'unlisted');
read('that nobody signed', { version: { ...f1, signer: null, signature: null } }, 'unlisted');
read('whose list is by nobody who may', { pastKey: pastKey(list(first, [f1], eve)) }, 'unlisted');
read(
    'whose list was altered since',
    {
        pastKey: { ...pastKey(firstList), signature: b64(noise('another', 64)) },
    },
    'unlisted',
);
read('whose entry names no list', { pastKey: pastKey(firstList, {}) }, 'unlisted');
read('whose list’s signer can’t be told now', { signers: [unchecked(carol)] }, 'unchecked');
const signed = pastKey(firstList);
read(
    'whose list’s signer may have had another key',
    {
        pastKey: signed,
        signers: [signer(carol, { keys: [eve.publicKey], linksLoaded: false })],
    },
    'unchecked',
);
// Whatever is known of the signer: nobody signed this one, and no key of theirs changes that. The first is an input
// that the comparison of the twins found.
const unsigned = { ...signed, signature: '' };
read(
    'whose list has no signature, while its signer may have had another key',
    {
        pastKey: unsigned,
        signers: [signer(carol, { keys: [eve.publicKey], linksLoaded: false })],
    },
    'unlisted',
);
read(
    'whose list has no signature, while its signer can’t be told',
    { pastKey: unsigned, signers: [unchecked(carol)] },
    'unlisted',
);
read('without the file’s key here', { presentKey: null }, 'closed');
read('without the past key', { pastKey: pastKey(firstList, null) }, 'closed');
read(
    'with an entry that doesn’t open',
    {
        pastKey: { ...pastKey(firstList), keyEnvelope: shutEntry('first') },
    },
    'closed',
);
read('under a third key', { version: version('third’s', key('third', 1)) }, 'closed');

await writeFile(
    fixture,
    `${JSON.stringify(
        {
            about: 'A file’s past keys: `rings`, its entries in a key change; `judged`, what a manager’s device makes of them after somebody else’s; `versions`, what a reader finds an earlier version under. The format and the rules are in past-cases.md. Written by packages/crypto/scripts/past-cases.ts; every outcome is stated there by hand.',
            rings,
            judged,
            versions,
        },
        null,
        4,
    )}\n`,
);
