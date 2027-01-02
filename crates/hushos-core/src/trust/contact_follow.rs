//! A contact's pin moved on to the keys they have now
//! (docs/identity-v3-design.md 2): along the links that lead there, whichever
//! kind they are, noting on the way what they signed with before. The apps
//! hold the pin's other fields and say when to follow: an upgrade's own link
//! on sight, any other only on the person's act. The web's twins are
//! packages/drive's `keysPassedThrough` and `pinAfterSuccession` and
//! packages/crypto's `keysAt` and `withReplacedKeys`.

use crate::account::identity::{PinnedKeys, PublicIdentity, ServedKeys, SuccessionLink};
use crate::account::identity_v3::{
    chain_start, follow_identity_links, IdentityLink, ReplacementLink, UpgradeLink,
};
use crate::primitives::bytes::decode;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::identity_signatures::verify_served_identity;
use crate::primitives::signatures::MAX_SAFE_INTEGER;
use crate::trust::contacts::{digest_base64url, key_digest, pin_trust, PinKeys, PinTrust};
use crate::trust::first_seen::{compare_pin, pin_of_served, PinComparison, ServedContactKeys};
use crate::trust::only_version2::{only_version2_along, only_version2_with};
use serde_json::Value;

/// An identity somebody had before the one a pin holds (`replacedKeys` in the
/// settings): the two keys they signed with, by the key version they had them
/// under, the ML-DSA key by its hex digest.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedKeys {
    pub key_version: u64,
    pub signing_public_key: String,
    pub ml_dsa_public_key_hash: String,
}

/// A pin that followed its person ([`contact_follow`]).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FollowedContact {
    /// The served keys, verified or first-seen as the pin was.
    pub pin: PinKeys,
    /// Whether they replaced their keys on the way (`keysReplacedAt`). An
    /// upgrade alone (`keysUpgradedAt`) is told to nobody.
    pub replaced: bool,
    pub previous_signing_keys: Vec<String>,
    pub replaced_keys: Vec<ReplacedKeys>,
}

/// The keys somebody signed with under one key version ([`contact_keys_at`]).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct KeysAt {
    pub signing_public_key: String,
    /// base64url, as a member list and a signed record name it.
    pub ml_dsa_public_key_digest: String,
}

/* The noted identities with `more` after them, each once. */
fn noted(mut held: Vec<ReplacedKeys>, more: impl IntoIterator<Item = ReplacedKeys>) -> Vec<ReplacedKeys> {
    for one in more {
        let is_same = |at: &ReplacedKeys| {
            at.key_version == one.key_version && at.ml_dsa_public_key_hash == one.ml_dsa_public_key_hash
        };
        if !held.iter().any(is_same) {
            held.push(one);
        }
    }
    held
}

/// `held` with the identity `left` holds noted after it, for a pin that moves
/// off it with no chain (Continue). One without its version or its ML-DSA key
/// is not noted: nothing could be looked up by it.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn replaced_keys_with(held: Vec<ReplacedKeys>, left: PinKeys) -> Vec<ReplacedKeys> {
    let left = left.key_version.zip(left.ml_dsa_public_key_hash).map(|(key_version, digest)| ReplacedKeys {
        key_version,
        signing_public_key: left.signing_public_key,
        ml_dsa_public_key_hash: digest,
    });
    noted(held, left)
}

