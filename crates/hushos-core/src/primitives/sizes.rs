//! The one table of sizes, in bytes: every key, ciphertext, signature and
//! envelope whose length belongs to a suite, by that suite. The twin of
//! `packages/crypto/src/primitives/sizes.ts`, which the web, the server and the
//! database's checks read; `fixtures/sizes.json` holds the same table as plain
//! numbers, and a test on each side compares its table with it whole.
//!
//! Not here: what no suite changes, such as a digest (32), an XChaCha20 nonce
//! (24) and tag (16), or a random token (32).

use crate::primitives::bytes::{KEY_BYTES, NONCE_BYTES, TAG_BYTES};

const X25519_BYTES: usize = 32;
const DIGEST_BYTES: usize = 32;

pub(crate) struct MlKem {
    /// The private side as it is kept: the 64-byte seed `d || z`.
    pub seed: usize,
    pub public_key: usize,
    pub ciphertext: usize,
}

pub(crate) struct MlDsa {
    /// The private side as it is kept: the 32-byte seed ξ.
    pub seed: usize,
    pub public_key: usize,
    pub signature: usize,
}

pub(crate) struct Ed25519 {
    pub public_key: usize,
    pub signature: usize,
}

/// FIPS 203, table 3.
pub(crate) const ML_KEM_768: MlKem = MlKem { seed: 64, public_key: 1184, ciphertext: 1088 };
pub(crate) const ML_KEM_1024: MlKem = MlKem { seed: 64, public_key: 1568, ciphertext: 1568 };
/// FIPS 204, table 2.
pub(crate) const ML_DSA_65: MlDsa = MlDsa { seed: 32, public_key: 1952, signature: 3309 };
pub(crate) const ML_DSA_87: MlDsa = MlDsa { seed: 32, public_key: 2592, signature: 4627 };
pub(crate) const ED25519: Ed25519 = Ed25519 { public_key: 32, signature: 64 };

/// Ed25519 then ML-DSA over the same statement.
const fn hybrid_signature(ml_dsa: &MlDsa) -> usize {
    ED25519.signature + ml_dsa.signature
}

/// A payload under a key only the holder has: nonce, body, tag.
const fn sealed(payload: usize) -> usize {
    NONCE_BYTES + payload + TAG_BYTES
}

/// The hybrid seal (shares.rs): an ephemeral X25519 key, the KEM's ciphertext,
/// the sealed payload, the sealer's signature.
pub(crate) const fn hybrid_seal(kem: &MlKem, payload: usize, signature: usize) -> usize {
    X25519_BYTES + kem.ciphertext + sealed(payload) + signature
}

/// A person's hybrid signature under identity version 2.
pub(crate) const IDENTITY_2_SIGNATURE: usize = hybrid_signature(&ML_DSA_65);
/// A succession's consent: the old identity's signature, then the new one's.
pub(crate) const IDENTITY_2_SUCCESSION_CONSENT: usize = 2 * IDENTITY_2_SIGNATURE;

/// A person's hybrid signature under identity version 3 (docs/identity-v3-design.md).
pub(crate) const IDENTITY_3_SIGNATURE: usize = hybrid_signature(&ML_DSA_87);
/// A replacement of version 3 keys: the old identity's signature, then the new one's.
pub(crate) const IDENTITY_3_REPLACEMENT: usize = 2 * IDENTITY_3_SIGNATURE;
/// An upgrade from version 2: Ed25519, the old ML-DSA key's signature, then the new one's.
pub(crate) const IDENTITY_3_UPGRADE: usize = ED25519.signature + ML_DSA_65.signature + ML_DSA_87.signature;

/// A group key's private side: its Ed25519 seed, then its ML-DSA seed.
pub(crate) const GROUP_1_SEED: usize = 32 + ML_DSA_65.seed;
/// The hybrid seal of `payload` bytes under share suite 4, group key seals and area grants.
pub(crate) const fn hybrid_seal_65(payload: usize) -> usize {
    hybrid_seal(&ML_KEM_768, payload, IDENTITY_2_SIGNATURE)
}

/// Share suite 4, between two people on identity version 2.
pub(crate) const SHARE_4: usize = hybrid_seal_65(KEY_BYTES);

