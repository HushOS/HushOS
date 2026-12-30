//! A family while its members move to identity version 3
//! (docs/identity-v3-design.md 3, "Member lists"), the twin of
//! `packages/crypto/src/groups/family-v3.test.ts`: Maya and Sam manage it, Kim
//! is a member. Maya upgrades, puts her new keys in the list with her old ones,
//! then signs with the new ones. Then Kim's, then Sam's go in, and the family
//! key moves to the larger set.

use super::family_shares::{sign_share_record, ShareGrantee, ShareRole};
use super::group_trust::tests::verified_pin;
use super::group_trust::{
    accept_rosters, fold_in_entry, pin_after, roster_entry_new, roster_entry_own, trust_as_group_does,
    writer_word, AcceptedRosters, GroupAnchor, GroupChainCache, GroupReading, GroupWriterTrust, RosterChain,
    ServedWriter, VerifiedPin,
};
use super::groups::tests::{
    accepted_of, area_key_at, ml_dsa_keys, reader, History, Person, AREA, AREA_SEED, GROUP,
};
use super::groups::{
    area_grant_kind_v2, area_grant_open_earlier, area_grant_seal, area_grant_statement, group_key_seal,
    group_key_seal_statement, group_public_key_of, group_sign_as, open_area_grant, open_group_key,
    parse_succession, roster_bytes, succession_bytes, verify_group, AreaGrantContext, GroupKeySealContext,
    GroupKeySet, GroupKeySuccession, GroupRole, GroupSignature, MemberStatus, Roster, RosterMember, SealedBy,
    SignedGroupStatement, SignerHistory,
};
use super::invitation::{
    group_invitation_email_digest, invited_roles_on, sign_invitation, AdmitInvitation, GroupInvitation,
};
use super::outbox_upgrade::commitment_before_upgrade;
use super::policies::RosterPolicy;
use crate::account::identity::{IdentityKeys, ServedKeys};
use crate::account::identity_v3::{IdentityLink, UpgradeLink};
use crate::primitives::bytes::{decode, encode, random};
use crate::primitives::error::CoreResult;
use crate::primitives::identity_signatures::sign_identity;
use crate::primitives::sealing_v3::{open_v3, seal_v3};
use crate::primitives::signatures::HybridPublicKey;
use crate::trust::contacts::{digest_hex, identity_fingerprint, key_commitment, PinKeys};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

const NODE: &str = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e";
const CHECKED: &str = "2026-12-22T10:00:00.000Z";

struct Family {
    maya: Person,
    sam: Person,
    kim: Person,
    maya3: Person,
    sam3: Person,
    kim3: Person,
    maya_link: UpgradeLink,
    sam_link: UpgradeLink,
    kim_link: UpgradeLink,
    h: History,
}

fn manager(who: &Person) -> RosterMember {
    who.active(&[GroupRole::Billing, GroupRole::Members])
}

fn second(who: &Person) -> RosterMember {
    who.active(&[GroupRole::Members])
}

impl Family {
    fn new() -> Family {
        let [maya, sam, kim] = [1, 2, 3].map(Person::new);
        let (maya3, maya_link) = maya.upgrade();
        let (sam3, sam_link) = sam.upgrade();
        let (kim3, kim_link) = kim.upgrade();
        let mut h = History::new();
        let at = |m: &Person, s: &Person, k: &Person| vec![manager(m), second(s), k.active(&[])];
        h.roster(&maya, at(&maya, &sam, &kim), None); // 1: everybody on version 2
        h.roster(&maya, at(&maya3, &sam, &kim), None); // 2: her new keys, signed with her old ones
        h.roster(&maya3, at(&maya3, &sam, &kim3), None); // 3: signed with the new ones, Kim's taken in
        h.roster(&sam, at(&maya3, &sam3, &kim3), None); // 4: a manager on version 2 signs on
        Family { maya, sam, kim, maya3, sam3, kim3, maya_link, sam_link, kim_link, h }
    }

    fn people(&self) -> [&Person; 6] {
        [&self.maya, &self.sam, &self.kim, &self.maya3, &self.sam3, &self.kim3]
    }

    /* `h`'s lists from `from` on, accepted on top of `cache`, by a newcomer. */
    fn accept(
        &self,
        h: &History,
        from: usize,
        cache: Option<GroupChainCache>,
    ) -> CoreResult<Arc<AcceptedRosters>> {
        let successions = if cache.is_some() { vec![] } else { h.successions.clone() };
        let accepted = accept_rosters(
            GROUP.into(),
            h.key(1),
            Some(GroupAnchor::Created),
            vec![],
            h.rosters[from..].to_vec(),
            successions,
            ml_dsa_keys(&self.people()),
            reader(),
            cache,
        )?;
        match accepted {
            RosterChain::Accepted { chain } => Ok(chain),
            other => panic!("expected an accepted chain, got {other:?}"),
        }
    }

    /* The chain as it was when its list `version` was the newest. */
    fn up_to(&self, version: usize) -> Arc<AcceptedRosters> {
        let mut h = self.h.clone();
        h.rosters.truncate(version);
        self.accept(&h, 0, None).unwrap()
    }

