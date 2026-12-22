//! How a key is sealed when the sender or the recipient is on identity version
//! 3 (docs/identity-v3-design.md 3), as `packages/crypto/src/primitives/sealing-v3.ts`
//! does it. The construction is suite 4's (`drive/shares.rs`): a fresh X25519
//! key agreed with the recipient's, an ML-KEM encapsulation beside it, HKDF
//! over both secrets salted with a digest of the ciphertext and both X25519
//! keys, and the sealer's hybrid signature over everything before it. Three
//! things differ:
//!
//! - Either of the two may still be on version 2. The sealer's identity decides
//!   the signature and the recipient's the KEM; the envelope's length says
//!   which, and the statement names both. Two people on version 2 have suite 4.
//! - One list of fields is both the associated data and, with the digest of the
//!   sealed bytes, what is signed. It names both people's key versions.

use crate::account::identity::{kem_decapsulate, kem_encapsulate, IdentityKeys};
use crate::drive::shares::{agree, hybrid_seal_key};
use crate::primitives::bytes::{decode, random, KEY_BYTES, NONCE_BYTES};
use crate::primitives::envelope::{context, open_with_nonce, seal_with_nonce};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::pq_v3::{kem_1024_decapsulate, kem_1024_encapsulate};
use crate::primitives::signatures::{digest, sign_hybrid, verify_hybrid, HybridPublicKey};
use crate::primitives::signatures_v3::{sign_hybrid_v3, verify_hybrid_v3};
use crate::primitives::sizes::{
    hybrid_seal, MlKem, IDENTITY_2_SIGNATURE, IDENTITY_3_SIGNATURE, ML_KEM_1024, ML_KEM_768, REPORT_3,
};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

const BAD_KEY: &str = "Invalid identity key.";

/* Which identity version each of the two is on: never version 2 for both. */
#[derive(Clone, Copy, PartialEq, Eq)]
struct Pair {
    sealer: u32,
    recipient: u32,
}
const PAIRS: [Pair; 3] =
    [Pair { sealer: 3, recipient: 3 }, Pair { sealer: 3, recipient: 2 }, Pair { sealer: 2, recipient: 3 }];

impl Pair {
    fn kem(self) -> &'static MlKem {
        if self.recipient == 3 {
            &ML_KEM_1024
        } else {
            &ML_KEM_768
        }
    }

    fn signature(self) -> usize {
        if self.sealer == 3 {
            IDENTITY_3_SIGNATURE
        } else {
            IDENTITY_2_SIGNATURE
        }
    }

    fn sealed_len(self, payload_len: usize) -> usize {
        hybrid_seal(self.kem(), payload_len, self.signature())
    }

    /* The two parameter sets as a statement names them, the signer's first. */
    fn names(self) -> [Value; 2] {
        [
            json!(if self.sealer == 3 { "ml-dsa-87" } else { "ml-dsa-65" }),
            json!(if self.recipient == 3 { "ml-kem-1024" } else { "ml-kem-768" }),
        ]
    }
}

pub(crate) struct SealKindV3<'a> {
    /* The HKDF `info`: a kind's own. */
    pub(crate) info: &'a [u8],
    /* The kind's domain and version, before the two parameter sets, and its context after them. */
    pub(crate) domain: &'a str,
    pub(crate) version: u32,
    pub(crate) context: Vec<Value>,
    pub(crate) invalid: &'a str,
    pub(crate) unsigned: &'a str,
}

impl SealKindV3<'_> {
    fn fields(&self, pair: Pair) -> Vec<Value> {
        let [signer, kem] = pair.names();
        [vec![json!(self.domain), json!(self.version), signer, kem], self.context.clone()].concat()
    }

    fn message(&self, pair: Pair, sealed: &[u8]) -> Vec<u8> {
        let mut fields = self.fields(pair);
        fields.push(json!(digest(sealed)));
        context(&fields)
    }
}

/*
 * Seals `payload` to the recipient's X25519 and ML-KEM keys, which the sealer
 * must have checked, under the sealer's hybrid signature.
 */