/// Share suite 5 (docs/identity-v3-design.md 3), by the sender's ML-DSA key and the recipient's ML-KEM key.
/// Apart from the suites of `share` in the table until the database's columns take these lengths.
pub(crate) const SHARE_5_87_1024: usize = hybrid_seal(&ML_KEM_1024, KEY_BYTES, IDENTITY_3_SIGNATURE);
pub(crate) const SHARE_5_87_768: usize = hybrid_seal(&ML_KEM_768, KEY_BYTES, IDENTITY_3_SIGNATURE);
pub(crate) const SHARE_5_65_1024: usize = hybrid_seal(&ML_KEM_1024, KEY_BYTES, IDENTITY_2_SIGNATURE);

/// Report key envelopes: the node key and the context's digest. 1 is a libsodium sealed box, opened by the web alone.
#[cfg(test)]
pub(crate) const REPORT_1: usize = X25519_BYTES + TAG_BYTES + KEY_BYTES + DIGEST_BYTES;
pub(crate) const REPORT_2: usize = hybrid_seal(&ML_KEM_768, KEY_BYTES + DIGEST_BYTES, 0);
pub(crate) const REPORT_3: usize = hybrid_seal(&ML_KEM_1024, KEY_BYTES + DIGEST_BYTES, 0);

/// A link that lets people add files (drive/add_files.rs): its public keys, and what is sealed of it and
/// for it. A sent file's details have no one length.
pub(crate) const ADD_FILES_PUBLIC_KEYS: usize = X25519_BYTES + ML_KEM_1024.public_key;
pub(crate) const ADD_FILES_BOX: usize = sealed(KEY_BYTES + ADD_FILES_PUBLIC_KEYS + KEY_BYTES);
/// A title before it is sealed: its length, and four bytes for each of its hundred characters.
pub(crate) const SHORT_TEXT_BODY: usize = 2 + 4 * 100;
pub(crate) const ADD_FILES_TITLE: usize = sealed(SHORT_TEXT_BODY);
pub(crate) const ADD_FILES_MAKER_RECORD: usize = sealed(5 * KEY_BYTES);
/// One from before there were pins: only of a link that has ended, while files wait for it.
pub(crate) const ADD_FILES_MAKER_RECORD_BEFORE: usize = sealed(4 * KEY_BYTES);
#[cfg(test)]
pub(crate) const ADD_FILES_DROP_KEY: usize = hybrid_seal(&ML_KEM_1024, KEY_BYTES + DIGEST_BYTES, 0);

/// A link that lets people edit (drive/link_writer.rs): the maker's word for its keys, what shows the server that a
/// visitor has them, and what is sealed of it and with what it wrote.
#[cfg(test)]
pub(crate) const LINK_WRITER_WORD: usize = IDENTITY_3_SIGNATURE;
pub(crate) const LINK_WRITER_TICKET: usize = hybrid_signature(&ML_DSA_87);
pub(crate) const LINK_WRITER_RECORD: usize = sealed(3 * KEY_BYTES);
pub(crate) const LINK_WRITER_NAME: usize = sealed(SHORT_TEXT_BODY);

/// A node's or a link's key under another key, and an origin's opening key.
pub(crate) const KEY_ENVELOPE: usize = sealed(KEY_BYTES);
/// A past key of a file under its present one, with the digests of two signed lists (drive/history.rs).
pub(crate) const HISTORY_ENTRY: usize = sealed(KEY_BYTES + 3 * DIGEST_BYTES);
/// What a version's envelope seals from content suite 2 on: the content key, the file's size and its thumbnail's.
pub(crate) const VERSION_RECORD: usize = KEY_BYTES + 8 + 4;
pub(crate) const VERSION_ENVELOPE: usize = sealed(VERSION_RECORD);
/// What suite 4's seals: that, the sealed thumbnail's hash and the chunk's size.
pub(crate) const VERSION_RECORD_4: usize = VERSION_RECORD + 32 + 4;
pub(crate) const VERSION_ENVELOPE_4: usize = sealed(VERSION_RECORD_4);

/// What a row keeps of a version 2 writer's signature (drive/record_signature.rs): its form and the key
/// versions it names, then the Ed25519 half.
pub(crate) const RECORD_SIGNATURE_2: usize = 12 + ED25519.signature;
/// The same where a link signed: its id is in there too.
pub(crate) const LINK_RECORD_SIGNATURE_2: usize = 12 + 16 + ED25519.signature;

/// What a file's record says of its bytes (drive/photo.rs), before it is sealed: one length whatever it says.
pub(crate) const PHOTO_BODY: usize = 131;
pub(crate) const PHOTO_1: usize = sealed(PHOTO_BODY);

