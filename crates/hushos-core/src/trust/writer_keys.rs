//! The pairs of keys a contact signs version 2 statements with
//! (docs/identity-v3-design.md 4), twin of the web's `writer-keys.ts`. A pin
//! holds an ML-DSA key by its digest alone, so the key itself comes from the
//! server, which decides nothing by that: a key counts only where its digest
//! is the pin's, or where a link signed by the pin's keys leads to it or comes
//! from it. `fixtures/version-two-cases.json` holds the two together.

use crate::account::identity_v3::{End, IdentityLink};
use crate::drive::signed_records::{TrustedWriter, WriterKeys};
use crate::groups::succession_path::MAX_SUCCESSION_LINKS;
use crate::primitives::bytes::decode;
use crate::primitives::signature_batch::RecordWriter;
use crate::primitives::signatures::digest;
use crate::primitives::sizes::ML_DSA_87;
use crate::trust::contact_follow::{contact_keys_at, ReplacedKeys};
use crate::trust::contacts::{key_digest, PinKeys};
use crate::trust::only_version2::{only_version2_keys, only_version2_noted, SigningIdentity};
use std::collections::HashMap;

/// A contact's pin as what they signed is checked with it: its keys, and the
/// identities it noted before them (`replacedKeys`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SignerPin {
    pub keys: PinKeys,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    #[serde(default)]
    pub replaced_keys: Vec<ReplacedKeys>,
}

/*
 * One of a person's identities as a reader knows it. `claimed`: its key version is what others say of them, and no word
 * of their own.
 */
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KnownIdentity {
    pub(crate) keys: SigningIdentity,
    pub(crate) claimed: bool,
}

/* All of them, each under its own key version, whichever version of statement it signs. */
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PersonKeys {
    pub(crate) current: KnownIdentity,
    pub(crate) retired: Vec<KnownIdentity>,
}

/* An ML-DSA-87 key, the only kind that signs version 2; none for another one, or what is no key. */
pub(crate) fn larger_key(key: &str) -> Option<Vec<u8>> {
    decode("mlDsaPublicKey", key, Some(ML_DSA_87.public_key)).ok()
}

/// The pairs of keys a contact signs version 2 with, as far as a reader can
/// tell. `current` none: the pin's present keys sign version 1 alone, or the
/// server didn't bring the ML-DSA key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignerPairs {
    pub current: Option<SigningIdentity>,
    pub retired: Vec<SigningIdentity>,
}

/// The pairs `pin`, the ML-DSA key served now and the served links tell of a
/// contact:
/// - the pin's own identities, the present and the replaced ones, each under
///   the version the pin has it by;
/// - the identity the pin's keys were upgraded to, before the pin has followed:
///   a link both identities signed;
/// - those before the present one that the pin never knew, along replacements
///   that lead to it.
///
/// A pair the pin can't place, or the server didn't bring, is left out: what
/// names it is unchecked, and nobody's fault. A link that leads anywhere else
/// changes nothing, for reading never moves a pin, up or down.
pub fn signer_pairs(
    user_id: String,
    pin: SignerPin,
    ml_dsa_public_key: Option<String>,
    links: Vec<IdentityLink>,
) -> SignerPairs {
    pairs_of(&user_id, &pin, ml_dsa_public_key.as_deref(), &links)
}

fn pairs_of(
    user_id: &str,
    pin: &SignerPin,
    ml_dsa_public_key: Option<&str>,
    links: &[IdentityLink],
) -> SignerPairs {
    let links = if links.len() <= MAX_SUCCESSION_LINKS { links } else { &[] };
    let ends = |link: &IdentityLink| link.ends().map(|end| end.ml_dsa.to_string());
    let brought = ml_dsa_public_key.map(str::to_string).into_iter().chain(links.iter().flat_map(ends));
    let by_digest: HashMap<String, String> =
        brought.filter_map(|key| Some((digest(&larger_key(&key)?), key))).collect();
    // The pair the pin has under a version; none where it can't say, or the key isn't here.
    let pinned_at = |key_version: u64| {
        let keys = contact_keys_at(pin.keys.clone(), pin.replaced_keys.clone(), key_version)?;
        Some(SigningIdentity {
            key_version,
            signing_public_key: keys.signing_public_key,
            ml_dsa_public_key: Some(by_digest.get(&keys.ml_dsa_public_key_digest)?.clone()),
        })
    };
    let current = pin.keys.key_version.and_then(pinned_at).or_else(|| upgrade_of(user_id, &pin.keys, links));
    let mut known: Vec<u64> = Vec::new();
    for one in &pin.replaced_keys {
        if !known.contains(&one.key_version) {
            known.push(one.key_version);
        }
    }
    let present = current.as_ref().map(|at| at.key_version);
    let mut retired: Vec<_> =
        known.iter().filter(|version| Some(**version) != present).filter_map(|at| pinned_at(*at)).collect();
    let mut at = current.clone();
    while let Some(after) = at {
        at = links.iter().find_map(|link| {
            let [old, next] = link.ends();
            let leads_here = matches!(link, IdentityLink::Replacement(_))
                && SigningIdentity::from(&next) == after
                && old.key_version < after.key_version
                && link.verify(user_id, old.signing, old.ml_dsa);
            leads_here.then(|| SigningIdentity::from(&old))
        });
        // What the pin has under a version stands, whatever a link says of it.
        retired.extend(at.iter().filter(|one| !known.contains(&one.key_version)).cloned());
    }
    SignerPairs { current, retired }
}

