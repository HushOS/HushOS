//! A family whose managers upgrade to version 3 keys, one after the other.

use super::*;
use crate::groups::groups::{group_public_key_of, GroupKeySet};
use crate::primitives::sizes::ML_DSA_87;
use crate::trust::contacts::{key_commitment, PinKeys};

fn upgraded(who: &[usize]) -> Moved {
    upgraded_from(family(), who)
}

fn upgraded_from(f: Family, who: &[usize]) -> Moved {
    moved_by(f, who, &[], |person| {
        let (next, link) = person.upgrade();
        (next, IdentityLink::Upgrade(link))
    })
}

impl Moved {
    /* The new keys on the list, and person 1's ledger holding that list with the family's key open. */
    fn listed(&self) -> (Arc<AreaLedger>, Value) {
        let ledger = self.ledger();
        let body = body_of(&staged(self.call(&ledger, self.earlier(), &[])).unwrap());
        self.accept(&ledger, Some(&body));
        (ledger, body)
    }
    fn larger(&self, ledger: &AreaLedger, kems: HashMap<String, String>) -> CoreResult<Option<Value>> {
        let body =
            ledger.larger_key_body(self.me(), self.now.p[0].envelope.clone(), GROUP.into(), 8, kems)?;
        Ok(body.map(|body| serde_json::from_str(&body).unwrap()))
    }
}

#[test]
fn who_upgraded_signs_for_the_family_with_the_keys_its_list_names_until_it_names_the_new_ones() {
    let m = upgraded(&[1]);
    let ledger = m.ledger();
    let listed = |ledger: &AreaLedger, m: &Moved, at: &str| ledger.listed_key_version(m.me(), at.into());
    assert_eq!(listed(&ledger, &m, GROUP), Some(1));
    // One of its folders, whatever the case of its id; and no other's.
    assert_eq!(listed(&ledger, &m, &AREA.to_uppercase()), Some(1));
    assert_eq!(listed(&ledger, &m, "f0f0f0f0-0000-4000-8000-00000000000f"), None);
    // A grant signed with those is one every member takes.
    let owed = OwedGrant {
        workspace_id: AREA.into(),
        user_id: m.f.p[1].user_id.clone(),
        kem_public_key: m.f.p[1].keys.kem_public_key.clone().unwrap(),
    };
    let granted = ledger.grants_body(m.me(), m.f.p[0].envelope.clone(), GROUP.into(), vec![owed]).unwrap();
    let GrantsCall::Grants { requests } = granted else { panic!("granted") };
    let body: Value = serde_json::from_str(&requests[0].body).unwrap();
    assert_eq!(open_grants(&m.f, &m.f.chain(), &body["grants"]).len(), 1);
    // The list names the new ones.
    let (ledger, _) = m.listed();
    assert_eq!(listed(&ledger, &m, GROUP), None);
}

#[test]
fn keys_replaced_on_purpose_sign_nothing_for_the_family_any_more() {
    let m = moved(family(), &[1], &[]);
    assert_eq!(m.ledger().listed_key_version(m.me(), GROUP.into()), None);
}

#[test]
fn the_family_s_key_becomes_a_larger_one_once_the_manager_who_makes_it_is_listed_with_version_3_keys() {
    // The other manager upgraded too, or not yet.
    becomes_larger(upgraded(&[1, 3]));
    becomes_larger(upgraded(&[1]));
}

