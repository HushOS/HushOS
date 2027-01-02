//! Version 3 of a person's identity (docs/identity-v3-design.md 1 and 2), as
//! `packages/crypto/src/account/identity-v3.ts` writes it: X25519 and
//! ML-KEM-1024 to receive, Ed25519 and ML-DSA-87 to sign. The apps follow their
//! contacts to one (`trust::contact_follow`); nothing here makes one for them
//! yet, and only the links have a UniFFI form.
//!
//! An account gets there by an upgrade: its Ed25519 key stays, and the other
//! three are made from its four old seeds, so every device makes the same
//! ones. The old identity and the new one sign a link, which is why people who
//! compared their words don't do it again.
//!
//! The envelope and the opened keys are version 2's records with `version` 3:
//! the seeds are as long, the public keys and the signature are not. Version
//! 2's functions refuse a version 3 envelope, and these refuse version 2's.

use crate::account::identity::*;
use crate::primitives::bytes::{decode, encode, expect_len, random, KEY_BYTES};
use crate::primitives::envelope::context;
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::signatures::{keys_statement, sign_hybrid, HybridPublicKey, MAX_SAFE_INTEGER};
use crate::primitives::signatures_v3::{
    keys_statement_v3, replacement_statement, sign_hybrid_v3, sign_upgrade, upgrade_statement,
    verify_hybrid_v3, verify_upgrade,
};
use crate::primitives::sizes::{
    IDENTITY_3_REPLACEMENT, IDENTITY_3_SIGNATURE, IDENTITY_3_UPGRADE, ML_DSA_65, ML_DSA_87, ML_KEM_1024,
    ML_KEM_768,
};
use hkdf::Hkdf;
use serde_json::json;
use sha2::Sha256;
use zeroize::Zeroizing;

const UPGRADE_SEEDS: &str = "hushos/identity/upgrade-seeds";
const MISSING_SEEDS: &str = "hushos/identity/missing-seeds";

type Secret = Zeroizing<Vec<u8>>;

/* The four private halves as they are kept: seeds, but for the X25519 key itself. */
struct Seeds {
    encryption: Secret,
    signing: Secret,
    kem: Secret,
    ml_dsa: Secret,
}

/// An upgrade from version 2, as the server serves it. The Ed25519 key is
/// named once, because it stays.
#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct UpgradeLink {
    pub old_key_version: u64,
    pub new_key_version: u64,
    pub signing_public_key: String,
    pub old_encryption_public_key: String,
    pub old_ml_dsa_public_key: String,
    pub new_encryption_public_key: String,
    pub new_ml_dsa_public_key: String,
    pub new_kem_public_key: String,
    /// base64url, 8000 bytes: Ed25519, the old ML-DSA-65 and the new ML-DSA-87
    /// over the same statement ([`crate::upgrade_statement`]).
    pub signature: String,
}

/// A version 3 identity replaced by another, as the server serves it.
#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacementLink {
    pub old_key_version: u64,
    pub new_key_version: u64,
    pub old_encryption_public_key: String,
    pub old_signing_public_key: String,
    pub old_ml_dsa_public_key: String,
    pub new_encryption_public_key: String,
    pub new_signing_public_key: String,
    pub new_ml_dsa_public_key: String,
    pub new_kem_public_key: String,
    /// base64url, 9382 bytes: the old identity's hybrid signature, then the
    /// new one's, over the same statement ([`crate::replacement_statement`]).
    pub signature: String,
}

/// One step of an identity from the keys it had to the keys it has.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum IdentityLink {
    Succession(SuccessionLink),
    Upgrade(UpgradeLink),
    Replacement(ReplacementLink),
}

/// What [`identity_upgrade_v3`] makes. Nothing is installed until the server takes it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct IdentityUpgrade {
    pub identity: IdentityEnvelope,
    pub link: UpgradeLink,
}

/// What [`identity_replace_v3`] makes. Nothing is installed until the server takes it.
#[derive(Debug, Clone)]
pub struct IdentityReplacement {
    pub identity: IdentityEnvelope,
    pub link: ReplacementLink,
}

/// How [`follow_identity_links`] got from the pin to the served keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FollowedLinks {
    /// Whether the person replaced their keys somewhere on the way, which a
    /// reader is asked about. An upgrade alone is followed without a word.
    pub replaced: bool,
}

/*
 * HKDF-SHA-256 over the halves given, in the order X25519, Ed25519, ML-KEM,
 * ML-DSA. The salt is `domain`/v1; the info names what is made, and for whom.
 */
fn derive_seed(
    halves: &[&[u8]],
    domain: &str,
    name: &str,
    user_id: &str,
    bytes: usize,
) -> CoreResult<Secret> {
    if user_id.is_empty() {
        return Err(input("Invalid user id."));
    }
    let ikm = Zeroizing::new(halves.concat());
    let info = context(&[json!(domain), json!(1), json!(name), json!(user_id.to_lowercase())]);
    let mut seed = Zeroizing::new(vec![0u8; bytes]);
    Hkdf::<Sha256>::new(Some(format!("{domain}/v1").as_bytes()), &ikm)
        .expand(&info, &mut seed)
        .map_err(|_| input("HKDF failed"))?;
    Ok(seed)
}

/*
 * The seeds of the version 3 identity a version 2 one becomes. The Ed25519
 * seed stays; the other three each rest on all four old ones.
 */
fn upgrade_seeds(user_id: &str, old: &Seeds) -> CoreResult<Seeds> {
    let halves: [&[u8]; 4] = [&old.encryption, &old.signing, &old.kem, &old.ml_dsa];
    if halves.map(<[u8]>::len) != [32, 32, ML_KEM_768.seed, ML_DSA_65.seed] {
        return Err(input("Invalid key seed."));
    }
    let derive = |name, bytes| derive_seed(&halves, UPGRADE_SEEDS, name, user_id, bytes);
    Ok(Seeds {
        encryption: derive("x25519", 32)?,
        signing: old.signing.clone(),
        kem: derive("ml-kem-1024", ML_KEM_1024.seed)?,
        ml_dsa: derive("ml-dsa-87", ML_DSA_87.seed)?,
    })
}

/*
 * The seeds a version 1 identity lacks, made from the ones it has: ML-DSA-65's,
 * and ML-KEM-768's when it has none (`kem` empty). An account with neither
 * lattice key has only the two classical halves to make them from, and so rests
 * on the Ed25519 seed: a quantum computer gets the X25519 half from its public
 * key, but not that seed, which key generation hashes first.
 */
fn missing_seeds(
    user_id: &str,
    encryption: &[u8],
    signing: &[u8],
    kem: &[u8],
) -> CoreResult<(Secret, Secret)> {
    if encryption.len() != 32 || signing.len() != 32 || ![0, ML_KEM_768.seed].contains(&kem.len()) {
        return Err(input("Invalid key seed."));
    }
    let derive = |name, bytes| derive_seed(&[encryption, signing, kem], MISSING_SEEDS, name, user_id, bytes);
    let kem_seed =
        if kem.is_empty() { derive("ml-kem-768", ML_KEM_768.seed)? } else { Zeroizing::new(kem.to_vec()) };
    Ok((kem_seed, derive("ml-dsa-65", ML_DSA_65.seed)?))
}

