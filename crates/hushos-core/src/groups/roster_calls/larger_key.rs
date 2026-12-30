//! A family while its managers move to version 3 keys
//! (docs/identity-v3-design.md 3, "Member lists"): which of this account's
//! identities signs for the family until its member list names the new one, and
//! the family key's own change to the larger size, the twins of the worker's
//! `asListed` and `groupLargerKey`
//! (`packages/crypto/src/groups/session-groups.ts`).

use super::*;
use crate::account::identity::{PublicIdentity, SuccessionSigner};
use crate::account::identity_v3::upgrade_verify;
use crate::primitives::identity_signatures::verify_served_identity;
use crate::primitives::sizes::{ML_DSA_87, ML_KEM_1024};
use crate::trust::contact_follow::UpgradedFrom;
use crate::trust::contacts::{key_commitment, key_digest, PinKeys};

/*
 * Every manager with their ML-KEM key, where the family's key can be a larger one: it isn't yet, and
 * this account manages the family with version 3 keys. The others have the keys their entries name,
 * of either version, which an ML-KEM key shows by its digest, never the server's word.
 */
fn larger_key_holders<'a>(
    chain: &'a AcceptedRosters,
    me: &str,
    own: &ServedKeys,
    kems: &HashMap<String, String>,
) -> Option<Vec<(&'a RosterMember, Vec<u8>)>> {
    if !matches!(GroupKeySet::of(&chain.group_key), Ok(GroupKeySet::MlDsa65)) {
        return None;
    }
    decode("kemPublicKey", &own.kem_public_key, Some(ML_KEM_1024.public_key)).ok()?;
    let managers = chain.roster.members.iter().filter(|at| at.active_with(Some(GroupRole::Members)));
    managers
        .map(|holder| {
            let kem = if holder.user_id == me { &own.kem_public_key } else { kems.get(&holder.user_id)? };
            let kem = decode("kemPublicKey", kem, None).ok()?;
            member_recipient(holder, &kem).ok()?;
            Some((holder, kem))
        })
        .collect()
}

/* [`AreaLedger::entry_before_upgrade`] over an entry in hand (the twin of the web's entryBeforeUpgrade). */
pub(crate) fn entry_from_before(
    entry: &RosterMember,
    pinned: &str,
    links: Vec<IdentityLink>,
    replaced: &UpgradedFrom,
) -> bool {
    let hash = |key: &str| decode("mlDsaPublicKey", key, None).ok().map(key_digest);
    links.into_iter().any(|link| {
        let IdentityLink::Upgrade(link) = link else { return false };
        let old_ml_dsa = hash(&link.old_ml_dsa_public_key);
        let upgraded = key_commitment(PinKeys {
            key_version: None,
            encryption_public_key: link.new_encryption_public_key.clone(),
            signing_public_key: link.signing_public_key.clone(),
            ml_dsa_public_key_hash: hash(&link.new_ml_dsa_public_key),
            kem_public_key_hash: hash(&link.new_kem_public_key),
            fingerprint: String::new(),
            only_version2: vec![],
        });
        link.old_key_version == entry.key_version
            && link.old_encryption_public_key == entry.encryption_public_key
            && link.signing_public_key == entry.signing_public_key
            && same_key_digest(old_ml_dsa, entry.ml_dsa_public_key_digest.clone())
            && same_key_digest(hash(&replaced.kem_public_key), entry.kem_public_key_digest.clone())
            && verify_served_identity(
                &entry.user_id,
                &PublicIdentity {
                    key_version: link.old_key_version,
                    encryption_public_key: link.old_encryption_public_key.clone(),
                    signing_public_key: link.signing_public_key.clone(),
                    ml_dsa_public_key: link.old_ml_dsa_public_key.clone(),
                    kem_public_key: replaced.kem_public_key.clone(),
                    keys_signature: replaced.keys_signature.clone(),
                },
            )
            && upgraded.as_deref() == Some(pinned)
            && upgrade_verify(
                entry.user_id.clone(),
                link.clone(),
                SuccessionSigner {
                    signing_public_key: link.signing_public_key.clone(),
                    ml_dsa_public_key: link.old_ml_dsa_public_key,
                },
            )
    })
}