/// A link's private note (drive/link_note.rs), before it is sealed: its length and at most 400 bytes.
pub(crate) const LINK_NOTE: usize = sealed(SHORT_TEXT_BODY);

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    /* A size changed on one side alone, or a suite added to one side alone, is a client that refuses what another seals. */
    #[test]
    fn the_table_is_the_web_s() {
        let shared: Value = serde_json::from_str(include_str!("../../fixtures/sizes.json")).unwrap();
        // The core keeps a secret key as its seed, so the expanded sizes are named here alone.
        let kem = |kem: &MlKem, secret_key: usize| {
            json!({
                "seed": kem.seed,
                "wrappedSeed": kem.seed + TAG_BYTES,
                "publicKey": kem.public_key,
                "secretKey": secret_key,
                "ciphertext": kem.ciphertext,
            })
        };
        let dsa = |dsa: &MlDsa, secret_key: usize| {
            json!({
                "seed": dsa.seed,
                "wrappedSeed": dsa.seed + TAG_BYTES,
                "publicKey": dsa.public_key,
                "secretKey": secret_key,
                "signature": dsa.signature,
            })
        };
        let pairs = |payload: usize| {
            json!({
                "87-1024": hybrid_seal(&ML_KEM_1024, payload, IDENTITY_3_SIGNATURE),
                "87-768": hybrid_seal(&ML_KEM_768, payload, IDENTITY_3_SIGNATURE),
                "65-1024": hybrid_seal(&ML_KEM_1024, payload, IDENTITY_2_SIGNATURE),
            })
        };
        let signed_seal = hybrid_seal(&ML_KEM_768, KEY_BYTES, ED25519.signature);
        assert_eq!(
            json!({
                "mlKem": { "768": kem(&ML_KEM_768, 2400), "1024": kem(&ML_KEM_1024, 3168) },
                "mlDsa": { "65": dsa(&ML_DSA_65, 4032), "87": dsa(&ML_DSA_87, 4896) },
                "ed25519": { "publicKey": ED25519.public_key, "signature": ED25519.signature },
                "identity": {
                    "2": {
                        "hybridSignature": IDENTITY_2_SIGNATURE,
                        "successionConsent": IDENTITY_2_SUCCESSION_CONSENT,
                    },
                    "3": {
                        "hybridSignature": IDENTITY_3_SIGNATURE,
                        "replacement": IDENTITY_3_REPLACEMENT,
                        "upgrade": IDENTITY_3_UPGRADE,
                    },
                },
                "group": { "1": {
                    "seed": GROUP_1_SEED,
                    "keySeal": hybrid_seal_65(GROUP_1_SEED),
                    "areaGrant": hybrid_seal_65(KEY_BYTES),
                } },
                "share": {
                    "1": KEY_ENVELOPE,
                    "2": KEY_ENVELOPE + ML_KEM_768.ciphertext,
                    "3": signed_seal,
                    "4": SHARE_4,
                },
                "report": { "1": REPORT_1, "2": REPORT_2 },
                "shareV5": {
                    "87-1024": SHARE_5_87_1024,
                    "87-768": SHARE_5_87_768,
                    "65-1024": SHARE_5_65_1024,
                },
                "groupV2": {
                    "keySeal": pairs(GROUP_1_SEED),
                    "areaGrant": pairs(KEY_BYTES),
                },
                "reportV3": REPORT_3,
                "addFiles": {
                    "publicKeys": ADD_FILES_PUBLIC_KEYS,
                    "box": ADD_FILES_BOX,
                    "title": ADD_FILES_TITLE,
                    "makerRecord": ADD_FILES_MAKER_RECORD,
                    "makerRecordBefore": ADD_FILES_MAKER_RECORD_BEFORE,
                    "dropKey": ADD_FILES_DROP_KEY,
                },
                "linkWriter": {
                    "word": LINK_WRITER_WORD,
                    "ticket": LINK_WRITER_TICKET,
                    "record": LINK_WRITER_RECORD,
                    "name": LINK_WRITER_NAME,
                },
                "keyEnvelope": KEY_ENVELOPE,
                "historyEntry": HISTORY_ENTRY,
                "versionEnvelope": { "1": KEY_ENVELOPE, "2": VERSION_ENVELOPE, "3": VERSION_ENVELOPE },
                "versionEnvelopeV4": VERSION_ENVELOPE_4,
                "photo": { "1": PHOTO_1 },
                "linkNote": LINK_NOTE,
                "writerSignature": { "1": ED25519.signature, "2": RECORD_SIGNATURE_2 },
                "linkWriterSignature": LINK_RECORD_SIGNATURE_2,
            }),
            shared,
        );
    }
}