/* The four public keys of a version 3 envelope and its keys signature, or a refusal. */
fn public_v3(envelope: &IdentityEnvelope) -> CoreResult<PublicIdentity> {
    let (3, 1..=MAX_SAFE_INTEGER, Some(kem), Some(ml_dsa), Some(keys_signature)) = (
        envelope.version,
        envelope.key_version,
        &envelope.kem,
        &envelope.ml_dsa,
        envelope.keys_signature.as_ref().filter(|signature| !signature.is_empty()),
    ) else {
        return Err(input("Unsupported identity envelope."));
    };
    Ok(PublicIdentity {
        key_version: envelope.key_version,
        encryption_public_key: envelope.encryption_public_key.clone(),
        signing_public_key: envelope.signing_public_key.clone(),
        ml_dsa_public_key: ml_dsa.public_key.clone(),
        kem_public_key: kem.public_key.clone(),
        keys_signature: keys_signature.clone(),
    })
}

/// The public keys of a version 3 envelope and its keys signature, as the keys
/// statement and contacts see them. Any other version is refused.
pub fn public_identity_v3(envelope: IdentityEnvelope) -> CoreResult<PublicIdentity> {
    public_v3(&envelope)
}

fn served(identity: &PublicIdentity) -> ServedKeys {
    ServedKeys {
        key_version: identity.key_version,
        encryption_public_key: identity.encryption_public_key.clone(),
        signing_public_key: identity.signing_public_key.clone(),
        ml_dsa_public_key: identity.ml_dsa_public_key.clone(),
        kem_public_key: identity.kem_public_key.clone(),
    }
}

fn hybrid_key(signing: &str, ml_dsa: &str, ml_dsa_bytes: usize) -> CoreResult<HybridPublicKey> {
    Ok(HybridPublicKey {
        signing_public_key: decode("signingPublicKey", signing, Some(32))?,
        ml_dsa_public_key: decode("mlDsaPublicKey", ml_dsa, Some(ml_dsa_bytes))?,
    })
}

/// Whether a version 3 identity's keys statement holds, both halves. It proves
/// the four keys belong together and to the account, and is by itself no
/// reason to trust anyone. Anything malformed, or of another version, is false.
pub fn identity_verify_keys_v3(user_id: String, identity: PublicIdentity) -> bool {
    let check = || -> CoreResult<bool> {
        Ok(verify_hybrid_v3(
            &hybrid_key(&identity.signing_public_key, &identity.ml_dsa_public_key, ML_DSA_87.public_key)?,
            &keys_statement_v3(user_id.clone(), served(&identity))?,
            &decode("keysSignature", &identity.keys_signature, Some(IDENTITY_3_SIGNATURE))?,
        ))
    };
    check().unwrap_or(false)
}

/* The seeds wrapped under the root with a fresh salt: an envelope but for its keys signature. */
fn wrap_seeds(root: &[u8], user_id: &str, key_version: u64, seeds: &Seeds) -> CoreResult<IdentityEnvelope> {
    expect_len("accountKey", root, KEY_BYTES)?;
    let salt = random(32);
    let wrap = |purpose: &str, half: &[u8]| -> CoreResult<(String, String, String)> {
        let public_key = encode(&derived_public_key(purpose, half)?);
        let (nonce, encrypted) = wrap_half(root, &salt, user_id, key_version, purpose, half, &public_key)?;
        Ok((public_key, nonce, encrypted))
    };
    let (encryption_public_key, encryption_private_key_nonce, encrypted_encryption_private_key) =
        wrap(ENCRYPTION_PURPOSE, &seeds.encryption)?;
    let (signing_public_key, signing_seed_nonce, encrypted_signing_seed) =
        wrap(SIGNING_PURPOSE, &seeds.signing)?;
    let kem = wrap(KEM_1024_PURPOSE, &seeds.kem)?;
    #[cfg_attr(not(test), expect(unused_mut))]
    let mut ml_dsa = wrap(ML_DSA_87_PURPOSE, &seeds.ml_dsa)?;
    #[cfg(test)]
    if tests::MISWRAP.with(std::cell::Cell::get) {
        ml_dsa.1 = encode(&random(24));
    }
    Ok(IdentityEnvelope {
        version: 3,
        key_version,
        wrapping_salt: encode(&salt),
        encryption_public_key,
        encryption_private_key_nonce,
        encrypted_encryption_private_key,
        signing_public_key,
        signing_seed_nonce,
        encrypted_signing_seed,
        kem: Some(IdentityKem {
            public_key: kem.0,
            seed_nonce: kem.1,
            encrypted_seed: kem.2,
            signature: None,
        }),
        ml_dsa: Some(IdentityMlDsa { public_key: ml_dsa.0, seed_nonce: ml_dsa.1, encrypted_seed: ml_dsa.2 }),
        keys_signature: None,
    })
}

/*
 * A whole version 3 envelope from its seeds, opened again before anyone sees
 * it: an identity that doesn't open under its own root must never be uploaded.
 */
fn seal_seeds(root: &[u8], user_id: &str, key_version: u64, seeds: &Seeds) -> CoreResult<IdentityEnvelope> {
    let mut identity = wrap_seeds(root, user_id, key_version, seeds)?;
    let (Some(kem), Some(ml_dsa)) = (&identity.kem, &identity.ml_dsa) else {
        unreachable!("wrapped just now")
    };
    let keys = ServedKeys {
        key_version,
        encryption_public_key: identity.encryption_public_key.clone(),
        signing_public_key: identity.signing_public_key.clone(),
        ml_dsa_public_key: ml_dsa.public_key.clone(),
        kem_public_key: kem.public_key.clone(),
    };
    let message = keys_statement_v3(user_id.to_string(), keys)?;
    identity.keys_signature = Some(encode(&sign_hybrid_v3(&seeds.signing, &seeds.ml_dsa, &message)?));
    open_seeds(root, user_id, &identity)?;
    Ok(identity)
}

/* The seeds of a version 3 identity whose keys statement holds, each proven to make the key it is kept for. */
fn open_seeds(root: &[u8], user_id: &str, envelope: &IdentityEnvelope) -> CoreResult<Seeds> {
    let public = public_v3(envelope)?;
    expect_len("accountKey", root, KEY_BYTES)?;
    if !identity_verify_keys_v3(user_id.to_string(), public) {
        return Err(CoreError::Sealed(MISMATCH.into()));
    }
    let salt = decode("wrappingSalt", &envelope.wrapping_salt, Some(32))?;
    let open = |purpose: &str, public_key: &str, nonce: &str, encrypted: &str| {
        let wrapped = Wrapped { public_key, nonce, encrypted };
        open_half(root, &salt, user_id, envelope.key_version, purpose, wrapped)
    };
    let (Some(kem), Some(ml_dsa)) = (&envelope.kem, &envelope.ml_dsa) else {
        return Err(input("Unsupported identity envelope."));
    };
    Ok(Seeds {
        encryption: open(
            ENCRYPTION_PURPOSE,
            &envelope.encryption_public_key,
            &envelope.encryption_private_key_nonce,
            &envelope.encrypted_encryption_private_key,
        )?,
        signing: open(
            SIGNING_PURPOSE,
            &envelope.signing_public_key,
            &envelope.signing_seed_nonce,
            &envelope.encrypted_signing_seed,
        )?,
        kem: open(KEM_1024_PURPOSE, &kem.public_key, &kem.seed_nonce, &kem.encrypted_seed)?,
        ml_dsa: open(ML_DSA_87_PURPOSE, &ml_dsa.public_key, &ml_dsa.seed_nonce, &ml_dsa.encrypted_seed)?,
    })
}