    /* A family whose first list is this one's, to be written on differently. */
    fn begun(&self) -> History {
        let mut h = History::new();
        h.roster(&self.maya, self.members(1), None);
        h
    }

    fn members(&self, version: usize) -> Vec<RosterMember> {
        self.h.statements[version - 1].members.clone()
    }
}

fn upgrade_of(link: &UpgradeLink) -> IdentityLink {
    IdentityLink::Upgrade(link.clone())
}

/* The same signature with the bit of one byte changed. */
fn flipped(signature: &str, at: usize) -> String {
    let mut bytes = decode("signature", signature, None).unwrap();
    bytes[at] ^= 1;
    encode(&bytes)
}

fn refused<T: std::fmt::Debug>(result: CoreResult<T>, words: &str) {
    let error = result.unwrap_err().to_string();
    assert!(error.contains(words), "{error}");
}

#[test]
fn a_list_is_checked_from_its_beginning_and_on_from_any_list_a_device_kept() {
    let f = Family::new();
    let whole = f.accept(&f.h, 0, None).unwrap();
    assert_eq!(whole.roster.roster_version, 4);
    for kept in 1..4 {
        let chain = f.accept(&f.h, kept, Some(f.up_to(kept).cache())).unwrap();
        assert_eq!(chain.roster_digest, whole.roster_digest, "kept at {kept}");
    }
    let pin = pin_after(vec![], f.up_to(1), CHECKED.into()).unwrap();
    let marked = accept_rosters(
        GROUP.into(),
        f.h.key(1),
        None,
        vec![pin],
        f.h.rosters.clone(),
        vec![],
        ml_dsa_keys(&f.people()),
        reader(),
        None,
    );
    assert!(matches!(marked, Ok(RosterChain::Accepted { chain }) if chain.roster.roster_version == 4));
}

#[test]
fn a_list_is_refused_under_a_key_its_signer_s_entry_does_not_have_the_newer_or_the_older() {
    let f = Family::new();
    let mut early = f.begun();
    early.roster(&f.maya3, f.members(2), None);
    refused(f.accept(&early, 0, None), "not signed by the member it names");
    let mut late = f.begun();
    late.roster(&f.maya, f.members(2), None);
    late.roster(&f.maya, f.members(2), None);
    refused(f.accept(&late, 0, None), "not signed by the member it names");
    // A stranger's larger key under her name.
    let mut forged = f.h.clone();
    forged.rosters.truncate(3);
    let third = &mut forged.rosters[2];
    third.signer_signature = sign_identity(&f.sam3.keys, &third.statement).unwrap();
    refused(f.accept(&forged, 0, None), "not signed by the member it names");
}

#[test]
fn new_keys_go_in_along_the_upgrade_link_alone() {
    let f = Family::new();
    let entry = manager(&f.maya);
    let fold = |served, links: &[IdentityLink]| fold_in_entry(entry.clone(), served, links, 2).unwrap();
    let folded = fold(f.maya3.served(), &[upgrade_of(&f.maya_link)]);
    assert!(folded.changed && !folded.needs_check);
    assert_eq!(folded.entry, RosterMember { since_version: 2, ..manager(&f.maya3) });
    // Made on two of her devices at once: the same keys, so no fork.
    let (_, again) = f.maya.upgrade();
    assert_ne!(again.signature, f.maya_link.signature);
    assert!(fold(f.maya3.served(), &[upgrade_of(&f.maya_link), upgrade_of(&again)]).changed);
    let changed = |at| {
        let signature = flipped(&f.maya_link.signature, at);
        vec![IdentityLink::Upgrade(UpgradeLink { signature, ..f.maya_link.clone() })]
    };
    // Each of the three signatures counts: Ed25519, the old ML-DSA key and the new one.
    for (name, links) in [
        ("none", vec![]),
        ("Sam's", vec![upgrade_of(&f.sam_link)]),
        ("Ed25519", changed(0)),
        ("the old ML-DSA key", changed(64)),
        ("the new one", changed(64 + 3309)),
    ] {
        let folded = fold(f.maya3.served(), &links);
        assert!(!folded.changed && folded.needs_check, "{name}");
        assert_eq!(folded.entry, entry, "{name}");
    }
    // The link holds, but the keys served beside it don't belong together.
    let mut mixed = f.maya3.served();
    mixed.kem_public_key = f.sam3.served().kem_public_key;
    assert!(!fold(mixed, &[upgrade_of(&f.maya_link)]).changed);
}

