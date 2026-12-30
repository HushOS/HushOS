/*
 * The one table of sizes, in bytes: every key, ciphertext, signature and
 * envelope whose length belongs to a suite, by that suite. The code that
 * seals and signs, the server's checks, the API's schemas and the database's
 * length checks all read it, so a new suite is a new row here and in the Rust
 * core's twin (crates/hushos-core/src/primitives/sizes.rs).
 *
 * `crates/hushos-core/fixtures/sizes.json` holds the same table as plain
 * numbers. A test on each side compares its table with it, another compares
 * the checks of a migrated database (packages/db/src/sizes.test.ts), and a
 * number here changes only with all three.
 *
 * Not here: what no suite changes, such as a digest (32), an XChaCha20 nonce
 * (24) and tag (16), or a random token (32).
 *
 * Plain numbers and nothing imported, so the API's schemas and the web's main
 * thread read it without the cryptography.
 */

const NONCE = 24;
const TAG = 16;
const KEY = 32;
const X25519 = 32;
const DIGEST = 32;

/* FIPS 203, table 3. The private side is kept as its 64-byte seed (d || z), wrapped with its nonce apart. */
const ML_KEM_768 = {
    seed: 64,
    wrappedSeed: 64 + TAG,
    publicKey: 1184,
    secretKey: 2400,
    ciphertext: 1088,
} as const;
const ML_KEM_1024 = {
    seed: 64,
    wrappedSeed: 64 + TAG,
    publicKey: 1568,
    secretKey: 3168,
    ciphertext: 1568,
} as const;
/* FIPS 204, table 2. The private side is kept as its 32-byte seed ξ. */
const ML_DSA_65 = {
    seed: 32,
    wrappedSeed: 32 + TAG,
    publicKey: 1952,
    secretKey: 4032,
    signature: 3309,
} as const;
const ML_DSA_87 = {
    seed: 32,
    wrappedSeed: 32 + TAG,
    publicKey: 2592,
    secretKey: 4896,
    signature: 4627,
} as const;
const ED25519 = { publicKey: 32, signature: 64 } as const;

/* Ed25519 then ML-DSA over the same statement. */
const hybridSignature = (mlDsa: { signature: number }) => ED25519.signature + mlDsa.signature;

/* The most records one lattice signature is over, and a step of a record's path to it (signature-batch.ts). */
export const BATCH_MAX = 256;
export const BATCH_STEP = 32;

/* A payload under a key only the holder has: nonce, body, tag. */
const sealed = (payload: number) => NONCE + payload + TAG;

/* The hybrid seal (sealing.ts): an ephemeral X25519 key, the KEM's ciphertext, the sealed payload, the sealer's signature. */
export const hybridSealLength = (kem: { ciphertext: number }, payload: number, signature: number) =>
    X25519 + kem.ciphertext + sealed(payload) + signature;

/* A group key's private side: its Ed25519 seed, then its ML-DSA seed. */
const GROUP_SEED = 32 + ML_DSA_65.seed;

