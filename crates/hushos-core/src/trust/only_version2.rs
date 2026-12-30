//! The signing keys of a contact that never signed version 1
//! (docs/identity-v3-design.md 4), as a pin and a device's guard note them
//! (`onlyVersion2` in the settings). A note is only ever added to: it is true
//! of a key for good, whoever noted it and whatever the pin moves on to. The
//! web's twins are `onlyVersion2Keys`, `withOnlyVersion2` and
//! `allOnlyVersion2` in packages/crypto's `pins.ts` and `onlyVersion2Along` in
//! packages/drive's `trust.ts`; `fixtures/pin-cases.json` holds them together.

use crate::account::identity::PinnedKeys;
use crate::account::identity_v3::{chain_start, End, IdentityLink};
use crate::primitives::bytes::decode;
use crate::primitives::sizes::ML_DSA_87;
use crate::trust::contacts::PinKeys;

/// The most such keys one person is noted with, as many as a chain has links.
/// One past it isn't noted, and what is signed under it in version 1 reads as
/// it does for a key nobody noted. No note goes for a newer one.
pub const ONLY_VERSION_2_MAX: usize = 64;

/// One identity of somebody, by the two keys they sign with. `ml_dsa_public_key`
/// none where the key itself isn't here, or it had none.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SigningIdentity {
    pub key_version: u64,
    pub signing_public_key: String,
    pub ml_dsa_public_key: Option<String>,
}

impl From<&End<'_>> for SigningIdentity {
    fn from(end: &End<'_>) -> SigningIdentity {
        SigningIdentity {
            key_version: end.key_version,
            signing_public_key: end.signing.to_string(),
            ml_dsa_public_key: Some(end.ml_dsa.to_string()),
        }
    }
}

/// The Ed25519 keys among these identities of one person that never signed
/// version 1: their first keys, made for a version 3 identity, and those made
/// to replace a version 3 identity's. An upgrade keeps the Ed25519 key it had
/// and is always a later version, so such a key may have signed version 1
/// before it. Only for identities whose keys statement holds, or that a
/// followed chain passed through: a server could claim the rest.
pub fn only_version2_keys(identities: &[SigningIdentity]) -> Vec<String> {
    let is_larger = |one: &&SigningIdentity| {
        let key = one.ml_dsa_public_key.as_deref().unwrap_or_default();
        decode("mlDsaPublicKey", key, Some(ML_DSA_87.public_key)).is_ok()
    };
    let larger: Vec<_> = identities.iter().filter(is_larger).collect();
    let replaced_one = |one: &SigningIdentity| {
        larger.iter().any(|before| {
            Some(before.key_version) == one.key_version.checked_sub(1)
                && before.signing_public_key != one.signing_public_key
        })
    };
    larger
        .iter()
        .filter(|one| one.key_version == 1 || replaced_one(one))
        .map(|one| one.signing_public_key.clone())
        .collect()
}

/* Those of the lists that are keys, each once. */
fn all(lists: impl IntoIterator<Item = Vec<String>>) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for key in lists.into_iter().flatten() {
        if !all.contains(&key) && decode("signing key", &key, Some(32)).is_ok() {
            all.push(key);
        }
    }
    all
}

/// The keys noted for a person with `more` after them, each once, as a pin and
/// a guard entry store them ([`ONLY_VERSION_2_MAX`]). What two devices noted is
/// joined, so a save never takes a note away. What is no key is left out.
///
/// ```
/// use hushos_core::*;
/// let (one, other) = (base64url_encode(vec![1; 32]), base64url_encode(vec![2; 32]));
/// let joined = only_version2_with(vec![one.clone()], vec![other.clone(), one.clone(), "no key".into()]);
/// assert_eq!(joined, [one, other]);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn only_version2_with(held: Vec<String>, more: Vec<String>) -> Vec<String> {
    let mut all = all([held, more]);
    all.truncate(ONLY_VERSION_2_MAX);
    all
}

/// All that any of these lists notes (a pin's, its guard entry's), as
/// [`crate::TrustedKeys`] takes them: the room there is to store them drops
/// none here.
///
/// ```
/// use hushos_core::*;
/// assert_eq!(only_version2_noted(vec![vec![base64url_encode(vec![1; 32])], vec![]]), [vec![1; 32]]);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn only_version2_noted(lists: Vec<Vec<String>>) -> Vec<Vec<u8>> {
    all(lists).iter().filter_map(|key| decode("signing key", key, Some(32)).ok()).collect()
}

/// Those a chain that held shows, from the keys of `pin` on: for an entry of
/// this device's guard that followed the settings ([`crate::GuardVerdict`]'s
/// `Follows`), to be joined with the pin's own notes before
/// [`crate::guard_entry_next`]. Only for a chain that held;
/// [`crate::contact_follow`] notes its own.
///
/// ```
/// use hushos_core::*;
/// let keys = |n: u8| base64url_encode(vec![n; 32]);
/// let pin = PinKeys {
///     key_version: Some(1), encryption_public_key: keys(1), signing_public_key: keys(2),
///     ml_dsa_public_key_hash: None, kem_public_key_hash: None, fingerprint: String::new(), only_version2: vec![],
/// };
/// // No link starts at these keys.
/// assert!(only_version2_along(pin, vec![]).is_empty());
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn only_version2_along(pin: PinKeys, links: Vec<IdentityLink>) -> Vec<String> {
    let pinned = PinnedKeys {
        key_version: pin.key_version,
        encryption_public_key: pin.encryption_public_key,
        signing_public_key: pin.signing_public_key,
        ml_dsa_public_key_hash: pin.ml_dsa_public_key_hash.unwrap_or_default(),
    };
    // The same start as the chain that was checked, so a decoy served in front of it shows nothing.
    let Some(start) = chain_start(&links, &pinned) else { return Vec::new() };
    let mut ends = links[start..].iter().map(IdentityLink::ends);
    let mut passed: Vec<SigningIdentity> = ends.clone().map(|[old, _]| SigningIdentity::from(&old)).collect();
    passed.extend(ends.next_back().map(|[_, next]| SigningIdentity::from(&next)));
    only_version2_keys(&passed)
}