/// A new version 3 identity from fresh random seeds: a new account's, or what
/// replaces an old one.
///
/// ```
/// use hushos_core::*;
/// let root = random_bytes(32)?;
/// let identity = identity_create_v3("user-1".into(), root.clone(), 1)?;
/// assert!(identity_verify_keys_v3("user-1".into(), public_identity_v3(identity.clone())?));
/// assert_eq!(identity_open_v3("user-1".into(), root.clone(), identity.clone())?.identity_version, 3);
/// // An app that only knows version 2 refuses it.
/// assert!(identity_open("user-1".into(), root, identity).is_err());
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn identity_create_v3(
    user_id: String,
    account_key: Vec<u8>,
    key_version: u64,
) -> CoreResult<IdentityEnvelope> {
    let account_key = Zeroizing::new(account_key);
    let fresh = |bytes| Zeroizing::new(random(bytes));
    let seeds = Seeds {
        encryption: fresh(32),
        signing: fresh(32),
        kem: fresh(ML_KEM_1024.seed),
        ml_dsa: fresh(ML_DSA_87.seed),
    };
    seal_seeds(&account_key, &user_id, key_version, &seeds)
}

/// The private keys of a version 3 identity, each proven to be the served
/// public key's, once the keys statement holds.
///
/// ```
/// use hushos_core::{identity_create_v3, identity_open_v3, random_bytes};
/// let root = random_bytes(32)?;
/// let keys = identity_open_v3("user-1".into(), root.clone(), identity_create_v3("user-1".into(), root, 1)?)?;
/// assert_eq!((keys.identity_version, keys.ml_dsa_seed.len(), keys.kem_seed.len()), (3, 32, 64));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn identity_open_v3(
    user_id: String,
    account_key: Vec<u8>,
    envelope: IdentityEnvelope,
) -> CoreResult<IdentityKeys> {
    let account_key = Zeroizing::new(account_key);
    let seeds = open_seeds(&account_key, &user_id, &envelope)?;
    let public = public_v3(&envelope)?;
    Ok(IdentityKeys {
        identity_version: 3,
        key_version: public.key_version,
        encryption_public_key: public.encryption_public_key,
        encryption_private_key: seeds.encryption.to_vec().into(),
        signing_public_key: public.signing_public_key,
        signing_seed: seeds.signing.to_vec().into(),
        kem_seed: seeds.kem.to_vec().into(),
        kem_public_key: Some(public.kem_public_key),
        ml_dsa_seed: seeds.ml_dsa.to_vec().into(),
        ml_dsa_public_key: Some(public.ml_dsa_public_key),
    })
}

/// The same identity under a new account key, for a master key change. No key
/// changes, and neither does the key version, so the keys signature stays.
pub fn identity_rewrap_v3(
    user_id: String,
    old_root: Vec<u8>,
    new_root: Vec<u8>,
    envelope: IdentityEnvelope,
) -> CoreResult<IdentityEnvelope> {
    let (old_root, new_root) = (Zeroizing::new(old_root), Zeroizing::new(new_root));
    let seeds = open_seeds(&old_root, &user_id, &envelope)?;
    let mut rewrapped = wrap_seeds(&new_root, &user_id, envelope.key_version, &seeds)?;
    rewrapped.keys_signature = envelope.keys_signature;
    Ok(rewrapped)
}

/// A version 1 identity taken to version 2, as [`identity_upgrade`] does, but
/// with the missing seeds made from the ones it has instead of at random: two
/// devices that do it at once make one identity, and so one version 3 after it.
/// Nothing is installed: send it with `POST /api/auth/identity/upgrade`, and
/// open whatever the server has then (another device's, on 409).
///
/// ```
/// use hushos_core::*;
/// let root = random_bytes(32)?;
/// let now = identity_create("user-1".into(), root.clone(), 1)?;
/// let before = IdentityEnvelope { version: 1, kem: None, ml_dsa: None, keys_signature: None, ..now };
/// let laptop = identity_complete("user-1".into(), root.clone(), before.clone())?;
/// let phone = identity_complete("user-1".into(), root.clone(), before)?;
/// assert_eq!(laptop.ml_dsa.map(|key| key.public_key), phone.ml_dsa.clone().map(|key| key.public_key));
/// // Already version 2: never a second ML-DSA key.
/// assert!(matches!(identity_complete("user-1".into(), root, phone), Err(CoreError::Input(_))));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn identity_complete(
    user_id: String,
    account_key: Vec<u8>,
    envelope: IdentityEnvelope,
) -> CoreResult<IdentityEnvelope> {
    let account_key = Zeroizing::new(account_key);
    if envelope.version != 1 {
        return Err(input("This identity is already upgraded."));
    }
    let keys = identity_open(user_id.clone(), account_key.to_vec(), envelope.clone())?;
    let salt = decode("wrappingSalt", &envelope.wrapping_salt, Some(32))?;
    let (kem_seed, ml_dsa_seed) =
        missing_seeds(&user_id, &keys.encryption_private_key, &keys.signing_seed, &keys.kem_seed)?;
    let wrap = |purpose: &str, half: &[u8]| -> CoreResult<(String, String, String)> {
        let public_key = encode(&derived_public_key(purpose, half)?);
        let (nonce, sealed) =
            wrap_half(&account_key, &salt, &user_id, envelope.key_version, purpose, half, &public_key)?;
        Ok((public_key, nonce, sealed))
    };
    let kem = match &envelope.kem {
        Some(kem) => IdentityKem { signature: None, ..kem.clone() },
        None => {
            let (public_key, seed_nonce, encrypted_seed) = wrap(KEM_PURPOSE, &kem_seed)?;
            IdentityKem { public_key, seed_nonce, encrypted_seed, signature: None }
        }
    };
    let (public_key, seed_nonce, encrypted_seed) = wrap(ML_DSA_PURPOSE, &ml_dsa_seed)?;
    let ml_dsa = IdentityMlDsa { public_key, seed_nonce, encrypted_seed };
    let message = keys_statement(
        user_id.clone(),
        envelope.key_version,
        envelope.encryption_public_key.clone(),
        envelope.signing_public_key.clone(),
        ml_dsa.public_key.clone(),
        kem.public_key.clone(),
    )?;
    let signature = sign_hybrid(&keys.signing_seed, &ml_dsa_seed, &message)?;
    let identity = IdentityEnvelope {
        version: 2,
        kem: Some(kem),
        ml_dsa: Some(ml_dsa),
        keys_signature: Some(encode(&signature)),
        ..envelope
    };
    // Opened again before it is used, as every identity made here is.
    identity_open(user_id, account_key.to_vec(), identity.clone())?;
    Ok(identity)
}

