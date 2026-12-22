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
    /// The size `ed25519_dalek` has in its types; the table's twin names it.
    #[cfg_attr(not(test), allow(dead_code))]
    pub public_key: usize,
    pub signature: usize,
}

/// FIPS 203, table 3.
pub(crate) const ML_KEM_768: MlKem = MlKem { seed: 64, public_key: 1184, ciphertext: 1088 };
/// FIPS 204, table 2.
pub(crate) const ML_DSA_65: MlDsa = MlDsa { seed: 32, public_key: 1952, signature: 3309 };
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
const fn hybrid_seal(kem: &MlKem, payload: usize, signature: usize) -> usize {
    X25519_BYTES + kem.ciphertext + sealed(payload) + signature
}

/// A person's hybrid signature under identity version 2.
pub(crate) const IDENTITY_2_SIGNATURE: usize = hybrid_signature(&ML_DSA_65);
/// A succession's consent: the old identity's signature, then the new one's.
pub(crate) const IDENTITY_2_SUCCESSION_CONSENT: usize = 2 * IDENTITY_2_SIGNATURE;

/// A group key's private side: its Ed25519 seed, then its ML-DSA seed.
pub(crate) const GROUP_1_SEED: usize = 32 + ML_DSA_65.seed;
/// The hybrid seal of `payload` bytes under share suite 4, group key seals and area grants.
pub(crate) const fn hybrid_seal_65(payload: usize) -> usize {
    hybrid_seal(&ML_KEM_768, payload, IDENTITY_2_SIGNATURE)
}

/// Share suite 4, the only one written or opened.
pub(crate) const SHARE_4: usize = hybrid_seal_65(KEY_BYTES);

/// Report key envelopes: the node key and the context's digest. 1 is a libsodium sealed box, opened by the web alone.
#[cfg(test)]
pub(crate) const REPORT_1: usize = X25519_BYTES + TAG_BYTES + KEY_BYTES + DIGEST_BYTES;
pub(crate) const REPORT_2: usize = hybrid_seal(&ML_KEM_768, KEY_BYTES + DIGEST_BYTES, 0);

/// A node's or a link's key under another key, and an origin's opening key.
pub(crate) const KEY_ENVELOPE: usize = sealed(KEY_BYTES);
/// What a version's envelope seals from content suite 2 on: the content key, the file's size and its thumbnail's.
pub(crate) const VERSION_RECORD: usize = KEY_BYTES + 8 + 4;
pub(crate) const VERSION_ENVELOPE: usize = sealed(VERSION_RECORD);

/// What a file's record says of its bytes (drive/photo.rs), before it is sealed: one length whatever it says.
pub(crate) const PHOTO_BODY: usize = 131;
pub(crate) const PHOTO_1: usize = sealed(PHOTO_BODY);

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    /* A size changed on one side alone, or a suite added to one side alone, is a client that refuses what another seals. */
    #[test]
    fn the_table_is_the_web_s() {
        let shared: Value = serde_json::from_str(include_str!("../../fixtures/sizes.json")).unwrap();
        let signed_seal = hybrid_seal(&ML_KEM_768, KEY_BYTES, ED25519.signature);
        assert_eq!(
            json!({
                "mlKem": { "768": {
                    "seed": ML_KEM_768.seed,
                    "wrappedSeed": ML_KEM_768.seed + TAG_BYTES,
                    "publicKey": ML_KEM_768.public_key,
                    "secretKey": 2400,
                    "ciphertext": ML_KEM_768.ciphertext,
                } },
                "mlDsa": { "65": {
                    "seed": ML_DSA_65.seed,
                    "wrappedSeed": ML_DSA_65.seed + TAG_BYTES,
                    "publicKey": ML_DSA_65.public_key,
                    "secretKey": 4032,
                    "signature": ML_DSA_65.signature,
                } },
                "ed25519": { "publicKey": ED25519.public_key, "signature": ED25519.signature },
                "identity": { "2": {
                    "hybridSignature": IDENTITY_2_SIGNATURE,
                    "successionConsent": IDENTITY_2_SUCCESSION_CONSENT,
                } },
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
                "keyEnvelope": KEY_ENVELOPE,
                "versionEnvelope": { "1": KEY_ENVELOPE, "2": VERSION_ENVELOPE, "3": VERSION_ENVELOPE },
                "photo": { "1": PHOTO_1 },
                "writerSignature": { "1": ED25519.signature },
            }),
            shared,
        );
    }
}