#[test]
fn new_keys_go_in_after_an_upgrade_and_a_replacement_of_the_very_version_before() {
    let f = Family::new();
    let link = upgrade_of(&f.maya_link);
    let (later, replaced) = f.maya3.replace();
    let fold = |entry: RosterMember, who: &Person, links: &[IdentityLink]| {
        fold_in_entry(entry, who.served(), links, 5).unwrap().changed
    };
    assert!(fold(manager(&f.maya), &later, &[replaced.clone(), link.clone()]));
    // Straight from the upgraded entry too, and never back to the keys before.
    assert!(fold(manager(&f.maya3), &later, &[replaced]));
    assert!(!fold(manager(&f.maya3), &f.maya, std::slice::from_ref(&link)));
    // The same keys said to be a version later: a replacement signed for that version starts at no key she had.
    let mut skipped = f.maya3.clone();
    skipped.envelope = crate::account::identity_v3::tests::at_version(
        &f.maya3.user_id,
        &f.maya3.root,
        &f.maya3.envelope,
        f.maya3.keys.key_version + 1,
    );
    let (after, skipping) = skipped.replace();
    assert!(!fold(manager(&f.maya), &after, &[link, skipping]));
}

#[test]
fn keys_start_a_family_or_join_it_by_a_pin_only_if_they_belong_together() {
    let f = Family::new();
    let roles = vec![GroupRole::Billing, GroupRole::Members];
    let own = roster_entry_own(f.maya.user_id.clone(), f.maya3.served(), roles).unwrap();
    assert_eq!(own, manager(&f.maya3));
    let joined = roster_entry_new(verified_pin(&f.kim3), f.kim3.served(), vec![], 5).unwrap();
    assert_eq!(joined, RosterMember { since_version: 5, ..f.kim3.active(&[]) });
    let mut mixed = f.kim3.served();
    mixed.encryption_public_key = f.kim.served().encryption_public_key;
    refused(roster_entry_own(f.kim.user_id.clone(), mixed.clone(), vec![]), "this account");
    let mut mixed_pin = verified_pin(&f.kim3);
    mixed_pin.encryption_public_key = mixed.encryption_public_key.clone();
    let part = |value: &str| decode("k", value, Some(32)).unwrap();
    let entry = f.kim3.active(&[]);
    mixed_pin.fingerprint = identity_fingerprint(
        part(&mixed.encryption_public_key),
        part(&entry.signing_public_key),
        part(&entry.ml_dsa_public_key_digest),
        part(&entry.kem_public_key_digest),
    )
    .unwrap();
    assert!(roster_entry_new(mixed_pin, mixed, vec![], 5).is_err());
    let trusted = trust_as_group_does(f.up_to(3), f.kim.user_id.clone(), f.kim3.served()).unwrap();
    assert_eq!(VerifiedPin { trusted_via: None, ..trusted }, verified_pin(&f.kim3));
}

#[test]
fn a_record_is_by_the_writer_s_present_key_before_and_after_an_upgrade_never_by_a_replaced_one() {
    let f = Family::new();
    let trust_of = |version: usize, who: &Person, links: Vec<IdentityLink>| {
        let word = writer_word(
            GROUP,
            &HashMap::from([(AREA.to_string(), 1)]),
            GroupReading::Accepted { chain: f.up_to(version) },
            AREA,
            &who.user_id,
            ServedWriter {
                pinned: None,
                served: Some(who.served_keys()),
                links: Some(links),
                keys_signature: None,
                only_version2: vec![],
                gone: false,
            },
            None,
        );
        match word.trust {
            GroupWriterTrust::Roster { signer, .. } => (signer.current, signer.retired),
            other => panic!("expected the member list's key, got {other:?}"),
        }
    };
    let key = |who: &Person| decode("k", &who.served().signing_public_key, None).unwrap();
    let link = upgrade_of(&f.kim_link);
    for version in [2, 3] {
        assert_eq!(trust_of(version, &f.kim3, vec![link.clone()]), (key(&f.kim), vec![]), "list {version}");
    }
    // Replaced on purpose later, that key is one she has replaced.
    let (next, replaced) = f.kim3.replace();
    for version in [2, 3] {
        let (current, retired) = trust_of(version, &next, vec![link.clone(), replaced.clone()]);
        assert_eq!(current, key(&next), "list {version}");
        assert!(!retired.is_empty() && retired.iter().all(|old| *old == key(&f.kim)), "list {version}");
    }
}

/* The two seals of a family: who made one, for whom, on which list. */
#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Key,
    Grant,
}

struct Seal<'a> {
    kind: Kind,
    from: &'a Person,
    to: &'a Person,
    made: Arc<AcceptedRosters>,
}