/// The upgrade of a version 2 identity: the version 3 one, at the next key
/// version, and the link that lets contacts follow it. Every old half opens
/// and the old keys statement holds before anything vouches for them. Two
/// devices make the same keys; only the wrapping and the signatures differ.
///
/// ```
/// use hushos_core::*;
/// let root = random_bytes(32)?;
/// let old = identity_create("user-1".into(), root.clone(), 1)?;
/// let laptop = identity_upgrade_v3("user-1".into(), root.clone(), old.clone())?;
/// let phone = identity_upgrade_v3("user-1".into(), root, old.clone())?;
/// assert!(same_upgrade(&laptop.link, &phone.link));
/// assert_ne!(laptop.link.signature, phone.link.signature);
/// // The key that signed every file so far stays.
/// assert_eq!(laptop.identity.signing_public_key, old.signing_public_key);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn identity_upgrade_v3(
    user_id: String,
    account_key: Vec<u8>,
    envelope: IdentityEnvelope,
) -> CoreResult<IdentityUpgrade> {
    let account_key = Zeroizing::new(account_key);
    // Opens every half and checks the keys statement, as version 2 always has. Neither takes another version.
    let keys = identity_open(user_id.clone(), account_key.to_vec(), envelope.clone())?;
    let current = public_identity(envelope)?;
    let secret = |bytes: &[u8]| Zeroizing::new(bytes.to_vec());
    let old = Seeds {
        encryption: secret(&keys.encryption_private_key),
        signing: secret(&keys.signing_seed),
        kem: secret(&keys.kem_seed),
        ml_dsa: secret(&keys.ml_dsa_seed),
    };
    let seeds = upgrade_seeds(&user_id, &old)?;
    let identity = seal_seeds(&account_key, &user_id, current.key_version + 1, &seeds)?;
    let new = public_v3(&identity)?;
    let mut link = UpgradeLink {
        old_key_version: current.key_version,
        new_key_version: new.key_version,
        signing_public_key: current.signing_public_key,
        old_encryption_public_key: current.encryption_public_key,
        old_ml_dsa_public_key: current.ml_dsa_public_key,
        new_encryption_public_key: new.encryption_public_key,
        new_ml_dsa_public_key: new.ml_dsa_public_key,
        new_kem_public_key: new.kem_public_key,
        signature: String::new(),
    };
    let message = upgrade_statement(user_id, link.clone())?;
    link.signature = encode(&sign_upgrade(&old.signing, &old.ml_dsa, &seeds.ml_dsa, &message)?);
    Ok(IdentityUpgrade { identity, link })
}

/// Whether two upgrades are one: the same keys, whatever the signatures.
/// ML-DSA signs the same thing differently each time, so two devices never
/// send the same bytes.
pub fn same_upgrade(one: &UpgradeLink, other: &UpgradeLink) -> bool {
    let unsigned = |link: &UpgradeLink| UpgradeLink { signature: String::new(), ..link.clone() };
    unsigned(one) == unsigned(other)
}

/// Whether an upgrade holds under `signer`, the keys the reader already trusts
/// for the old identity, and under the new ML-DSA key it names. The old keys
/// it names must be the signer's: a link says whose it is, and nobody else's
/// keys may stand in it.
pub fn upgrade_verify(user_id: String, link: UpgradeLink, signer: SuccessionSigner) -> bool {
    let check = || -> CoreResult<bool> {
        if (&link.signing_public_key, &link.old_ml_dsa_public_key)
            != (&signer.signing_public_key, &signer.ml_dsa_public_key)
        {
            return Ok(false);
        }
        Ok(verify_upgrade(
            &hybrid_key(&signer.signing_public_key, &signer.ml_dsa_public_key, ML_DSA_65.public_key)?,
            &decode("mlDsaPublicKey", &link.new_ml_dsa_public_key, Some(ML_DSA_87.public_key))?,
            &upgrade_statement(user_id.clone(), link.clone())?,
            &decode("signature", &link.signature, Some(IDENTITY_3_UPGRADE))?,
        ))
    };
    check().unwrap_or(false)
}

/// A version 3 identity replaced by one with fresh random keys, and the link
/// both sign.
///
/// ```
/// use hushos_core::*;
/// let root = random_bytes(32)?;
/// let current = identity_create_v3("user-1".into(), root.clone(), 4)?;
/// let next = identity_replace_v3("user-1".into(), root, current.clone())?;
/// let signer = SuccessionSigner {
///     signing_public_key: current.signing_public_key,
///     ml_dsa_public_key: current.ml_dsa.unwrap().public_key,
/// };
/// assert!(replacement_verify("user-1".into(), next.link, signer));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn identity_replace_v3(
    user_id: String,
    account_key: Vec<u8>,
    current: IdentityEnvelope,
) -> CoreResult<IdentityReplacement> {
    let account_key = Zeroizing::new(account_key);
    let old = open_seeds(&account_key, &user_id, &current)?;
    let was = public_v3(&current)?;
    let identity = identity_create_v3(user_id.clone(), account_key.to_vec(), was.key_version + 1)?;
    let next = open_seeds(&account_key, &user_id, &identity)?;
    let is = public_v3(&identity)?;
    let mut link = ReplacementLink {
        old_key_version: was.key_version,
        new_key_version: is.key_version,
        old_encryption_public_key: was.encryption_public_key,
        old_signing_public_key: was.signing_public_key,
        old_ml_dsa_public_key: was.ml_dsa_public_key,
        new_encryption_public_key: is.encryption_public_key,
        new_signing_public_key: is.signing_public_key,
        new_ml_dsa_public_key: is.ml_dsa_public_key,
        new_kem_public_key: is.kem_public_key,
        signature: String::new(),
    };
    let message = replacement_statement(user_id, link.clone())?;
    let mut signature = sign_hybrid_v3(&old.signing, &old.ml_dsa, &message)?;
    signature.extend(sign_hybrid_v3(&next.signing, &next.ml_dsa, &message)?);
    link.signature = encode(&signature);
    Ok(IdentityReplacement { identity, link })
}

/// Whether a replacement holds: signed by `signer`, the keys already trusted,
/// and by the new keys it names.
pub fn replacement_verify(user_id: String, link: ReplacementLink, signer: SuccessionSigner) -> bool {
    let check = || -> CoreResult<bool> {
        if (&link.old_signing_public_key, &link.old_ml_dsa_public_key)
            != (&signer.signing_public_key, &signer.ml_dsa_public_key)
        {
            return Ok(false);
        }
        let message = replacement_statement(user_id.clone(), link.clone())?;
        let signature = decode("signature", &link.signature, Some(IDENTITY_3_REPLACEMENT))?;
        let (old, new) = signature.split_at(IDENTITY_3_SIGNATURE);
        let under = |signing: &str, ml_dsa: &str| hybrid_key(signing, ml_dsa, ML_DSA_87.public_key);
        Ok(verify_hybrid_v3(&under(&signer.signing_public_key, &signer.ml_dsa_public_key)?, &message, old)
            && verify_hybrid_v3(
                &under(&link.new_signing_public_key, &link.new_ml_dsa_public_key)?,
                &message,
                new,
            ))
    };
    check().unwrap_or(false)
}