pub(crate) fn seal_v3(
    payload: &[u8],
    recipient_public_key: &[u8],
    recipient_kem_public_key: &[u8],
    sealer: &IdentityKeys,
    kind: &SealKindV3,
) -> CoreResult<Vec<u8>> {
    let pair = PAIRS
        .into_iter()
        .find(|pair| {
            pair.sealer == sealer.identity_version && pair.kem().public_key == recipient_kem_public_key.len()
        })
        .ok_or_else(|| input(BAD_KEY))?;
    let ephemeral = Zeroizing::new(random(32));
    let ephemeral_public =
        PublicKey::from(&StaticSecret::from(<[u8; 32]>::try_from(ephemeral.as_slice()).expect("32 bytes")))
            .to_bytes();
    let dh = agree(&ephemeral, recipient_public_key)?;
    let (ciphertext, secret) = if pair.recipient == 3 {
        kem_1024_encapsulate(recipient_kem_public_key)?
    } else {
        kem_encapsulate(recipient_kem_public_key)?
    };
    let key = hybrid_seal_key(
        dh.as_slice(),
        secret.as_slice(),
        &ciphertext,
        &ephemeral_public,
        recipient_public_key,
        kind.info,
    )?;
    let nonce = random(NONCE_BYTES);
    let mut out = Vec::with_capacity(pair.sealed_len(payload.len()));
    out.extend_from_slice(&ephemeral_public);
    out.extend_from_slice(&ciphertext);
    out.extend_from_slice(&nonce);
    out.extend(seal_with_nonce(key.as_slice(), &nonce, payload, &context(&kind.fields(pair)))?);
    let sign = if pair.sealer == 3 { sign_hybrid_v3 } else { sign_hybrid };
    let signature = sign(&sealer.signing_seed, &sealer.ml_dsa_seed, &kind.message(pair, &out))?;
    out.extend_from_slice(&signature);
    debug_assert_eq!(out.len(), pair.sealed_len(payload.len()));
    Ok(out)
}

/*
 * The payload, of exactly `payload_len` bytes, and only once both halves of the
 * signature hold under one of `sealers`, keys the reader already trusts for the
 * person who sealed it (a member's earlier keys among them). Nothing is
 * decapsulated before.
 */
pub(crate) fn open_v3(
    envelope: &[u8],
    payload_len: usize,
    sealers: &[HybridPublicKey],
    recipient: &IdentityKeys,
    kind: &SealKindV3,
) -> CoreResult<Vec<u8>> {
    let pair = pair_of(envelope, payload_len, kind)?;
    let (sealed, signature) = envelope.split_at(envelope.len() - pair.signature());
    let verify = if pair.sealer == 3 { verify_hybrid_v3 } else { verify_hybrid };
    let message = kind.message(pair, sealed);
    if !sealers.iter().any(|sealer| verify(sealer, &message, signature)) {
        return Err(CoreError::Sealed(kind.unsigned.into()));
    }
    open_sealed(envelope, pair, recipient, kind)
}

/*
 * As `open_v3`, with nobody's signature asked: `open_hybrid_known` of `drive/shares.rs`, for these
 * envelopes. Only for a payload the caller can tell is the right one by itself. Anything else that
 * opens is wiped and refused.
 */
pub(crate) fn open_v3_known(
    envelope: &[u8],
    payload_len: usize,
    recipient: &IdentityKeys,
    kind: &SealKindV3,
    is_right: impl Fn(&[u8]) -> CoreResult<bool>,
    wrong: &str,
) -> CoreResult<Zeroizing<Vec<u8>>> {
    let pair = pair_of(envelope, payload_len, kind)?;
    let payload = Zeroizing::new(open_sealed(envelope, pair, recipient, kind)?);
    if !is_right(&payload)? {
        return Err(input(wrong));
    }
    Ok(payload)
}

fn pair_of(envelope: &[u8], payload_len: usize, kind: &SealKindV3) -> CoreResult<Pair> {
    PAIRS
        .into_iter()
        .find(|pair| pair.sealed_len(payload_len) == envelope.len())
        .ok_or_else(|| input(kind.invalid))
}

/* The payload of an envelope of that pair's length: its signature is its callers' to answer for. */
fn open_sealed(
    envelope: &[u8],
    pair: Pair,
    recipient: &IdentityKeys,
    kind: &SealKindV3,
) -> CoreResult<Vec<u8>> {
    let sealed = &envelope[..envelope.len() - pair.signature()];
    // The seeds of the two versions are as long, so the length can't tell a wrong one.
    if recipient.identity_version != pair.recipient {
        return Err(input(BAD_KEY));
    }
    let (ephemeral_public, rest) = sealed.split_at(32);
    let (ciphertext, rest) = rest.split_at(pair.kem().ciphertext);
    let (nonce, body) = rest.split_at(NONCE_BYTES);
    let dh = agree(&recipient.encryption_private_key, ephemeral_public)?;
    let secret = if pair.recipient == 3 {
        kem_1024_decapsulate(&recipient.kem_seed, ciphertext)?
    } else {
        kem_decapsulate(&recipient.kem_seed, ciphertext)?
    };
    let recipient_public = decode("identity public key", &recipient.encryption_public_key, Some(32))?;
    let key = hybrid_seal_key(
        dh.as_slice(),
        secret.as_slice(),
        ciphertext,
        ephemeral_public,
        &recipient_public,
        kind.info,
    )?;
    open_with_nonce(key.as_slice(), nonce, body, &context(&kind.fields(pair)))
}

