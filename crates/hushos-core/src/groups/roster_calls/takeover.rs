//! Taking a family over as the stand-in its member list names
//! (docs/groups-design.md 3.7), the twin of the worker's `groupTakeover`
//! (`packages/crypto/src/groups/session-groups.ts`).

use super::*;
use crate::account::identity::public_identity;
use crate::account::identity_v3::public_identity_v3;
use crate::groups::groups::{takeover_sign, Roster};
use crate::groups::policies::takeover_roster;

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// Taking the family over as the stand-in its list names (route 33): the
    /// statement, the one list it allows and the new family key sealed to
    /// everybody who manages the family on it, taken here as every member's app
    /// will take them, or nothing is given back. Kept and sent as every roster
    /// call is, though its caller doesn't manage the family.
    ///
    /// `identity` is the account's present one. `kems`: the ML-KEM keys of
    /// everybody else who manages it, those their entries name, an earlier
    /// identity's too; this account's own comes from `identity`. `left`: who has
    /// left though the list still names them, whom the new key isn't sealed to.
    /// Where the list names earlier keys of this account, both are signed with
    /// those: `links` lead from them to its present ones, which go into its
    /// entry, and `history` has the identity they are of. The ledger keeps nothing
    /// of it: the call carries the new key to this account too. [`RosterCall::SyncFirst`]
    /// without a committed list, or when it or the family's key was replaced meanwhile.
    ///
    /// ```
    /// use hushos_core::*;
    /// use std::collections::HashMap;
    /// let ledger = AreaLedger::new();
    /// let me = OwnIdentities { user_id: "00000002-abcd-4abc-8abc-abcdefabcdef".into(), identities: vec![] };
    /// let identity = identity_create(me.user_id.clone(), vec![7u8; 32], 1)?;
    /// let family = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// let refused =
    ///     ledger.takeover_body(me, identity, family, 5, HashMap::new(), vec![], vec![], vec![]).unwrap_err();
    /// assert_eq!(refused.to_string(), "Unlock your account first.");
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    #[allow(clippy::too_many_arguments)]
    pub fn takeover_body(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: String,
        expected_revision: u64,
        kems: HashMap<String, String>,
        left: Vec<String>,
        links: Vec<IdentityLink>,
        history: Vec<IdentityEnvelope>,
    ) -> CoreResult<RosterCall> {
        let public = match identity.version {
            3 => public_identity_v3(identity.clone()),
            _ => public_identity(identity.clone()),
        };
        let caller = match self.caller(me, identity, &group_id, false)? {
            Ok(caller) => caller,
            Err(first) => return Ok(first),
        };
        let Caller { me, keys, served, state, chain, .. } = caller;
        // The new list and the new key go by the keys this account has now. Those the list still names only sign.
        if !is_present(&me, &served) {
            return Err(input(OPEN_IDENTITY));
        }
        let me_id = me.user_id.to_lowercase();
        let last = &chain.roster;
        if stand_in_of(last) != Some(me_id.as_str()) {
            return Err(input(NOT_THE_STAND_IN));
        }
        let before = last.entry(&me_id).ok_or_else(|| input(NOT_THE_STAND_IN))?;
        let own = fold_in_entry(before.clone(), public?, &links, last.roster_version + 1)?;
        if own.needs_check {
            return Err(input(NOT_THE_LISTED_KEYS));
        }
        let older = own.changed.then(|| self.earlier_keys(Some(before), &history)).transpose()?;
        let signer = older.as_ref().unwrap_or(&keys);
        let seed = Zeroizing::new(random(64));
        let set = new_group_key_set(&keys, GroupKeySet::of(&chain.group_key)?);
        let new = group_public_key_of(&seed, set)?;
        let new_version = chain.group_key_version + 1;
        let theirs = Roster { signer_user_id: me_id.clone(), members: vec![own.entry], ..last.clone() };
        let roster = takeover_roster(last, &chain.roster_digest, new_version, &theirs);
        let takeover = takeover_sign(
            &GroupKeySuccession {
                group_id: chain.group_id.clone(),
                old_version: chain.group_key_version,
                new_version,
                old_ed25519_public_key: chain.group_key.ed25519_public_key.clone(),
                old_ml_dsa_public_key: chain.group_key.ml_dsa_public_key.clone(),
                new_ed25519_public_key: new.ed25519_public_key,
                new_ml_dsa_public_key: new.ml_dsa_public_key,
                last_roster_version: last.roster_version,
                last_roster_digest: chain.roster_digest.clone(),
                signer_user_id: me_id.clone(),
            },
            &seed,
            signer,
        )?;
        let signed = roster_sign_as(&roster, &seed, set, signer)?;
        let after = stage_chain(&chain, &signed, Some(&takeover), &me)?;
        let mut seals = vec![];
        for holder in after.roster.members.iter().filter(|at| at.active_with(Some(GroupRole::Members))) {
            let mine = holder.user_id == me_id;
            if !mine && left.iter().any(|id| id.eq_ignore_ascii_case(&holder.user_id)) {
                continue;
            }
            let kem = if mine { Some(&served.kem_public_key) } else { kems.get(&holder.user_id) };
            let kem = decode("kemPublicKey", kem.ok_or_else(|| input(KEYS_MISSING))?, None)?;
            seals.push(key_seal_wire(&after, &seed, holder, kem, &me_id, &keys)?);
        }
        #[cfg(test)]
        self.after_signing();
        // Under the lock: the session, the list and the key it was made on, or nothing is kept.
        let Some((user_id, store_key)) = self.call_still_holds(&group_id, state.generation, &chain)? else {
            return Ok(RosterCall::SyncFirst);
        };
        let body = json!({
            "expectedRevision": expected_revision,
            "takeover": statement_wire(&takeover),
            "roster": statement_wire(&signed),
            "seals": seals,
        })
        .to_string();
        let (outbox_id, route) = (new_outbox_id(), ChainRoute::Takeover);
        let digests = (chain.roster_digest.as_str(), after.roster_digest.as_str());
        let entry = entry_json(&outbox_id, &chain.group_id, &route, &body, None, digests).to_string();
        let entry = seal_bytes(&store_key, &user_id, &chain.group_id, OUTBOX, entry.as_bytes())?;
        Ok(RosterCall::Staged {
            call: StagedCall { outbox_id, route, body, entry, replaced: vec![], carries: vec![] },
        })
    }
}