/// One of the account's own identities opened, whichever version it is: each
/// private key proven to be the served public key's, and from version 2 on only
/// once its keys statement holds. The web's `openOwnIdentityKeys`.
///
/// ```
/// use hushos_core::*;
/// let root = random_bytes(32)?;
/// let old = identity_create("user-1".into(), root.clone(), 1)?;
/// let new = identity_upgrade_v3("user-1".into(), root.clone(), old.clone())?.identity;
/// let open = |identity| own_identity_open("user-1".into(), root.clone(), identity);
/// assert_eq!((open(old)?.identity_version, open(new)?.identity_version), (2, 3));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn own_identity_open(
    user_id: String,
    account_key: Vec<u8>,
    envelope: IdentityEnvelope,
) -> CoreResult<IdentityKeys> {
    let open = if envelope.version == 3 { identity_open_v3 } else { identity_open };
    open(user_id, account_key, envelope)
}

/// One of the account's own identities, in any version, under a new account
/// key: [`identity_rewrap`] and [`identity_rewrap_v3`], as the web's
/// `rewrapOwnIdentity`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn own_identity_rewrap(
    user_id: String,
    old_root: Vec<u8>,
    new_root: Vec<u8>,
    envelope: IdentityEnvelope,
) -> CoreResult<IdentityEnvelope> {
    let rewrap = if envelope.version == 3 { identity_rewrap_v3 } else { identity_rewrap };
    rewrap(user_id, old_root, new_root, envelope)
}

/// The next identity, in the version the account has, with what the server
/// takes beside it: [`identity_succeed`]'s, or [`identity_replace_v3`]'s,
/// whose one signature is the new keys' too, so it has no consent of its own.
///
/// ```
/// use hushos_core::*;
/// let root = random_bytes(32)?;
/// let current = identity_create_v3("user-1".into(), root.clone(), 4)?;
/// let next = own_identity_succeed("user-1".into(), root, current)?;
/// assert_eq!((next.identity.version, next.identity.key_version, next.consent), (3, 5, None));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn own_identity_succeed(
    user_id: String,
    account_key: Vec<u8>,
    current: IdentityEnvelope,
) -> CoreResult<OwnSuccession> {
    if current.version == 3 {
        let next = identity_replace_v3(user_id, account_key, current)?;
        return Ok(OwnSuccession { identity: next.identity, signature: next.link.signature, consent: None });
    }
    let next = identity_succeed(user_id, account_key, current)?;
    Ok(OwnSuccession { identity: next.identity, signature: next.signature, consent: Some(next.consent) })
}

/// What [`own_identity_succeed`] makes, for the server to store.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct OwnSuccession {
    pub identity: IdentityEnvelope,
    /// base64url.
    pub signature: String,
    /// base64url; none from version 3 on.
    pub consent: Option<String>,
}

/* The keys on one side of a link. A reader knows no KEM key for the side before: a pin holds none. */
pub(crate) struct End<'a> {
    pub(crate) key_version: u64,
    pub(crate) encryption: &'a str,
    pub(crate) signing: &'a str,
    pub(crate) ml_dsa: &'a str,
    pub(crate) kem: &'a str,
}

impl From<SuccessionLink> for IdentityLink {
    fn from(link: SuccessionLink) -> IdentityLink {
        IdentityLink::Succession(link)
    }
}

impl IdentityLink {
    /* Each kind of link read as the same thing: the keys before it, and the keys after. */
    pub(crate) fn ends(&self) -> [End<'_>; 2] {
        let end = |key_version, encryption, signing, ml_dsa, kem| End {
            key_version,
            encryption,
            signing,
            ml_dsa,
            kem,
        };
        match self {
            IdentityLink::Upgrade(l) => [
                end(
                    l.old_key_version,
                    &*l.old_encryption_public_key,
                    &*l.signing_public_key,
                    &*l.old_ml_dsa_public_key,
                    "",
                ),
                end(
                    l.new_key_version,
                    &*l.new_encryption_public_key,
                    &*l.signing_public_key,
                    &*l.new_ml_dsa_public_key,
                    &*l.new_kem_public_key,
                ),
            ],
            IdentityLink::Succession(SuccessionLink {
                old_key_version,
                new_key_version,
                old_encryption_public_key,
                old_signing_public_key,
                old_ml_dsa_public_key,
                new_encryption_public_key,
                new_signing_public_key,
                new_ml_dsa_public_key,
                new_kem_public_key,
                ..
            })
            | IdentityLink::Replacement(ReplacementLink {
                old_key_version,
                new_key_version,
                old_encryption_public_key,
                old_signing_public_key,
                old_ml_dsa_public_key,
                new_encryption_public_key,
                new_signing_public_key,
                new_ml_dsa_public_key,
                new_kem_public_key,
                ..
            }) => [
                end(
                    *old_key_version,
                    old_encryption_public_key,
                    old_signing_public_key,
                    old_ml_dsa_public_key,
                    "",
                ),
                end(
                    *new_key_version,
                    new_encryption_public_key,
                    new_signing_public_key,
                    new_ml_dsa_public_key,
                    new_kem_public_key,
                ),
            ],
        }
    }

    /* Whether the link holds, signed by the keys it starts from. */
    pub(crate) fn verify(&self, user_id: &str, signing: &str, ml_dsa: &str) -> bool {
        let user_id = user_id.to_string();
        let signer = SuccessionSigner {
            signing_public_key: signing.to_string(),
            ml_dsa_public_key: ml_dsa.to_string(),
        };
        match self {
            IdentityLink::Succession(link) => succession_verify(user_id, link.clone(), signer),
            IdentityLink::Upgrade(link) => upgrade_verify(user_id, link.clone(), signer),
            IdentityLink::Replacement(link) => replacement_verify(user_id, link.clone(), signer),
        }
    }
}

/* The first link that starts at the keys pinned: a chain is checked from there, and nothing before it counts. */
pub(crate) fn chain_start(links: &[IdentityLink], pinned: &PinnedKeys) -> Option<usize> {
    let digest = |key: &str| {
        decode("mlDsaPublicKey", key, None).ok().map(|key| crate::trust::contacts::key_digest(key.to_vec()))
    };
    links.iter().position(|link| {
        let [old, _] = link.ends();
        old.encryption == pinned.encryption_public_key
            && old.signing == pinned.signing_public_key
            && digest(old.ml_dsa).as_deref() == Some(pinned.ml_dsa_public_key_hash.as_str())
    })
}