fn becomes_larger(m: Moved) {
    let waiting = m.ledger();
    assert!(!waiting.larger_key_waits(m.me(), GROUP.into()));
    assert_eq!(m.larger(&waiting, m.now.kems()).unwrap(), None);
    let (ledger, listed) = m.listed();
    assert!(ledger.larger_key_waits(m.me(), GROUP.into()));
    let body = m.larger(&ledger, m.now.kems()).unwrap().unwrap();
    assert_eq!(body["expectedRevision"], json!(8));
    let mut served = m.served(Some(&listed));
    served.successions.push(signed_of(&body["succession"]));
    let accepted = accept_rosters(
        GROUP.into(),
        m.f.h.key(1),
        Some(GroupAnchor::Created),
        vec![],
        served.rosters.clone(),
        served.successions.clone(),
        m.signer_keys(),
        reader(),
        None,
    );
    let RosterChain::Accepted { chain: after } = accepted.unwrap() else { panic!("accepted") };
    // The next key, on the same list.
    assert_eq!((after.group_key_version, after.roster.roster_version), (2, 3));
    let ml_dsa = decode("k", &after.group_key.ml_dsa_public_key, None).unwrap();
    assert_eq!(ml_dsa.len(), ML_DSA_87.public_key);
    // To both managers, each under the keys the list has for them, and to nobody else.
    let seals = body["seals"].as_array().unwrap();
    assert_eq!(seals.len(), 2);
    for (seal, who) in seals.iter().zip([1, 3]) {
        assert_eq!(seal["holderUserId"], json!(m.now.p[who - 1].user_id));
        let seed = open_seal(&m.now, &after, seal, who).unwrap();
        assert_eq!(group_public_key_of(&seed, GroupKeySet::MlDsa87).unwrap(), after.group_key);
    }
    // Once: the family has it.
    let taken = ledger.accept_served(m.me(), GROUP.into(), None, served, FamilyGuard::Absent, CHECKED.into());
    assert!(matches!(taken, Ok(ServedAcceptance::Accepted { .. })), "{taken:?}");
    assert!(!ledger.larger_key_waits(m.me(), GROUP.into()));
}

#[test]
fn a_larger_key_goes_only_to_the_keys_the_list_names() {
    let m = upgraded(&[1]);
    let (ledger, _) = m.listed();
    // Other keys for a manager than the listed ones, or none at all.
    let sam = m.f.p[2].user_id.clone();
    let (theirs, _) = m.f.p[2].upgrade();
    let mut kems = m.now.kems();
    kems.insert(sam.clone(), theirs.keys.kem_public_key.clone().unwrap());
    assert_eq!(m.larger(&ledger, kems.clone()).unwrap(), None);
    kems.remove(&sam);
    assert_eq!(m.larger(&ledger, kems).unwrap(), None);
}

#[test]
fn a_manager_still_on_version_2_leaves_the_family_s_key_as_it_is() {
    let m = upgraded(&[3]);
    let (ledger, _) = m.listed();
    assert!(!ledger.larger_key_waits(m.me(), GROUP.into()));
    assert_eq!(m.larger(&ledger, m.now.kems()).unwrap(), None);
}

#[test]
fn a_family_whose_key_is_larger_already_keeps_it() {
    let larger = History { format: 2, larger_from: Some(1), ..History::new() };
    let m = upgraded_from(family_in(larger, &[GroupRole::Members], &[]), &[1, 3]);
    let (ledger, _) = m.listed();
    assert!(!ledger.larger_key_waits(m.me(), GROUP.into()));
    assert_eq!(m.larger(&ledger, m.now.kems()).unwrap(), None);
}