export const SIZES = {
    mlKem: { 768: ML_KEM_768, 1024: ML_KEM_1024 },
    mlDsa: { 65: ML_DSA_65, 87: ML_DSA_87 },
    ed25519: ED25519,
    /*
     * By identity version: a person's hybrid signature, and a succession's consent (the old identity's, then the new one's).
     * Version 3 (docs/identity-v3-design.md): what a replacement of its keys carries, signed by the old identity and by the
     * new one, and what an upgrade from version 2 carries, signed by Ed25519, the old ML-DSA key and the new one.
     */
    identity: {
        2: {
            hybridSignature: hybridSignature(ML_DSA_65),
            successionConsent: 2 * hybridSignature(ML_DSA_65),
        },
        3: {
            hybridSignature: hybridSignature(ML_DSA_87),
            replacement: 2 * hybridSignature(ML_DSA_87),
            upgrade: ED25519.signature + ML_DSA_65.signature + ML_DSA_87.signature,
        },
    },
    /* A group key's 64-byte seed, and the seals made for its members, by their version. */
    group: {
        1: {
            seed: GROUP_SEED,
            keySeal: hybridSealLength(ML_KEM_768, GROUP_SEED, hybridSignature(ML_DSA_65)),
            areaGrant: hybridSealLength(ML_KEM_768, KEY, hybridSignature(ML_DSA_65)),
        },
    },
    /* Share envelopes by suite. 4 is the only one written or opened. */
    share: {
        1: sealed(KEY),
        2: sealed(KEY) + ML_KEM_768.ciphertext,
        3: hybridSealLength(ML_KEM_768, KEY, ED25519.signature),
        4: hybridSealLength(ML_KEM_768, KEY, hybridSignature(ML_DSA_65)),
    },
    /* Report key envelopes by suite: the node key and the context's digest. 1 is a libsodium sealed box. */
    report: {
        1: X25519 + TAG + KEY + DIGEST,
        2: hybridSealLength(ML_KEM_768, KEY + DIGEST, 0),
    },
    /*
     * Share suite 5 (docs/identity-v3-design.md 3), by the sender's ML-DSA key and the recipient's ML-KEM key: every pair
     * with at least one of the two on identity version 3. Apart from `share` above until the database's columns take
     * these lengths, because its checks hold every row of that table; the same goes for report suite 3.
     */
    shareV5: {
        '87-1024': hybridSealLength(ML_KEM_1024, KEY, hybridSignature(ML_DSA_87)),
        '87-768': hybridSealLength(ML_KEM_768, KEY, hybridSignature(ML_DSA_87)),
        '65-1024': hybridSealLength(ML_KEM_1024, KEY, hybridSignature(ML_DSA_65)),
    },
    /*
     * Version 2 of the group seals, by the same pairs, apart from `group` above for the same reason. The seed of a group
     * key with ML-DSA-87 has the length it has with 65.
     */
    groupV2: {
        keySeal: {
            '87-1024': hybridSealLength(ML_KEM_1024, GROUP_SEED, hybridSignature(ML_DSA_87)),
            '87-768': hybridSealLength(ML_KEM_768, GROUP_SEED, hybridSignature(ML_DSA_87)),
            '65-1024': hybridSealLength(ML_KEM_1024, GROUP_SEED, hybridSignature(ML_DSA_65)),
        },
        areaGrant: {
            '87-1024': hybridSealLength(ML_KEM_1024, KEY, hybridSignature(ML_DSA_87)),
            '87-768': hybridSealLength(ML_KEM_768, KEY, hybridSignature(ML_DSA_87)),
            '65-1024': hybridSealLength(ML_KEM_1024, KEY, hybridSignature(ML_DSA_65)),
        },
    },
    reportV3: hybridSealLength(ML_KEM_1024, KEY + DIGEST, 0),
    /*
     * A link that lets people add files (drive/add-files.ts): its public keys, and what is sealed of it and for it. A sent
     * file's details have no one length.
     */
    addFiles: {
        publicKeys: X25519 + ML_KEM_1024.publicKey,
        box: sealed(KEY + X25519 + ML_KEM_1024.publicKey + KEY),
        title: sealed(2 + 400),
        makerRecord: sealed(5 * KEY),
        /* One from before there were pins: only of a link that has ended, while files wait for it. */
        makerRecordBefore: sealed(4 * KEY),
        dropKey: hybridSealLength(ML_KEM_1024, KEY + DIGEST, 0),
    },
    /*
     * A link that lets people edit (drive/link-writer.ts): the maker's word for its keys, what shows the server that a
     * visitor has them, and what is sealed of it and with what it wrote.
     */
    linkWriter: {
        word: hybridSignature(ML_DSA_87),
        ticket: hybridSignature(ML_DSA_87),
        record: sealed(3 * KEY),
        name: sealed(2 + 400),
    },
    /* A node's or a link's key under another key, and an origin's opening key. */
    keyEnvelope: sealed(KEY),
    /* A past key of a file under its present one, with the digests of two signed lists (drive/history.ts). */
    historyEntry: sealed(KEY + 3 * DIGEST),
    /* A version's envelope by content suite: the content key, and from suite 2 on the file's size (8) and its thumbnail's (4). */
    versionEnvelope: { 1: sealed(KEY), 2: sealed(KEY + 8 + 4), 3: sealed(KEY + 8 + 4) },
    /* Suite 4's adds the sealed thumbnail's hash and the chunk's size (4). */
    versionEnvelopeV4: sealed(KEY + 8 + 4 + DIGEST + 4),
    /* What a file's record says of its bytes (drive/photo.ts), by the value's version: one length whatever it says. */
    photo: { 1: sealed(131) },
    /* A link's private note (drive/link-note.ts): its length and at most 400 bytes, one length whatever it says. */
    linkNote: sealed(2 + 400),
    /* What a row keeps of a writer's signature, by the statement's version: 2 has its form and the key versions it names in front (drive/record-signature.ts). */
    writerSignature: { 1: ED25519.signature, 2: 12 + ED25519.signature },
    /* The same where a link signed: its id is in there too. */
    linkWriterSignature: 12 + 16 + ED25519.signature,
} as const;

/* How many characters `bytes` take in Base64url without padding. */
export function base64urlLength(bytes: number) {
    return Math.ceil((bytes * 4) / 3);
}