/*
 * A 32-byte key sealed by somebody without an account, whom it doesn't name:
 * the same agreement, always with ML-KEM-1024, and no signature. A reader learns
 * from it only that the sealer knew the fields. The payload is the key and the
 * SHA-256 of the fields, so an envelope is bound to its context by its content
 * too, and not by the associated data alone. A report is one
 * (`drive/reports_v3.rs`), and a file sent through a link is another
 * (`drive/add_files.rs`).
 */
pub(crate) struct AnonymousKind<'a> {
    /* The HKDF `info`: a kind's own. */
    pub(crate) info: &'a [u8],
    /* The kind's domain, version, "ml-kem-1024" and context, as one encoded statement. */
    pub(crate) fields: Vec<u8>,
    /* What a reader is told for another length, and for a seal made in another context. */
    pub(crate) invalid: &'a str,
    pub(crate) other: &'a str,
}

pub(crate) fn seal_anonymous_v3(
    sealed_key: &[u8],
    recipient_public_key: &[u8],
    recipient_kem_public_key: &[u8],
    kind: &AnonymousKind,
) -> CoreResult<Vec<u8>> {
    if sealed_key.len() != KEY_BYTES {
        return Err(input(kind.invalid));
    }
    let payload = Zeroizing::new([sealed_key, &Sha256::digest(&kind.fields)].concat());
    let ephemeral = Zeroizing::new(random(32));
    let ephemeral_public =
        PublicKey::from(&StaticSecret::from(<[u8; 32]>::try_from(ephemeral.as_slice()).expect("32 bytes")))
            .to_bytes();
    let dh = agree(&ephemeral, recipient_public_key)?;
    let (ciphertext, secret) = kem_1024_encapsulate(recipient_kem_public_key)?;
    let key = hybrid_seal_key(
        dh.as_slice(),
        secret.as_slice(),
        &ciphertext,
        &ephemeral_public,
        recipient_public_key,
        kind.info,
    )?;
    let nonce = random(NONCE_BYTES);
    let body = seal_with_nonce(key.as_slice(), &nonce, &payload, &kind.fields)?;
    let envelope = [ephemeral_public.as_slice(), &ciphertext, &nonce, &body].concat();
    debug_assert_eq!(envelope.len(), REPORT_3);
    Ok(envelope)
}

/* The key, for the holder of the X25519 private key and the ML-KEM-1024 seed it was sealed to. */
pub(crate) fn open_anonymous_v3(
    envelope: &[u8],
    private_key: &[u8],
    kem_seed: &[u8],
    kind: &AnonymousKind,
) -> CoreResult<Zeroizing<Vec<u8>>> {
    if envelope.len() != REPORT_3 {
        return Err(input(kind.invalid));
    }
    let (ephemeral_public, rest) = envelope.split_at(32);
    let (ciphertext, rest) = rest.split_at(ML_KEM_1024.ciphertext);
    let (nonce, body) = rest.split_at(NONCE_BYTES);
    // A point that agrees on zeros is the envelope's, by whoever made it, and never the opener's own key's fault.
    let dh = agree(private_key, ephemeral_public).map_err(|_| input(kind.invalid))?;
    let secret = kem_1024_decapsulate(kem_seed, ciphertext)?;
    let own = Zeroizing::new(<[u8; 32]>::try_from(private_key).map_err(|_| input(BAD_KEY))?);
    let key = hybrid_seal_key(
        dh.as_slice(),
        secret.as_slice(),
        ciphertext,
        ephemeral_public,
        &PublicKey::from(&StaticSecret::from(*own)).to_bytes(),
        kind.info,
    )?;
    let payload = Zeroizing::new(open_with_nonce(key.as_slice(), nonce, body, &kind.fields)?);
    let (sealed_key, context_digest) = payload.split_at(KEY_BYTES);
    if context_digest != Sha256::digest(&kind.fields).as_slice() {
        return Err(CoreError::Sealed(kind.other.into()));
    }
    Ok(Zeroizing::new(sealed_key.to_vec()))
}