#[test]
fn a_member_whose_entry_names_the_keys_before_their_upgrade_is_told_from_one_whose_keys_differ() {
    let m = upgraded(&[2]);
    let id = m.now.p[1].user_id.clone();
    let links = m.members[1].links.clone();
    let ledger = m.ledger();
    let before = |pinned: PinKeys, links: &[IdentityLink]| {
        let pinned = key_commitment(pinned).unwrap();
        ledger.entry_before_upgrade(GROUP.into(), shown(&ledger), id.to_uppercase(), pinned, links.to_vec())
    };
    let pin = pin_keys(&m.now.p[1]);
    assert!(before(pin.clone(), &links));
    // A pin of the keys the entry names, and one with any one key the link doesn't lead to.
    assert!(!before(pin_keys(&m.f.p[1]), &links));
    let other = || key_digest(random(2592));
    let changed: [&dyn Fn(&mut PinKeys); 4] = [
        &|pin| pin.encryption_public_key = encode(&random(32)),
        &|pin| pin.signing_public_key = encode(&random(32)),
        &|pin| pin.ml_dsa_public_key_hash = Some(other()),
        &|pin| pin.kem_public_key_hash = Some(other()),
    ];
    for change in changed {
        let mut pin = pin.clone();
        change(&mut pin);
        assert!(!before(pin, &links));
    }
    // A link that isn't signed, starts elsewhere, or isn't there.
    let IdentityLink::Upgrade(link) = links[0].clone() else { panic!("an upgrade") };
    let edited = |change: &dyn Fn(&mut crate::account::identity_v3::UpgradeLink)| {
        let mut link = link.clone();
        change(&mut link);
        before(pin.clone(), &[IdentityLink::Upgrade(link)])
    };
    assert!(edited(&|_| ()));
    assert!(!edited(&|link| link.new_kem_public_key = m.f.p[2].upgrade().1.new_kem_public_key));
    assert!(!before(pin.clone(), &[]));
    // Said of another member list than the one held here.
    let commitment = key_commitment(pin.clone()).unwrap();
    assert!(!ledger.entry_before_upgrade(
        GROUP.into(),
        encode(&[7; 32]),
        id.clone(),
        commitment,
        links.clone()
    ));
    // Once the list names the new ones it is no longer so.
    let ledger = m.ledger_with(continued(&m, &[2], true));
    let body = body_of(&staged(m.call(&ledger, vec![], &[])).unwrap());
    m.accept(&ledger, Some(&body));
    assert!(!ledger.entry_before_upgrade(
        GROUP.into(),
        shown(&ledger),
        id.clone(),
        key_commitment(pin).unwrap(),
        links
    ));
}

#[test]
fn an_entry_that_isn_t_the_one_the_upgrade_started_from_is_not_told_as_it() {
    let changed: [(&str, Entries); 5] = [
        ("nothing", |p| theirs(p, |_| ())),
        ("key version", |p| theirs(p, |entry| entry.key_version = 2)),
        ("X25519", |p| theirs(p, |entry| entry.encryption_public_key = encode(&[9; 32]))),
        ("Ed25519", |p| theirs(p, |entry| entry.signing_public_key = p[3].keys.signing_public_key.clone())),
        ("ML-DSA", |p| {
            theirs(p, |entry| entry.ml_dsa_public_key_digest = p[3].active(&[]).ml_dsa_public_key_digest)
        }),
    ];
    for (what, entries) in changed {
        let m = upgraded_from(family_with(&[GroupRole::Members], &[entries]), &[2]);
        let ledger = m.ledger();
        let id = m.now.p[1].user_id.clone();
        let pinned = key_commitment(pin_keys(&m.now.p[1])).unwrap();
        let before =
            ledger.entry_before_upgrade(GROUP.into(), shown(&ledger), id, pinned, m.members[1].links.clone());
        assert_eq!(before, what == "nothing", "{what}");
    }
}

/* The family with person 2's entry changed on its third list. */
/* The member list a ledger holds, as a screen shows it. */
fn shown(ledger: &AreaLedger) -> String {
    ledger.call_state(GROUP).chain.unwrap().roster_digest.clone()
}

fn theirs(p: &[Person], change: impl Fn(&mut RosterMember)) -> Vec<RosterMember> {
    let mut entry = p[1].entry(&[], 3, MemberStatus::Active);
    change(&mut entry);
    vec![
        p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
        entry,
        p[2].entry(&[GroupRole::Members], 1, MemberStatus::Active),
    ]
}

fn pin_keys(person: &Person) -> PinKeys {
    let hash = |key: &Option<String>| key.as_ref().map(|key| key_digest(decode("k", key, None).unwrap()));
    PinKeys {
        key_version: None,
        encryption_public_key: person.keys.encryption_public_key.clone(),
        signing_public_key: person.keys.signing_public_key.clone(),
        ml_dsa_public_key_hash: hash(&person.keys.ml_dsa_public_key),
        kem_public_key_hash: hash(&person.keys.kem_public_key),
        fingerprint: String::new(),
    }
}