/// The pin of somebody whose keys changed, over the keys served now: only
/// where [`compare_pin`] says `Succession` and `links` lead there from the
/// pin's own keys ([`follow_identity_links`]). A first-seen pin stays
/// first-seen. None is the changed-key warning, or, for an upgrade's link
/// alone, a chain that is still to be asked for.
///
/// `previous_signing_keys` and `replaced_keys` are the pin's; the answer's are
/// those and every identity the chain passed through. The pin's own is kept
/// whatever the links say, and the key served now is never a previous one. The
/// answer's pin notes the keys the chain shows never signed version 1 beside
/// those the pin noted.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn contact_follow(
    user_id: String,
    pin: PinKeys,
    previous_signing_keys: Vec<String>,
    replaced_keys: Vec<ReplacedKeys>,
    served: ServedKeys,
    links: Vec<IdentityLink>,
) -> Option<FollowedContact> {
    let now = ServedContactKeys {
        key_version: served.key_version,
        encryption_public_key: served.encryption_public_key.clone(),
        signing_public_key: served.signing_public_key.clone(),
        ml_dsa_public_key: Some(served.ml_dsa_public_key.clone()),
        kem_public_key: Some(served.kem_public_key.clone()),
    };
    if compare_pin(pin.clone(), now) != PinComparison::Succession {
        return None;
    }
    let pinned = PinnedKeys {
        key_version: pin.key_version,
        encryption_public_key: pin.encryption_public_key.clone(),
        signing_public_key: pin.signing_public_key.clone(),
        ml_dsa_public_key_hash: pin.ml_dsa_public_key_hash.clone()?,
    };
    // The same start as the chain that is checked, so a decoy served in front of it notes nothing.
    let passed: Vec<ReplacedKeys> = links[chain_start(&links, &pinned)?..]
        .iter()
        .map(|link| {
            let [old, _] = link.ends();
            Some(ReplacedKeys {
                key_version: old.key_version,
                signing_public_key: old.signing.to_string(),
                ml_dsa_public_key_hash: key_digest(decode("mlDsaPublicKey", old.ml_dsa, None).ok()?),
            })
        })
        .collect::<Option<_>>()?;
    let signing = served.signing_public_key.clone();
    let shown = only_version2_along(pin.clone(), links.clone());
    let next = pin_of_served(served.clone(), pin_trust(pin.clone()) == PinTrust::Verified).ok()?;
    let followed = follow_identity_links(user_id, pinned, served, links)?;
    let mut previous: Vec<String> = Vec::new();
    let own = std::iter::once(pin.signing_public_key.clone());
    let passed_keys = passed.iter().map(|one| one.signing_public_key.clone());
    for key in previous_signing_keys.into_iter().chain(own).chain(passed_keys) {
        if key != signing && !previous.contains(&key) {
            previous.push(key);
        }
    }
    let only_version2 = only_version2_with(pin.only_version2.clone(), shown);
    Some(FollowedContact {
        pin: PinKeys { only_version2, ..next },
        replaced: followed.replaced,
        previous_signing_keys: previous,
        replaced_keys: noted(replaced_keys_with(replaced_keys, pin), passed),
    })
}

/// The keys somebody signed with under exactly `key_version`, as a pin knows
/// them. None is "not known" and no verdict: the version may be from before
/// the pin was made, from a change another app followed without noting it, or
/// newer than what this device has followed. Two identities under one version,
/// which somebody who started over has, is not knowing either. A signature that
/// fails under these keys may still be an earlier identity's, for the same
/// reasons: look at the pin's previous signing keys before blaming.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn contact_keys_at(pin: PinKeys, replaced_keys: Vec<ReplacedKeys>, key_version: u64) -> Option<KeysAt> {
    let own = ReplacedKeys {
        key_version: pin.key_version.unwrap_or_default(),
        signing_public_key: pin.signing_public_key,
        ml_dsa_public_key_hash: pin.ml_dsa_public_key_hash.unwrap_or_default(),
    };
    let mut found = std::iter::once(own)
        .chain(replaced_keys)
        .filter(|one| one.key_version == key_version && key_version > 0);
    let one = found.next()?;
    if found.next().is_some() || decode("signing key", &one.signing_public_key, Some(32)).is_err() {
        return None;
    }
    Some(KeysAt {
        ml_dsa_public_key_digest: digest_base64url(one.ml_dsa_public_key_hash).ok()?,
        signing_public_key: one.signing_public_key,
    })
}

/// Whether a served identity's keys belong together: the keys statement of the
/// version its ML-DSA key has, under both signing keys. The only kind of
/// identity a pin is made of, and by itself no reason to trust anyone. One the
/// server calls version 1, or gives no version, holds for nobody, all four keys
/// beside it or not.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn served_identity_verify(
    user_id: String,
    identity: PublicIdentity,
    identity_version: Option<i64>,
) -> bool {
    identity_version.unwrap_or(1) >= 2 && verify_served_identity(&user_id, &identity)
}