impl Seal<'_> {
    fn key_ctx(&self) -> GroupKeySealContext {
        GroupKeySealContext {
            group_id: GROUP.into(),
            group_key_version: 1,
            holder_user_id: self.to.user_id.clone(),
            holder_key_version: self.to.keys.key_version,
            sealer_user_id: self.from.user_id.clone(),
            roster_version: self.made.roster.roster_version,
            roster_digest: self.made.roster_digest.clone(),
        }
    }

    fn grant_ctx(&self) -> AreaGrantContext {
        AreaGrantContext {
            group_id: GROUP.into(),
            workspace_id: AREA.into(),
            workspace_key_version: 1,
            grantee_user_id: self.to.user_id.clone(),
            grantee_key_version: self.to.keys.key_version,
            granter_user_id: self.from.user_id.clone(),
            roster_version: self.made.roster.roster_version,
            roster_digest: self.made.roster_digest.clone(),
        }
    }

    fn payload(&self, h: &History) -> Vec<u8> {
        match self.kind {
            Kind::Key => h.seeds[0].clone(),
            Kind::Grant => area_key_at(AREA, 1),
        }
    }

    fn make(&self, h: &History) -> CoreResult<Vec<u8>> {
        let (payload, chain, kem) = (self.payload(h), self.made.clone(), self.to.kem());
        let keys = self.from.keys.clone();
        match self.kind {
            Kind::Key => group_key_seal(payload, self.key_ctx(), chain, kem, keys),
            Kind::Grant => area_grant_seal(payload, self.grant_ctx(), chain, AREA_SEED.into(), kem, keys),
        }
    }

    /* Opened on `chain`, the maker's identity served as `now` with `links` to it, by `keys`. */
    fn open(
        &self,
        envelope: &[u8],
        chain: &Arc<AcceptedRosters>,
        now: &Person,
        links: Option<Vec<IdentityLink>>,
        keys: &IdentityKeys,
    ) -> CoreResult<Vec<u8>> {
        let served: ServedKeys = now.served_keys();
        let ml_dsa = now.ml_dsa();
        let history = links.map(|links| SignerHistory { served, links });
        let by = SealedBy { ml_dsa_public_key: &ml_dsa, history };
        let reader = (self.to.user_id.as_str(), self.to.keys.key_version);
        match self.kind {
            Kind::Key => {
                open_group_key(envelope, &self.key_ctx(), chain, &by, reader, keys).map(|seed| seed.to_vec())
            }
            Kind::Grant => open_area_grant(envelope, &self.grant_ctx(), chain, AREA_SEED, &by, reader, keys),
        }
    }
}

#[test]
fn a_seal_opens_for_each_pair_of_identities_on_the_list_it_was_made_on_and_the_newest() {
    let f = Family::new();
    let newest = f.up_to(4);
    let maya_now = (&f.maya3, upgrade_of(&f.maya_link));
    let sam_now = (&f.sam3, upgrade_of(&f.sam_link));
    // Every pair, by the list it is made on, with the length each has.
    for (list, from, to, key, grant, (now, link)) in [
        (1, &f.maya, &f.sam, 4597, 4565, &maya_now),
        (2, &f.maya3, &f.sam, 5915, 5883, &maya_now),
        (4, &f.maya3, &f.sam3, 6395, 6363, &maya_now),
        (3, &f.sam, &f.maya3, 5077, 5045, &sam_now),
    ] {
        let made = f.up_to(list);
        for (kind, length) in [(Kind::Key, key), (Kind::Grant, grant)] {
            let name = format!("{kind:?} on list {list}");
            let seal = Seal { kind, from, to, made: made.clone() };
            let envelope = seal.make(&f.h).unwrap();
            assert_eq!(envelope.len(), length, "{name}");
            let payload = seal.payload(&f.h);
            assert_eq!(seal.open(&envelope, &made, from, None, &to.keys).unwrap(), payload, "{name}");
            // The list has the signer's new keys by now: they are followed from the old ones.
            let along = Some(vec![link.clone()]);
            assert_eq!(seal.open(&envelope, &newest, now, along, &to.keys).unwrap(), payload, "{name}");
            if from.keys.key_version != now.keys.key_version {
                assert!(seal.open(&envelope, &newest, now, Some(vec![]), &to.keys).is_err(), "{name}");
            }
        }
    }
}

#[test]
fn a_seal_stays_shut_with_a_byte_changed_or_for_the_identity_after() {
    let f = Family::new();
    let made = f.up_to(2);
    for (kind, shorter) in [(Kind::Key, 4597), (Kind::Grant, 4565)] {
        let seal = Seal { kind, from: &f.maya3, to: &f.sam, made: made.clone() };
        let envelope = seal.make(&f.h).unwrap();
        for byte in [0, 40, 1200, envelope.len() - 1] {
            let mut changed = envelope.clone();
            changed[byte] ^= 1;
            assert!(seal.open(&changed, &made, &f.maya3, None, &f.sam.keys).is_err(), "byte {byte}");
        }
        assert!(seal.open(&envelope, &made, &f.maya3, None, &f.sam3.keys).is_err());
        // Cut to the length of today's form it is no such seal either.
        assert!(seal.open(&envelope[..shorter], &made, &f.maya3, None, &f.sam.keys).is_err());
    }
}

/*
 * A lattice key of the other set never answers for a seal, nor does it stop the right one, offered
 * after it, from doing so. Offered alone it opens nothing, though the Ed25519 half is the same key.
 */