/// Whether `links` carry a contact from the keys pinned to the keys served,
/// and how. The rules are [`succession_chain_verify`]'s, with an upgrade and
/// replacements after it: start at the pin, each link signed by the keys the
/// one before it ended in, no gap, nothing after the end, and every key served
/// is the last link's. A chain that doesn't hold is None: the changed-key
/// warning.
///
/// Nothing but a new identity raises a version 3 identity's key version, so a
/// replacement starts at exactly the version before it, and the version served
/// must be the last link's own. Version 2's may have risen in between, and only
/// never falls.
///
/// A pin from before ML-DSA has no key to match here, and is None like any that
/// doesn't: [`crate::pin_first_seen_of_legacy`] takes it along an upgrade.
pub fn follow_identity_links(
    user_id: String,
    pinned: PinnedKeys,
    served: ServedKeys,
    links: Vec<IdentityLink>,
) -> Option<FollowedLinks> {
    let chain = &links[chain_start(&links, &pinned)?..];
    let [mut at, _] = chain[0].ends();
    at.key_version = pinned.key_version.unwrap_or(at.key_version);
    for link in chain {
        let [old, next] = link.ends();
        if old.key_version < at.key_version
            || (matches!(link, IdentityLink::Replacement(_)) && old.key_version != at.key_version)
            || (old.encryption, old.signing, old.ml_dsa) != (at.encryption, at.signing, at.ml_dsa)
            || !link.verify(&user_id, at.signing, at.ml_dsa)
        {
            return None;
        }
        at = next;
    }
    let version_holds = match chain.last() {
        Some(IdentityLink::Succession(_)) => served.key_version >= at.key_version,
        _ => served.key_version == at.key_version,
    };
    let holds = version_holds
        && served.encryption_public_key == at.encryption
        && served.signing_public_key == at.signing
        && served.ml_dsa_public_key == at.ml_dsa
        && served.kem_public_key == at.kem;
    holds.then(|| FollowedLinks {
        replaced: chain.iter().any(|link| !matches!(link, IdentityLink::Upgrade(_))),
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::primitives::pq::ml_dsa_sign;
    use crate::primitives::pq_v3::ml_dsa_87_sign;
    use crate::primitives::signatures::sign;
    use serde_json::Value;
    use std::cell::Cell;

    const USER: &str = "7a1c3e5f-0b2d-4c6e-8f10-abcdef123456";
    const V1: &[u8] = b"hushos/identity/v1";
    const V3: &[u8] = b"hushos/identity/v3";

    thread_local! {
        /* A wrap that doesn't open again, as a bug in the wrapping would make. */
        pub(super) static MISWRAP: Cell<bool> = const { Cell::new(false) };
    }

    fn user() -> String {
        USER.into()
    }

    fn unhex(value: &Value) -> Secret {
        let text = value.as_str().unwrap_or_default();
        Zeroizing::new(
            (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect(),
        )
    }

    fn signer(identity: &PublicIdentity) -> SuccessionSigner {
        SuccessionSigner {
            signing_public_key: identity.signing_public_key.clone(),
            ml_dsa_public_key: identity.ml_dsa_public_key.clone(),
        }
    }

    /* The keys of `envelope` said to be of another version: what no client makes, and a link must not start from. */
    pub(crate) fn at_version(
        user_id: &str,
        root: &[u8],
        envelope: &IdentityEnvelope,
        version: u64,
    ) -> IdentityEnvelope {
        seal_seeds(root, user_id, version, &open_seeds(root, user_id, envelope).unwrap()).unwrap()
    }

    /* A version 2 identity at key version 3 and its upgrade, under one root. */
    fn upgraded() -> (Vec<u8>, IdentityEnvelope, IdentityUpgrade) {
        let root = random(32);
        let old = identity_create(user(), root.clone(), 3).unwrap();
        let next = identity_upgrade_v3(user(), root.clone(), old.clone()).unwrap();
        (root, old, next)
    }

    #[test]
    fn the_seeds_are_the_ones_a_third_implementation_makes() {
        let cases: Value =
            serde_json::from_str(include_str!("../../fixtures/identity-v3-seeds.json")).unwrap();
        for case in cases["upgrade"].as_array().unwrap() {
            let old = Seeds {
                encryption: unhex(&case["x25519"]),
                signing: unhex(&case["ed25519"]),
                kem: unhex(&case["mlKem768"]),
                ml_dsa: unhex(&case["mlDsa65"]),
            };
            let made = upgrade_seeds(case["userId"].as_str().unwrap(), &old).unwrap();
            assert_eq!(made.encryption, unhex(&case["made"]["x25519"]));
            assert_eq!(made.kem, unhex(&case["made"]["mlKem1024"]));
            assert_eq!(made.ml_dsa, unhex(&case["made"]["mlDsa87"]));
            assert_eq!(made.signing, old.signing, "the key that signed every file stays");
        }
        for case in cases["missing"].as_array().unwrap() {
            let held = unhex(&case["mlKem768"]);
            let (kem, ml_dsa) = missing_seeds(
                case["userId"].as_str().unwrap(),
                &unhex(&case["x25519"]),
                &unhex(&case["ed25519"]),
                &held,
            )
            .unwrap();
            assert_eq!(ml_dsa, unhex(&case["made"]["mlDsa65"]));
            assert_eq!(kem, if held.is_empty() { unhex(&case["made"]["mlKem768"]) } else { held });
        }
    }

    #[test]
    fn each_new_seed_rests_on_each_of_the_four_old_ones() {
        let halves = || [vec![1u8; 32], vec![2; 32], vec![3; 64], vec![4; 32]];
        let make = |[a, b, c, d]: [Vec<u8>; 4]| {
            let [encryption, signing, kem, ml_dsa] = [a, b, c, d].map(Zeroizing::new);
            upgrade_seeds(USER, &Seeds { encryption, signing, kem, ml_dsa })
        };
        let base = make(halves()).unwrap();
        for changed in 0..4 {
            let mut old = halves();
            *old[changed].last_mut().unwrap() ^= 1;
            let other = make(old).unwrap();
            assert_ne!(other.encryption, base.encryption, "{changed}");
            assert_ne!(other.kem, base.kem, "{changed}");
            assert_ne!(other.ml_dsa, base.ml_dsa, "{changed}");
        }
        // Halves of another length would shift one seed into the next.
        let mut short = halves();
        short[2].pop();
        assert!(make(short).is_err());
    }

    #[test]
    fn an_identity_opens_under_its_root_for_its_account_with_its_own_halves_alone() {
        let (root, old, IdentityUpgrade { identity, .. }) = upgraded();
        let open = |envelope: IdentityEnvelope| identity_open_v3(user(), root.clone(), envelope);
        let keys = open(identity.clone()).unwrap();
        assert_eq!((keys.identity_version, keys.key_version), (3, 4));
        assert_eq!(keys.signing_public_key, old.signing_public_key);
        assert!(identity_open_v3(user(), random(32), identity.clone()).is_err());
        assert!(identity_open_v3("someone-else".into(), root.clone(), identity.clone()).is_err());

        let other = identity_create_v3(user(), root.clone(), 4).unwrap();
        let base = || identity.clone();
        let o = || other.clone();
        for changed in [
            IdentityEnvelope {
                encryption_public_key: o().encryption_public_key,
                encryption_private_key_nonce: o().encryption_private_key_nonce,
                encrypted_encryption_private_key: o().encrypted_encryption_private_key,
                ..base()
            },
            IdentityEnvelope {
                signing_public_key: o().signing_public_key,
                signing_seed_nonce: o().signing_seed_nonce,
                encrypted_signing_seed: o().encrypted_signing_seed,
                ..base()
            },
            IdentityEnvelope { kem: o().kem, ..base() },
            IdentityEnvelope { ml_dsa: o().ml_dsa, ..base() },
            IdentityEnvelope { key_version: 5, ..base() },
            IdentityEnvelope { keys_signature: o().keys_signature, ..base() },
            IdentityEnvelope { keys_signature: Some(String::new()), ..base() },
            IdentityEnvelope { keys_signature: None, ..base() },
            // The keys are the ones signed for, but this private half is not theirs.
            IdentityEnvelope {
                kem: Some(IdentityKem { public_key: base().kem.unwrap().public_key, ..o().kem.unwrap() }),
                ..base()
            },
        ] {
            assert!(open(changed).is_err());
        }
    }

    #[test]
    fn neither_version_s_functions_take_the_other_s_identity() {
        let (root, old, IdentityUpgrade { identity, .. }) = upgraded();
        assert!(identity_open(user(), root.clone(), identity.clone()).is_err());
        assert!(identity_rewrap(user(), root.clone(), random(32), identity.clone()).is_err());
        assert!(identity_succeed(user(), root.clone(), identity.clone()).is_err());
        assert!(public_identity(identity.clone()).is_err());
        assert!(public_identity_v3(old.clone()).is_err());
        assert!(identity_upgrade_v3(user(), root.clone(), identity.clone()).is_err());
        assert!(identity_open_v3(user(), root.clone(), old.clone()).is_err());
        assert!(identity_replace_v3(user(), root.clone(), old.clone()).is_err());
        // Nor when the envelope says it is the other version.
        assert!(identity_open(user(), root.clone(), IdentityEnvelope { version: 2, ..identity }).is_err());
        assert!(identity_open_v3(user(), root, IdentityEnvelope { version: 3, ..old }).is_err());
    }

    #[test]
    fn an_account_s_own_identities_open_move_and_are_replaced_in_the_version_they_have() {
        let private = |keys: &IdentityKeys| {
            [&keys.encryption_private_key, &keys.signing_seed, &keys.kem_seed, &keys.ml_dsa_seed]
                .map(|secret| secret.to_vec())
        };
        let (root, old, next) = upgraded();
        let new_root = random(32);
        for envelope in [old.clone(), next.identity.clone()] {
            let opened = own_identity_open(user(), root.clone(), envelope.clone()).unwrap();
            let moved =
                own_identity_rewrap(user(), root.clone(), new_root.clone(), envelope.clone()).unwrap();
            // The same private keys, version and statement, under the new root only.
            let same = own_identity_open(user(), new_root.clone(), moved.clone()).unwrap();
            assert_eq!(private(&same), private(&opened));
            assert_eq!((moved.version, &moved.keys_signature), (envelope.version, &envelope.keys_signature));
            assert!(own_identity_open(user(), root.clone(), moved).is_err());
            // Used only once its keys statement holds.
            let mut other = envelope.clone();
            other.keys_signature = if envelope.version == 2 {
                next.identity.keys_signature.clone()
            } else {
                old.keys_signature.clone()
            };
            assert!(own_identity_open(user(), root.clone(), other).is_err());
        }
        let from_v2 = own_identity_succeed(user(), root.clone(), old.clone()).unwrap();
        assert_eq!((from_v2.identity.version, from_v2.identity.key_version), (2, 4));
        assert!(from_v2.consent.is_some());
        let current = next.identity;
        let from_v3 = own_identity_succeed(user(), root, current.clone()).unwrap();
        assert_eq!((from_v3.identity.version, from_v3.identity.key_version), (3, current.key_version + 1));
        assert_eq!(from_v3.consent, None);
        let (was, is) = (public_v3(&current).unwrap(), public_v3(&from_v3.identity).unwrap());
        let link = ReplacementLink {
            old_key_version: was.key_version,
            new_key_version: is.key_version,
            old_encryption_public_key: was.encryption_public_key.clone(),
            old_signing_public_key: was.signing_public_key.clone(),
            old_ml_dsa_public_key: was.ml_dsa_public_key.clone(),
            new_encryption_public_key: is.encryption_public_key,
            new_signing_public_key: is.signing_public_key,
            new_ml_dsa_public_key: is.ml_dsa_public_key,
            new_kem_public_key: is.kem_public_key,
            signature: from_v3.signature,
        };
        assert!(replacement_verify(user(), link, signer(&was)));
    }

    #[test]
    fn a_new_root_keeps_the_keys_the_version_and_the_signature() {
        let (root, _, IdentityUpgrade { identity, .. }) = upgraded();
        let next = random(32);
        let moved = identity_rewrap_v3(user(), root.clone(), next.clone(), identity.clone()).unwrap();
        assert_eq!(public_v3(&moved).unwrap(), public_v3(&identity).unwrap());
        assert_ne!(moved.wrapping_salt, identity.wrapping_salt);
        identity_open_v3(user(), next, moved.clone()).unwrap();
        assert!(identity_open_v3(user(), root, moved).is_err());
    }

    #[test]
    fn a_seed_that_does_not_open_again_is_never_handed_out() {
        let root = random(32);
        let old = identity_create(user(), root.clone(), 1).unwrap();
        MISWRAP.with(|miswrap| miswrap.set(true));
        assert!(identity_create_v3(user(), root.clone(), 1).is_err());
        assert!(identity_upgrade_v3(user(), root.clone(), old.clone()).is_err());
        MISWRAP.with(|miswrap| miswrap.set(false));
        identity_upgrade_v3(user(), root, old).unwrap();
    }

    #[test]
    fn two_devices_make_one_upgrade_and_a_recovery_makes_it_again() {
        let (root, old, first) = upgraded();
        let second = identity_upgrade_v3(USER.to_uppercase(), root.clone(), old.clone()).unwrap();
        assert!(same_upgrade(&first.link, &second.link));
        assert_ne!(first.link.signature, second.link.signature);
        let next = random(32);
        let moved = identity_rewrap(user(), root.clone(), next.clone(), old.clone()).unwrap();
        assert!(same_upgrade(&identity_upgrade_v3(user(), next, moved).unwrap().link, &first.link));
        // Another key is another upgrade.
        let changed = UpgradeLink { new_kem_public_key: "AA".into(), ..second.link };
        assert!(!same_upgrade(&first.link, &changed));
        // Not from an identity whose keys aren't its own.
        let other = identity_create(user(), root.clone(), 3).unwrap();
        assert!(identity_upgrade_v3(user(), root, IdentityEnvelope { kem: other.kem, ..old }).is_err());
    }

    /* What each broken scheme or stolen key would buy: a link holds only with all three signatures. */
    #[test]
    fn an_upgrade_needs_the_old_ed25519_key_the_old_ml_dsa_key_and_the_new_one() {
        let (root, old, IdentityUpgrade { link, .. }) = upgraded();
        let mine = identity_open(user(), root.clone(), old.clone()).unwrap();
        let trusted = signer(&public_identity(old).unwrap());
        assert!(upgrade_verify(user(), link.clone(), trusted.clone()));
        assert!(!upgrade_verify("someone-else".into(), link.clone(), trusted.clone()));
        // The attacker's own X25519 and lattice keys, beside the pinned Ed25519 key.
        let attacker = identity_create_v3(user(), root.clone(), 4).unwrap();
        let theirs = identity_open_v3(user(), root, attacker).unwrap();
        let link = UpgradeLink {
            new_encryption_public_key: theirs.encryption_public_key.clone(),
            new_ml_dsa_public_key: theirs.ml_dsa_public_key.clone().unwrap(),
            new_kem_public_key: theirs.kem_public_key.clone().unwrap(),
            ..link
        };
        let message = upgrade_statement(user(), link.clone()).unwrap();
        let holds = |ed: &[u8], before: (&[u8], &[u8]), after: (&[u8], &[u8])| {
            let mut signature = sign(ed, &message).unwrap();
            signature.extend(ml_dsa_sign(before.0, &message, before.1).unwrap());
            signature.extend(ml_dsa_87_sign(after.0, &message, after.1).unwrap());
            upgrade_verify(
                user(),
                UpgradeLink { signature: encode(&signature), ..link.clone() },
                trusted.clone(),
            )
        };
        let (ed, before, after) = (&*mine.signing_seed, &*mine.ml_dsa_seed, &*theirs.ml_dsa_seed);
        let stray = random(32);
        // Only with both of the person's old secret keys: as with any key replacement today.
        assert!(holds(ed, (before, V1), (after, V3)));
        assert!(!holds(&theirs.signing_seed, (before, V1), (after, V3)));
        assert!(!holds(ed, (&stray, V1), (after, V3)));
        assert!(!holds(ed, (before, V3), (after, V3)));
        assert!(!holds(ed, (before, V1), (&stray, V3)));
        assert!(!holds(ed, (before, V1), (after, V1)));
    }

    /* Links the person's own keys sign, but which name somebody else's as the old ones. */
    #[test]
    fn a_link_names_the_keys_it_starts_from() {
        let (root, old, IdentityUpgrade { identity, link }) = upgraded();
        let was = public_identity(old.clone()).unwrap();
        let other = public_identity(identity_create(user(), root.clone(), 3).unwrap()).unwrap();
        let mine = identity_open(user(), root.clone(), old).unwrap();
        let new = identity_open_v3(user(), root.clone(), identity.clone()).unwrap();
        let signed = |link: UpgradeLink| {
            let message = upgrade_statement(user(), link.clone()).unwrap();
            let signature =
                sign_upgrade(&mine.signing_seed, &mine.ml_dsa_seed, &new.ml_dsa_seed, &message).unwrap();
            UpgradeLink { signature: encode(&signature), ..link }
        };
        assert!(upgrade_verify(user(), signed(link.clone()), signer(&was)));
        for changed in [
            UpgradeLink { signing_public_key: other.signing_public_key.clone(), ..link.clone() },
            UpgradeLink { old_ml_dsa_public_key: other.ml_dsa_public_key.clone(), ..link.clone() },
        ] {
            assert!(!upgrade_verify(user(), signed(changed), signer(&was)));
        }

        // The X25519 key signs nothing, so the walk itself holds a link to the one before it.
        let next = identity_replace_v3(user(), root, identity.clone()).unwrap();
        let is = public_v3(&next.identity).unwrap();
        let pin = PinnedKeys {
            key_version: Some(3),
            encryption_public_key: was.encryption_public_key.clone(),
            signing_public_key: was.signing_public_key.clone(),
            ml_dsa_public_key_hash: crate::trust::contacts::key_digest(
                decode("key", &was.ml_dsa_public_key, None).unwrap().to_vec(),
            ),
        };
        let follow = |upgrade: UpgradeLink| {
            follow_identity_links(
                user(),
                pin.clone(),
                served(&is),
                vec![IdentityLink::Upgrade(upgrade), IdentityLink::Replacement(next.link.clone())],
            )
        };
        assert_eq!(follow(link.clone()), Some(FollowedLinks { replaced: true }));
        let elsewhere = UpgradeLink { new_encryption_public_key: other.encryption_public_key, ..link };
        assert_eq!(follow(signed(elsewhere)), None);
    }

    #[test]
    fn a_half_that_makes_another_key_than_it_is_kept_for_is_refused() {
        let (root, salt) = (random(32), random(32));
        let named = encode(&derived_public_key(ML_DSA_87_PURPOSE, &random(32)).unwrap());
        let (nonce, encrypted) =
            wrap_half(&root, &salt, USER, 1, ML_DSA_87_PURPOSE, &random(32), &named).unwrap();
        let wrapped = Wrapped { public_key: &named, nonce: &nonce, encrypted: &encrypted };
        assert!(open_half(&root, &salt, USER, 1, ML_DSA_87_PURPOSE, wrapped).is_err());
    }

    #[test]
    fn a_statement_is_refused_a_key_version_that_is_not_the_next() {
        let (_, _, IdentityUpgrade { link, .. }) = upgraded();
        for (old, new) in [(3, 3), (3, 5), (0, 1), (MAX_SAFE_INTEGER, MAX_SAFE_INTEGER + 1), (u64::MAX, 0)] {
            let link = UpgradeLink { old_key_version: old, new_key_version: new, ..link.clone() };
            assert!(upgrade_statement(user(), link).is_err(), "{old} to {new}");
        }
    }

    #[test]
    fn a_replacement_needs_both_identities_each_in_its_place() {
        let (root, _, IdentityUpgrade { identity, .. }) = upgraded();
        let trusted = signer(&public_v3(&identity).unwrap());
        let next = identity_replace_v3(user(), root.clone(), identity.clone()).unwrap();
        assert_eq!(next.identity.key_version, identity.key_version + 1);
        assert_ne!(next.identity.signing_public_key, identity.signing_public_key);
        assert!(replacement_verify(user(), next.link.clone(), trusted.clone()));
        assert!(!replacement_verify("someone-else".into(), next.link.clone(), trusted.clone()));
        let again = identity_replace_v3(user(), root, identity).unwrap();
        assert_ne!(again.link.new_kem_public_key, next.link.new_kem_public_key, "fresh every time");
        let signature = decode("signature", &next.link.signature, None).unwrap().to_vec();
        let (old, new) = signature.split_at(IDENTITY_3_SIGNATURE);
        for parts in [[old, old], [new, new], [new, old], [old, &[]]] {
            let link = ReplacementLink { signature: encode(&parts.concat()), ..next.link.clone() };
            assert!(!replacement_verify(user(), link, trusted.clone()));
        }
    }

    #[test]
    fn a_version_1_identity_is_completed_the_same_on_every_device() {
        let (root, old, _) = upgraded();
        for with_kem in [true, false] {
            let before = IdentityEnvelope {
                version: 1,
                kem: old.kem.clone().filter(|_| with_kem),
                ml_dsa: None,
                keys_signature: None,
                ..old.clone()
            };
            // It has to be completed first.
            let early = identity_upgrade_v3(user(), root.clone(), before.clone()).unwrap_err();
            assert_eq!(early.to_string(), "Unsupported identity envelope.");
            let complete = || identity_complete(user(), root.clone(), before.clone()).unwrap();
            let (one, two) = (complete(), complete());
            assert_eq!(one.kem.clone().unwrap().public_key, two.kem.clone().unwrap().public_key);
            assert_eq!(one.kem.clone().unwrap().public_key == old.kem.clone().unwrap().public_key, with_kem);
            let upgrade = |envelope| identity_upgrade_v3(user(), root.clone(), envelope).unwrap().link;
            let link = upgrade(one);
            assert!(same_upgrade(&link, &upgrade(two)));
            // Which today's random upgrade doesn't give.
            let today = identity_upgrade(user(), root.clone(), before).unwrap();
            assert!(!same_upgrade(&link, &upgrade(today)));
        }
        assert!(identity_complete(user(), root, old).is_err());
    }
}