/* The one identity the pin's keys were upgraded to. An upgrade makes the same keys on every device: two are none. */
fn upgrade_of(user_id: &str, pin: &PinKeys, links: &[IdentityLink]) -> Option<SigningIdentity> {
    let starts_here = |old: &End<'_>| {
        old.key_version >= pin.key_version.unwrap_or(1)
            && old.encryption == pin.encryption_public_key
            && old.signing == pin.signing_public_key
            && decode("mlDsaPublicKey", old.ml_dsa, None).ok().map(key_digest) == pin.ml_dsa_public_key_hash
    };
    let mut found: Option<SigningIdentity> = None;
    for link in links {
        let [old, next] = link.ends();
        if !matches!(link, IdentityLink::Upgrade(_))
            || !starts_here(&old)
            || !link.verify(user_id, old.signing, old.ml_dsa)
        {
            continue;
        }
        let next = SigningIdentity::from(&next);
        if found.as_ref().is_some_and(|found| *found != next) {
            return None;
        }
        found = Some(next);
    }
    found
}

impl PersonKeys {
    /* This account's own, the present one first, as its opened identities prove them. */
    pub(crate) fn own(identities: &[SigningIdentity]) -> Option<PersonKeys> {
        let mut all = identities.iter().map(|keys| KnownIdentity { keys: keys.clone(), claimed: false });
        Some(PersonKeys { current: all.next()?, retired: all.collect() })
    }

    /* Those a pin knows, with the pairs `pairs_of` can tell. None for a pin without a key version. */
    pub(crate) fn of_pin(
        user_id: &str,
        pin: &SignerPin,
        ml_dsa_public_key: Option<&str>,
        links: &[IdentityLink],
    ) -> Option<PersonKeys> {
        let SignerPairs { current, retired } = pairs_of(user_id, pin, ml_dsa_public_key, links);
        let told = |version: u64| current.iter().chain(&retired).any(|pair| pair.key_version == version);
        let mut others: Vec<SigningIdentity> = Vec::new();
        let replaced = pin.replaced_keys.iter().map(|one| one.key_version);
        for version in pin.keys.key_version.into_iter().chain(replaced) {
            if told(version) || others.iter().any(|one| one.key_version == version) {
                continue;
            }
            if let Some(keys) = contact_keys_at(pin.keys.clone(), pin.replaced_keys.clone(), version) {
                others.push(SigningIdentity {
                    key_version: version,
                    signing_public_key: keys.signing_public_key,
                    ml_dsa_public_key: None,
                });
            }
        }
        let present = match current {
            Some(pair) => pair,
            None => {
                let at = others.iter().position(|one| Some(one.key_version) == pin.keys.key_version)?;
                others.remove(at)
            }
        };
        let known = |keys| KnownIdentity { keys, claimed: false };
        Some(PersonKeys {
            current: known(present),
            retired: retired.into_iter().chain(others).map(known).collect(),
        })
    }

    pub(crate) fn all(&self) -> impl Iterator<Item = &KnownIdentity> {
        std::iter::once(&self.current).chain(&self.retired)
    }

    /* The Ed25519 keys among them that never signed version 1. Not for a claimed one: a list's word shows nothing. */
    pub(crate) fn only_version2(&self) -> Vec<Vec<u8>> {
        let all: Vec<_> = self.all().filter(|one| !one.claimed).map(|one| one.keys.clone()).collect();
        only_version2_noted(vec![only_version2_keys(&all)])
    }

    /*
     * The pairs that sign version 2, as such a signature is checked with; none while the present one isn't known to.
     */
    pub(crate) fn writer(&self, user_id: &str, seen: bool) -> Option<TrustedWriter> {
        let pair = |KnownIdentity { keys, .. }: &KnownIdentity| {
            Some(WriterKeys {
                writer: RecordWriter::Account { user_id: user_id.to_string(), key_version: keys.key_version },
                signing_public_key: decode("signing key", &keys.signing_public_key, Some(32)).ok()?,
                ml_dsa_public_key: larger_key(keys.ml_dsa_public_key.as_deref()?)?,
            })
        };
        Some(TrustedWriter {
            current: pair(&self.current)?,
            retired: self.retired.iter().filter_map(pair).collect(),
            seen,
            only_version2: vec![],
        })
    }
}