#[test]
fn a_seal_is_checked_only_by_a_key_of_the_set_it_was_signed_with() {
    let f = Family::new();
    let key_of = |who: &Person| HybridPublicKey {
        signing_public_key: decode("key", &who.keys.signing_public_key, None).unwrap(),
        ml_dsa_public_key: who.ml_dsa(),
    };
    assert_eq!(key_of(&f.maya).signing_public_key, key_of(&f.maya3).signing_public_key);
    for (list, from, other, to) in [(3, &f.sam, &f.sam3, &f.maya3), (2, &f.maya3, &f.maya, &f.sam)] {
        let seal = Seal { kind: Kind::Grant, from, to, made: f.up_to(list) };
        let envelope = seal.make(&f.h).unwrap();
        let kind = area_grant_kind_v2(&seal.grant_ctx()).unwrap();
        let open = |by: &[HybridPublicKey]| open_v3(&envelope, 32, by, &to.keys, &kind);
        assert_eq!(open(&[key_of(other), key_of(from)]).unwrap(), seal.payload(&f.h), "list {list}");
        assert!(open(&[key_of(other)]).is_err(), "list {list}");
    }
}

#[test]
fn a_seal_from_before_an_upgrade_opens_only_along_the_link_to_the_new_keys() {
    let f = Family::new();
    let newest = f.up_to(4);
    for (kind, length) in [(Kind::Key, 4597), (Kind::Grant, 4565)] {
        let seal = Seal { kind, from: &f.maya, to: &f.sam, made: f.up_to(1) };
        let envelope = seal.make(&f.h).unwrap();
        assert_eq!(envelope.len(), length);
        let open = |links| seal.open(&envelope, &newest, &f.maya3, links, &f.sam.keys);
        assert_eq!(open(Some(vec![upgrade_of(&f.maya_link)])).unwrap(), seal.payload(&f.h));
        // Under the list's own keys for her, or somebody else's link, it stays shut.
        assert!(open(None).is_err());
        assert!(open(Some(vec![upgrade_of(&f.sam_link)])).is_err());
        // Signed with her larger key instead it has the new form’s length, and isn’t of that form.
        let mut resigned = envelope[..length - 3373].to_vec();
        let message = match kind {
            Kind::Key => group_key_seal_statement(seal.key_ctx(), resigned.clone()),
            Kind::Grant => area_grant_statement(seal.grant_ctx(), resigned.clone()),
        };
        resigned.extend(sign_identity(&f.maya3.keys, &message.unwrap()).unwrap());
        assert!(seal.open(&resigned, &newest, &f.maya3, None, &f.sam.keys).is_err());
    }
}

#[test]
fn a_grant_of_a_folders_earlier_key_opens_by_the_list_alone_once_whoever_gave_it_has_left() {
    let f = Family::new();
    // Each giver leaves in a list of their own, which gives the folder its second key.
    let without = |gone: &Person, signer: &Person| {
        let mut h = f.h.clone();
        let mut members = f.members(4);
        for member in &mut members {
            if member.user_id == gone.user_id {
                member.status = MemberStatus::Left;
            }
        }
        h.roster(signer, members, None);
        f.accept(&h, 0, None).unwrap()
    };
    let (maya_gone, sam_gone) = (without(&f.maya3, &f.sam3), without(&f.sam3, &f.maya3));
    for (list, from, to, chain, other) in [
        (2, &f.maya3, &f.sam, &maya_gone, &f.sam3),
        (4, &f.maya3, &f.sam3, &maya_gone, &f.sam),
        (3, &f.sam, &f.maya3, &sam_gone, &f.maya),
    ] {
        let seal = Seal { kind: Kind::Grant, from, to, made: f.up_to(list) };
        let opened = |envelope: &[u8], chain: &Arc<AcceptedRosters>, keys: &IdentityKeys| {
            let (reader, version) = (to.user_id.clone(), to.keys.key_version);
            let (ctx, chain) = (seal.grant_ctx(), chain.clone());
            area_grant_open_earlier(envelope.to_vec(), ctx, chain, AREA_SEED.into(), reader, version, keys)
                .map(|key| key.to_vec())
        };
        let envelope = seal.make(&f.h).unwrap();
        assert_eq!(opened(&envelope, chain, &to.keys).unwrap(), seal.payload(&f.h), "list {list}");
        // While it is the folder's present key, its giver is asked for.
        refused(opened(&envelope, &seal.made, &to.keys), "present key");
        assert!(opened(&envelope, chain, &other.keys).is_err(), "list {list}");
        // Well made and signed, but with another key than the list has.
        let kind = area_grant_kind_v2(&seal.grant_ctx()).unwrap();
        let encryption = decode("key", &to.keys.encryption_public_key, None).unwrap();
        let forged = seal_v3(&[5; 32], &encryption, &to.kem(), &from.keys, &kind).unwrap();
        refused(opened(&forged, chain, &to.keys), "not the one the group’s member list names");
    }
}

#[test]
fn a_seal_is_made_only_with_the_keys_the_list_has_for_both() {
    let f = Family::new();
    let grant = |list, from, to| Seal { kind: Kind::Grant, from, to, made: f.up_to(list) }.make(&f.h);
    refused(grant(1, &f.maya3, &f.sam), "not the sealer’s keys");
    refused(grant(2, &f.maya, &f.sam), "not the sealer’s keys");
    refused(grant(1, &f.maya, &f.sam3), "active members");
    let mut renamed = f.sam3.clone();
    renamed.keys.key_version = f.sam.keys.key_version;
    refused(grant(1, &f.maya, &renamed), "member list");
}