/// What an upgrade's link doesn't name of the identity it replaced: its
/// ML-KEM key, and the statement those keys were published with.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct UpgradedFrom {
    pub kem_public_key: String,
    pub keys_signature: String,
}

/// The same reply's word of what their upgrade replaced (`replaced`, beside
/// that link), which [`crate::AreaLedger::entry_before_upgrade`] checks. None
/// where nothing says so.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn upgraded_from_read(json: String) -> Option<UpgradedFrom> {
    let read: Vec<Value> = serde_json::from_str(&json).ok()?;
    let link = read.iter().find(|link| link.get("kind").and_then(Value::as_str) == Some("upgrade"))?;
    let text = |name: &str| link.get("replaced")?.get(name)?.as_str().map(str::to_string);
    Some(UpgradedFrom { kem_public_key: text("kemPublicKey")?, keys_signature: text("keysSignature")? })
}

/// The links in a reply of the server's, a JSON array, read once for every
/// app. One without a `kind` is the succession it has always been. A kind this
/// core doesn't know, or a link with a field missing, refuses them all: a
/// chain is never followed around a link that can't be read.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn identity_links_read(json: String) -> CoreResult<Vec<IdentityLink>> {
    let invalid = || input("Invalid identity links.");
    let read: Vec<Value> = serde_json::from_str(&json).map_err(|_| invalid())?;
    let link = |value: &Value| -> Option<IdentityLink> {
        let text = |name: &str| value.get(name)?.as_str().map(str::to_string);
        let version = |name: &str| value.get(name)?.as_u64().filter(|n| *n <= MAX_SAFE_INTEGER);
        let kind = match value.get("kind") {
            None => "succession",
            Some(kind) => kind.as_str()?,
        };
        Some(match kind {
            "succession" => IdentityLink::Succession(SuccessionLink {
                old_key_version: version("oldKeyVersion")?,
                new_key_version: version("newKeyVersion")?,
                old_encryption_public_key: text("oldEncryptionPublicKey")?,
                old_signing_public_key: text("oldSigningPublicKey")?,
                old_ml_dsa_public_key: text("oldMlDsaPublicKey")?,
                new_encryption_public_key: text("newEncryptionPublicKey")?,
                new_signing_public_key: text("newSigningPublicKey")?,
                new_ml_dsa_public_key: text("newMlDsaPublicKey")?,
                new_kem_public_key: text("newKemPublicKey")?,
                signature: text("signature")?,
                consent: text("consent"),
            }),
            "upgrade" => IdentityLink::Upgrade(UpgradeLink {
                old_key_version: version("oldKeyVersion")?,
                new_key_version: version("newKeyVersion")?,
                signing_public_key: text("signingPublicKey")?,
                old_encryption_public_key: text("oldEncryptionPublicKey")?,
                old_ml_dsa_public_key: text("oldMlDsaPublicKey")?,
                new_encryption_public_key: text("newEncryptionPublicKey")?,
                new_ml_dsa_public_key: text("newMlDsaPublicKey")?,
                new_kem_public_key: text("newKemPublicKey")?,
                signature: text("signature")?,
            }),
            "replacement" => IdentityLink::Replacement(ReplacementLink {
                old_key_version: version("oldKeyVersion")?,
                new_key_version: version("newKeyVersion")?,
                old_encryption_public_key: text("oldEncryptionPublicKey")?,
                old_signing_public_key: text("oldSigningPublicKey")?,
                old_ml_dsa_public_key: text("oldMlDsaPublicKey")?,
                new_encryption_public_key: text("newEncryptionPublicKey")?,
                new_signing_public_key: text("newSigningPublicKey")?,
                new_ml_dsa_public_key: text("newMlDsaPublicKey")?,
                new_kem_public_key: text("newKemPublicKey")?,
                signature: text("signature")?,
            }),
            _ => return None,
        })
    };
    read.iter().map(link).collect::<Option<_>>().ok_or_else(invalid)
}