/* [`AreaLedger::entry_after_upgrade`] over an entry in hand (the twin of the web's entryAfterUpgrade). */
pub(crate) fn entry_from_after(entry: &RosterMember, pin: &PinKeys, links: Vec<IdentityLink>) -> bool {
    let hash = |key: &str| decode("mlDsaPublicKey", key, None).ok().map(key_digest);
    links.into_iter().any(|link| {
        let IdentityLink::Upgrade(link) = link else { return false };
        link.signing_public_key == pin.signing_public_key
            && link.old_encryption_public_key == pin.encryption_public_key
            && pin.ml_dsa_public_key_hash.is_some()
            && hash(&link.old_ml_dsa_public_key) == pin.ml_dsa_public_key_hash
            && link.new_key_version == entry.key_version
            && link.signing_public_key == entry.signing_public_key
            && link.new_encryption_public_key == entry.encryption_public_key
            && same_key_digest(hash(&link.new_ml_dsa_public_key), entry.ml_dsa_public_key_digest.clone())
            && same_key_digest(hash(&link.new_kem_public_key), entry.kem_public_key_digest.clone())
            && upgrade_verify(
                entry.user_id.clone(),
                link.clone(),
                SuccessionSigner {
                    signing_public_key: link.signing_public_key.clone(),
                    ml_dsa_public_key: link.old_ml_dsa_public_key,
                },
            )
    })
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// The key version of the identity this account signs with for `family`
    /// (the family's id, or one of its folders'), where that isn't the one it
    /// has now: between an account's upgrade and the member list that names its
    /// new keys, what it signs for the family counts only under the ones the
    /// upgrade replaced. None otherwise: the identity in use signs, keys
    /// replaced in any other way never do, and a family with no member list
    /// here has nothing signed for it.
    ///
    /// ```
    /// use hushos_core::*;
    /// let me = OwnIdentities { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), identities: vec![] };
    /// assert_eq!(AreaLedger::new().listed_key_version(me, "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into()), None);
    /// ```
    pub fn listed_key_version(&self, me: OwnIdentities, family: String) -> Option<u64> {
        let family = family.to_lowercase();
        let account = self.served_account()?;
        let chain = match self.call_state(&family).chain {
            Some(chain) => chain,
            None => self.family_chain_of(&family).ok()?,
        };
        let entry = chain.roster.entry(&account.user_id);
        let signing = encode(&account.signing_public_key);
        let upgraded = |keys: &&ServedKeys| keys.signing_public_key == signing;
        let now = me.identities.iter().filter(upgraded).map(|keys| keys.key_version).max()?;
        let named = me.identities.iter().filter(upgraded).find(|keys| entry_names(entry, keys))?;
        (named.key_version != now).then_some(named.key_version)
    }

    /// Whom only Continue takes back in: of `members`, everybody the list
    /// names other keys for than they are served with now, where no signed
    /// link of theirs leads from the one to the other. In the order given,
    /// lowercase; empty with no list of the family held here. Nothing is
    /// signed. Continue takes in all of them at once or nobody, so an app that
    /// finds one asks for everyone (the web's `unlinkedMembers`).
    pub fn unlinked_members(&self, group_id: String, members: Vec<MemberKeys>) -> CoreResult<Vec<String>> {
        let Some(chain) = self.call_state(&group_id).chain else { return Ok(vec![]) };
        let mut unlinked = vec![];
        for MemberKeys { user_id, identity, links } in members {
            let user_id = user_id.to_lowercase();
            let Some(entry) = chain.roster.entry(&user_id).filter(|entry| entry.active_with(None)) else {
                continue;
            };
            if fold_in_entry(entry.clone(), identity, &links, chain.roster.roster_version + 1)?.needs_check {
                unlinked.push(user_id);
            }
        }
        Ok(unlinked)
    }

    /// Whether a member's entry still names the keys their own upgrade
    /// replaced, where `pinned` (the key commitment of the pin the screen
    /// judges) is of the ones it gave them: a manager's device hasn't put the
    /// list right yet, and the member is as checked as the pin is. One of
    /// `links` (theirs, as route 6 serves them) leads from the entry's keys to
    /// the pinned ones and is signed with both. It names no ML-KEM key it
    /// replaced: `replaced` has that one, theirs by the statement those keys
    /// were published with. Only of the member list
    /// `roster_digest`, the one the screen shows: false once another is held.
    pub fn entry_before_upgrade(
        &self,
        group_id: String,
        roster_digest: String,
        user_id: String,
        pinned: String,
        links: Vec<IdentityLink>,
        replaced: Option<UpgradedFrom>,
    ) -> bool {
        let user_id = user_id.to_lowercase();
        let Some(chain) = self.call_state(&group_id).chain else { return false };
        if chain.roster_digest != roster_digest {
            return false;
        }
        let Some(entry) = chain.roster.entry(&user_id) else { return false };
        let Some(replaced) = replaced else { return false };
        entry_from_before(entry, &pinned, links, &replaced)
    }

    /// Whether a member's entry already names the keys their own upgrade gave
    /// them, where `pin` (the one the screen judges) still holds those it
    /// replaced: a manager's device put the list right before this one looked
    /// the member up, who is as checked as the pin is. One of `links` leads
    /// from the pinned keys to the entry's and is signed with both; keys
    /// replaced in any other way never count. Only of the member list
    /// `roster_digest`, as [`AreaLedger::entry_before_upgrade`].
    pub fn entry_after_upgrade(
        &self,
        group_id: String,
        roster_digest: String,
        user_id: String,
        pin: PinKeys,
        links: Vec<IdentityLink>,
    ) -> bool {
        let user_id = user_id.to_lowercase();
        let Some(chain) = self.call_state(&group_id).chain else { return false };
        if chain.roster_digest != roster_digest {
            return false;
        }
        let Some(entry) = chain.roster.entry(&user_id) else { return false };
        entry_from_after(entry, &pin, links)
    }

    /// Whether the family's key is still of the smaller size though this
    /// account manages it with version 3 keys on the list: then
    /// [`AreaLedger::larger_key_body`] makes the larger one.
    pub fn larger_key_waits(&self, me: OwnIdentities, group_id: String) -> bool {
        let Some(chain) = self.call_state(&group_id).chain else { return false };
        let entry = chain.roster.entry(&me.user_id.to_lowercase());
        let entry = entry.filter(|entry| entry.active_with(Some(GroupRole::Members)));
        let Some(own) = me.identities.iter().find(|keys| entry_names(entry, keys)) else { return false };
        decode("mlDsaPublicKey", &own.ml_dsa_public_key, Some(ML_DSA_87.public_key)).is_ok()
            && matches!(GroupKeySet::of(&chain.group_key), Ok(GroupKeySet::MlDsa65))
    }

    /// A new ML-DSA-87 family key in place of an ML-DSA-65 one, tied to the
    /// head this device holds, as route 10's JSON body: the statement signed by
    /// both family keys and this manager, and the new key sealed to every
    /// manager under the keys their entry names, of either version. None until
    /// this account is on the list with its present version 3 keys
    /// ([`AreaLedger::larger_key_waits`]), and where one of `kems` (the
    /// managers' ML-KEM keys as route 6 serves them) is missing or isn't the
    /// listed one.
    /// Nothing is kept of it: the call carries the new key to this account too.
    pub fn larger_key_body(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: String,
        expected_revision: u64,
        kems: HashMap<String, String>,
    ) -> CoreResult<Option<String>> {
        let caller = match self.caller(me, identity, &group_id, true)? {
            Ok(caller) => caller,
            Err(RosterCall::OpenKeyFirst) => return Err(input(NO_SEED)),
            Err(_) => return Err(input(NO_CHAIN)),
        };
        let Caller { me, keys, served, state, chain, seed } = caller;
        let seed = seed.ok_or_else(|| input(NO_SEED))?;
        let me_id = me.user_id.to_lowercase();
        let Some(holders) = larger_key_holders(&chain, &me_id, &served, &kems) else { return Ok(None) };
        let larger = Zeroizing::new(random(64));
        let old = group_public_key_of(&seed, GroupKeySet::MlDsa65)?;
        let new = group_public_key_of(&larger, GroupKeySet::MlDsa87)?;
        let succession = group_succession_sign(
            GroupKeySuccession {
                group_id: chain.group_id.clone(),
                old_version: chain.group_key_version,
                new_version: chain.group_key_version + 1,
                old_ed25519_public_key: old.ed25519_public_key,
                old_ml_dsa_public_key: old.ml_dsa_public_key,
                new_ed25519_public_key: new.ed25519_public_key,
                new_ml_dsa_public_key: new.ml_dsa_public_key,
                last_roster_version: chain.roster.roster_version,
                last_roster_digest: chain.roster_digest.clone(),
                signer_user_id: me_id.clone(),
            },
            seed.to_vec(),
            keys.clone(),
        )?;
        // Taken here as every member's app will take it, or nothing is sent.
        let after = accept_rosters(
            chain.group_id.clone(),
            chain.group_keys[0].clone(),
            None,
            vec![],
            vec![],
            vec![succession.clone()],
            ml_dsa_keys_of(&me.identities),
            me.clone(),
            Some(chain.cache.clone()),
        )?;
        let RosterChain::Accepted { chain: after } = after else { return Err(input(KEY_NOT_TAKEN)) };
        if after.group_key_version != chain.group_key_version + 1 {
            return Err(input(KEY_NOT_TAKEN));
        }
        let mut seals = vec![];
        for (holder, kem) in holders {
            seals.push(key_seal_wire(&after, &larger, holder, kem, &me_id, &keys)?);
        }
        #[cfg(test)]
        self.after_signing();
        if self.call_still_holds(&group_id, state.generation, &chain)?.is_none() {
            return Ok(None);
        }
        let body = json!({
            "expectedRevision": expected_revision,
            "succession": statement_wire(&succession),
            "seals": seals,
        });
        Ok(Some(body.to_string()))
    }
}