#[test]
fn the_larger_family_key_signs_for_itself_alone() {
    let (seed, message) = (random(64), b"statement");
    let key = |set| group_public_key_of(&seed, set).unwrap();
    let (small, large) = (key(GroupKeySet::MlDsa65), key(GroupKeySet::MlDsa87));
    let signature = group_sign_as(&seed, GroupKeySet::MlDsa87, message).unwrap();
    assert_eq!(signature.ml_dsa.len(), 4627);
    assert!(verify_group(&large, message, &signature));
    assert!(!verify_group(&small, message, &signature));
    let by_small = group_sign_as(&seed, GroupKeySet::MlDsa65, message).unwrap();
    assert!(!verify_group(&large, message, &by_small));
    // A person's signature with the very same key isn't the family's.
    let as_person = crate::primitives::signatures_v3::sign_hybrid_v3(&seed[..32], &seed[32..], message);
    let as_person = as_person.unwrap();
    let passed_off = GroupSignature { ed25519: as_person[..64].to_vec(), ml_dsa: as_person[64..].to_vec() };
    assert!(!verify_group(&large, message, &passed_off));
    let mut broken = signature.clone();
    broken.ed25519[3] ^= 1;
    assert!(!verify_group(&large, message, &broken));
    let mut broken = signature;
    broken.ml_dsa[3] ^= 1;
    assert!(!verify_group(&large, message, &broken));
}

/* The family once Maya replaced its key by one of ML-DSA-87, and Sam, on version 2, signed on under it. */
fn replaced_key(f: &Family) -> History {
    let mut h = History { larger_from: Some(2), ..f.begun() };
    h.roster(&f.maya, f.members(2), None);
    h.roster(&f.maya3, f.members(3), None);
    h.succession(&f.maya3);
    h.roster(&f.sam, f.members(4), None);
    h
}

#[test]
fn the_larger_family_key_takes_over_and_is_opened_by_whoever_it_is_sealed_to() {
    let f = Family::new();
    let h = replaced_key(&f);
    let chain = accepted_of(&h, &f.people());
    assert_eq!(chain.group_key, h.key(2));
    let again = f.accept(&h, 4, Some(chain.cache())).unwrap();
    assert_eq!(again.group_key, chain.group_key);
    let ctx = GroupKeySealContext {
        group_id: GROUP.into(),
        group_key_version: 2,
        holder_user_id: f.sam.user_id.clone(),
        holder_key_version: f.sam3.keys.key_version,
        sealer_user_id: f.maya.user_id.clone(),
        roster_version: 4,
        roster_digest: chain.roster_digest.clone(),
    };
    let seal = |seed: Vec<u8>| {
        group_key_seal(seed, ctx.clone(), chain.clone(), f.sam3.kem(), f.maya3.keys.clone()).unwrap()
    };
    let ml_dsa = f.maya3.ml_dsa();
    let by = SealedBy { ml_dsa_public_key: &ml_dsa, history: None };
    let reader = (f.sam3.user_id.as_str(), f.sam3.keys.key_version);
    let open = |envelope: &[u8]| open_group_key(envelope, &ctx, &chain, &by, reader, &f.sam3.keys);
    assert_eq!(open(&seal(h.seeds[1].clone())).unwrap().to_vec(), h.seeds[1]);
    // Another seed than the published key's.
    refused(open(&seal(h.seeds[0].clone())), "published key");
}

#[test]
fn the_larger_family_key_is_never_followed_by_a_smaller_one_and_its_statement_is_read_one_way() {
    let f = Family::new();
    let h = replaced_key(&f);
    let statement = &h.successions[0].statement;
    let succession = parse_succession(statement).unwrap();
    let text = String::from_utf8(statement.clone()).unwrap();
    let sets = r#""ml-dsa-65","ml-dsa-87","#;
    assert!(text.starts_with(&format!(r#"["hushos/group/key-succession",2,"{GROUP}",1,2,{sets}""#)));
    assert_eq!(succession_bytes(&succession).unwrap(), *statement);
    let small = group_public_key_of(&random(64), GroupKeySet::MlDsa65).unwrap();
    let down = GroupKeySuccession {
        old_ed25519_public_key: succession.new_ed25519_public_key.clone(),
        old_ml_dsa_public_key: succession.new_ml_dsa_public_key.clone(),
        new_ed25519_public_key: small.ed25519_public_key,
        new_ml_dsa_public_key: small.ml_dsa_public_key,
        ..succession
    };
    refused(succession_bytes(&down), "smaller");
    for (from, to) in [
        (sets, r#""ml-dsa-87","ml-dsa-87","#),
        (sets, r#""ml-dsa-65","ml-dsa-65","#),
        (r#"succession",2,"#, r#"succession",1,"#),
        (sets, ""),
        (r#"succession",2,"#, r#"succession",3,"#),
    ] {
        let lie = text.replacen(from, to, 1);
        assert_ne!(lie, text);
        assert!(parse_succession(lie.as_bytes()).is_err(), "{to}");
    }
}

/* An invitation `by` signed, as it is served with `served`'s ML-DSA key. */
fn invited(by: &Person, key_version: u64, signer: &IdentityKeys, served: &Person) -> AdmitInvitation {
    let email = "kim@example.com".to_string();
    let invitation = GroupInvitation {
        group_id: GROUP.into(),
        invitation_id: NODE.into(),
        email_digest: group_invitation_email_digest(email.clone()),
        roles: vec![GroupRole::Members],
        inviter_user_id: by.user_id.clone(),
        inviter_key_version: key_version,
        expires_at: 10,
    };
    let signed = sign_invitation(&invitation, signer).unwrap();
    AdmitInvitation {
        invitation_id: NODE.into(),
        statement: signed.statement,
        signature: signed.signature,
        inviter_ml_dsa_public_key: served.served().ml_dsa_public_key,
        email,
        now: 1,
    }
}

#[test]
fn an_invitation_counts_by_the_inviter_s_present_key_and_by_the_one_their_upgrade_replaced() {
    let f = Family::new();
    let gives = Some(vec![GroupRole::Members]);
    let roles = |list: usize, by: &Person, served: &Person, link: Option<&UpgradeLink>| {
        let given = invited(by, by.keys.key_version, &by.keys, served);
        invited_roles_on(&f.h.statements[list - 1], &given, link)
    };
    assert_eq!(roles(1, &f.maya, &f.maya, None), gives);
    assert_eq!(roles(2, &f.maya3, &f.maya3, None), gives);
    assert_eq!(roles(2, &f.maya, &f.maya3, None), None);
    assert_eq!(roles(2, &f.maya, &f.maya3, Some(&f.maya_link)), gives);
    // Only the link that leads to the very keys the list has, and only a link that holds.
    assert_eq!(roles(2, &f.maya, &f.maya3, Some(&f.sam_link)), None);
    let signature = flipped(&f.maya_link.signature, 64 + 3309);
    let changed = UpgradeLink { signature, ..f.maya_link.clone() };
    assert_eq!(roles(2, &f.maya, &f.maya3, Some(&changed)), None);
    // Her Ed25519 key, and an ML-DSA key the list doesn't have, served as hers.
    let mut mixed = f.maya3.clone();
    mixed.keys.ml_dsa_seed = f.sam3.keys.ml_dsa_seed.clone();
    assert_eq!(roles(2, &mixed, &f.sam3, None), None);
    // Signed by somebody else at the same version.
    let forged = Person { keys: f.sam.keys.clone(), ..f.maya.clone() };
    assert_eq!(roles(2, &forged, &f.maya3, Some(&f.maya_link)), None);
}

#[test]
fn an_invitation_counts_by_a_replaced_key_only_if_its_link_has_every_key_and_version_of_the_entry() {
    let f = Family::new();
    let from = |change: &dyn Fn(&mut RosterMember), version: u64| {
        let mut roster: Roster = f.h.statements[1].clone();
        change(roster.members.iter_mut().find(|entry| entry.user_id == f.maya.user_id).unwrap());
        let given = invited(&f.maya, version, &f.maya.keys, &f.maya3);
        invited_roles_on(&roster, &given, Some(&f.maya_link))
    };
    let (old, other) = (f.maya.keys.key_version, f.sam3.active(&[]));
    assert_eq!(from(&|_| {}, old), Some(vec![GroupRole::Members]));
    assert_eq!(from(&|entry| entry.encryption_public_key = other.encryption_public_key.clone(), old), None);
    assert_eq!(from(&|entry| entry.signing_public_key = other.signing_public_key.clone(), old), None);
    assert_eq!(
        from(&|entry| entry.ml_dsa_public_key_digest = other.ml_dsa_public_key_digest.clone(), old),
        None
    );
    assert_eq!(from(&|entry| entry.kem_public_key_digest = other.kem_public_key_digest.clone(), old), None);
    assert_eq!(from(&|entry| entry.key_version += 1, old), None);
    assert_eq!(from(&|_| {}, old + 4), None);
    // Nothing under keys the inviter replaced on purpose, before the upgrade or after it.
    for (now, signer) in [(f.maya3.replace().0, &f.maya3), (f.maya.succeed().0, &f.maya)] {
        let mut roster = f.h.statements[1].clone();
        *roster.members.iter_mut().find(|entry| entry.user_id == f.maya.user_id).unwrap() = manager(&now);
        let given = invited(signer, signer.keys.key_version, &signer.keys, &now);
        assert_eq!(invited_roles_on(&roster, &given, Some(&f.maya_link)), None);
    }
}

#[test]
fn a_share_out_of_a_family_folder_is_signed_by_a_version_3_member_and_names_version_3_keys() {
    let f = Family::new();
    let everyone = RosterPolicy { name: "sharing".into(), value: "everyone".into() };
    let mut h = History { format: 3, policies: vec![everyone], ..History::new() };
    h.roster(&f.maya3, vec![manager(&f.maya3)], None);
    let chain = accepted_of(&h, &f.people());
    let served = f.kim3.served();
    let to = |kem_public_key: Vec<u8>| ShareGrantee::User {
        user_id: f.kim.user_id.clone(),
        encryption_public_key: decode("k", &served.encryption_public_key, None).unwrap(),
        kem_public_key,
    };
    let sign = |grantee: &ShareGrantee, by: &Person| {
        sign_share_record(&chain, AREA, NODE, grantee, ShareRole::Viewer, &by.user_id, &by.keys)
    };
    let signed = sign(&to(f.kim3.kem()), &f.maya3).unwrap();
    assert_eq!(decode("signature", &signed.signature, None).unwrap().len(), 4691);
    refused(sign(&to(f.kim3.kem()), &f.maya), "not your keys");
    refused(sign(&to(f.kim3.kem()[1..].to_vec()), &f.maya3), "grantee keys");
}

/* An admission of `admitted`, its member list `roster`, as the outbox keeps it. */
fn admission(roster: &SignedGroupStatement, admitted: &RosterMember) -> Value {
    let keys = commitment(admitted);
    json!({
        "v": 1,
        "id": NODE,
        "groupId": GROUP,
        "route": { "kind": "admit", "userId": admitted.user_id },
        "admits": { "userId": admitted.user_id, "keys": keys },
        "body": json!({ "roster": { "statement": encode(&roster.statement) } }).to_string(),
        "stagedEnvelope": "",
        "state": "ready",
    })
}

fn keys_of(entry: &RosterMember) -> PinKeys {
    PinKeys {
        key_version: Some(entry.key_version),
        encryption_public_key: entry.encryption_public_key.clone(),
        signing_public_key: entry.signing_public_key.clone(),
        ml_dsa_public_key_hash: digest_hex(entry.ml_dsa_public_key_digest.clone()).ok(),
        kem_public_key_hash: digest_hex(entry.kem_public_key_digest.clone()).ok(),
        fingerprint: String::new(),
        only_version2: vec![],
    }
}

fn commitment(entry: &RosterMember) -> Option<String> {
    key_commitment(keys_of(entry))
}

#[test]
fn an_admission_goes_out_with_the_keys_they_had_and_is_held_for_any_other_change_of_keys() {
    let f = Family::new();
    let kim = f.kim.active(&[]);
    let pin = || keys_of(&f.kim3.active(&[]));
    let entry = admission(&f.h.rosters[0], &kim);
    let before = |entry: &Value, pin: PinKeys, link: &UpgradeLink| {
        commitment_before_upgrade(entry, &f.kim.user_id, pin, link)
    };
    assert_eq!(before(&entry, pin(), &f.kim_link), commitment(&kim));
    // The web keeps the body as an object.
    let mut object = entry.clone();
    object["body"] = serde_json::from_str(entry["body"].as_str().unwrap()).unwrap();
    assert_eq!(before(&object, pin(), &f.kim_link), commitment(&kim));
    let (later, _) = f.kim3.replace();
    assert_eq!(before(&entry, keys_of(&later.active(&[])), &f.kim_link), None);
    let (fresh, _) = f.kim.succeed();
    assert_eq!(before(&entry, keys_of(&fresh.active(&[])), &f.kim_link), None);
    assert_eq!(before(&entry, pin(), &f.sam_link), None);
    let signature = flipped(&f.kim_link.signature, 64 + 3309);
    assert_eq!(before(&entry, pin(), &UpgradeLink { signature, ..f.kim_link.clone() }), None);
    // The list in the body lets in other keys than the ones it says it was made with.
    assert_eq!(before(&admission(&f.h.rosters[2], &kim), pin(), &f.kim_link), None);
    let mut said = entry.clone();
    said["admits"]["keys"] = json!("other");
    assert_eq!(before(&said, pin(), &f.kim_link), None);
    let mut empty = entry;
    empty["body"] = json!("{}");
    assert_eq!(before(&empty, pin(), &f.kim_link), None);
    // Somebody let in with one key of another person.
    let sam = f.sam.active(&[]);
    for admitted in [
        RosterMember { encryption_public_key: sam.encryption_public_key.clone(), ..kim.clone() },
        RosterMember { signing_public_key: sam.signing_public_key.clone(), ..kim.clone() },
        RosterMember { ml_dsa_public_key_digest: sam.ml_dsa_public_key_digest.clone(), ..kim.clone() },
    ] {
        let mut roster = f.h.statements[0].clone();
        *roster.members.iter_mut().find(|entry| entry.user_id == kim.user_id).unwrap() = admitted.clone();
        let statement =
            SignedGroupStatement { statement: roster_bytes(&roster).unwrap(), ..f.h.rosters[0].clone() };
        assert_eq!(before(&admission(&statement, &admitted), pin(), &f.kim_link), None);
    }
}
