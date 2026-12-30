//! A family whose managers upgrade to version 3 keys, one after the other.

use super::*;
use crate::groups::groups::{group_public_key_of, GroupKeySet};
use crate::primitives::sizes::ML_DSA_87;
use crate::trust::contact_follow::UpgradedFrom;
use crate::trust::contacts::{key_commitment, PinKeys};

/// What becomes of a ledger while a call is on its way.
type Meanwhile = Box<dyn Fn(&AreaLedger)>;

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
fn no_larger_key_is_given_back_once_the_list_or_the_key_moved_on_or_the_account_locked() {
    let m = upgraded(&[1]);
    let made = |happens: &dyn Fn(&History) -> Meanwhile| {
        let (ledger, listed) = m.listed();
        let mut h = m.f.h.clone();
        h.rosters.push(signed_of(&listed["roster"]));
        h.statements.push(parse_roster(&h.rosters.last().unwrap().statement).unwrap());
        meanwhile(happens(&h), || m.larger(&ledger, m.now.kems()))
    };
    let people: Vec<&Person> = m.f.p.iter().chain(&m.now.p).collect();
    for at in [0, 1] {
        let moved = made(&|h| {
            let [later, replaced] = moved_on(h, &m.now.p[0], &people);
            let chain = if at == 0 { later } else { replaced };
            Box::new(move |ledger| ledger.commit(Arc::clone(&chain)).unwrap())
        });
        assert_eq!(moved.unwrap(), None);
    }
    let locked = made(&|_| Box::new(|ledger| ledger.clear()));
    assert_eq!(locked.unwrap_err().to_string(), NOT_THIS_ACCOUNT);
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
        ledger.entry_before_upgrade(
            GROUP.into(),
            shown(&ledger),
            id.to_uppercase(),
            pinned,
            links.to_vec(),
            from(&m.f.p[1]),
        )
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
        links.clone(),
        from(&m.f.p[1])
    ));
    // Nothing that says which ML-KEM key it replaced, or another one than the statement is of.
    let kem = m.f.p[2].keys.kem_public_key.clone().unwrap();
    for replaced in [None, from(&m.f.p[1]).map(|by| UpgradedFrom { kem_public_key: kem.clone(), ..by })] {
        let pinned = key_commitment(pin.clone()).unwrap();
        let at = shown(&ledger);
        assert!(!ledger.entry_before_upgrade(GROUP.into(), at, id.clone(), pinned, links.clone(), replaced));
    }
    // Once the list names the new ones it is no longer so.
    let ledger = m.ledger_with(continued(&m, &[2], true));
    let body = body_of(&staged(m.call(&ledger, vec![], &[])).unwrap());
    m.accept(&ledger, Some(&body));
    assert!(!ledger.entry_before_upgrade(
        GROUP.into(),
        shown(&ledger),
        id.clone(),
        key_commitment(pin).unwrap(),
        links,
        from(&m.f.p[1])
    ));
}

#[test]
fn a_member_listed_by_their_upgrade_before_the_pin_followed_is_told_from_one_whose_keys_were_replaced() {
    let m = upgraded(&[2]);
    let id = m.now.p[1].user_id.clone();
    let links = m.members[1].links.clone();
    let ledger = m.ledger_with(continued(&m, &[2], true));
    let after = |ledger: &AreaLedger, pin: PinKeys, links: &[IdentityLink]| {
        ledger.entry_after_upgrade(GROUP.into(), shown(ledger), id.to_uppercase(), pin, links.to_vec())
    };
    let pin = pin_keys(&m.f.p[1]);
    // Not before the list names the new ones.
    assert!(!after(&ledger, pin.clone(), &links));
    let body = body_of(&staged(m.call(&ledger, vec![], &[])).unwrap());
    m.accept(&ledger, Some(&body));
    assert!(after(&ledger, pin.clone(), &links));
    let changed: [&dyn Fn(&mut PinKeys); 3] = [
        &|pin| pin.encryption_public_key = encode(&random(32)),
        &|pin| pin.signing_public_key = encode(&random(32)),
        &|pin| pin.ml_dsa_public_key_hash = Some(key_digest(random(1952))),
    ];
    for change in changed {
        let mut pin = pin.clone();
        change(&mut pin);
        assert!(!after(&ledger, pin, &links));
    }
    // Links that aren't there, aren't signed so, or are somebody else's.
    assert!(!after(&ledger, pin.clone(), &[]));
    assert!(!after(&ledger, pin.clone(), &[IdentityLink::Upgrade(m.f.p[2].upgrade().1)]));
    let IdentityLink::Upgrade(link) = links[0].clone() else { panic!("an upgrade") };
    let unsigned =
        crate::account::identity_v3::UpgradeLink { signature: m.f.p[2].upgrade().1.signature, ..link };
    assert!(!after(&ledger, pin.clone(), &[IdentityLink::Upgrade(unsigned)]));
    // Of the list held here alone.
    assert!(!ledger.entry_after_upgrade(GROUP.into(), encode(&[7; 32]), id.clone(), pin, links.clone()));
}

type Edit = fn(&mut RosterMember, &[Person]);
thread_local! {
    /* Person 2's upgrade as the list below names it, and what of that entry is another one's. */
    static GIVEN: std::cell::RefCell<Option<(RosterMember, IdentityLink)>> = const { std::cell::RefCell::new(None) };
    static EDIT: std::cell::Cell<Edit> = const { std::cell::Cell::new(|_, _| ()) };
}

#[test]
fn an_entry_that_names_other_keys_than_the_upgrade_gave_is_not_told_as_it() {
    let edits: [(&str, Edit); 6] = [
        ("nothing", |_, _| ()),
        ("key version", |entry, _| entry.key_version += 1),
        ("X25519", |entry, _| entry.encryption_public_key = encode(&[9; 32])),
        ("Ed25519", |entry, p| entry.signing_public_key = p[3].keys.signing_public_key.clone()),
        ("ML-DSA", |entry, p| entry.ml_dsa_public_key_digest = p[3].active(&[]).ml_dsa_public_key_digest),
        ("ML-KEM", |entry, p| entry.kem_public_key_digest = p[3].active(&[]).kem_public_key_digest),
    ];
    for (what, edit) in edits {
        EDIT.set(edit);
        GIVEN.take();
        let f = family_with(
            &[GroupRole::Members],
            &[|p| {
                let given = GIVEN.with_borrow_mut(|given| {
                    let made = given.get_or_insert_with(|| {
                        let (next, link) = p[1].upgrade();
                        (next.entry(&[], 3, MemberStatus::Active), IdentityLink::Upgrade(link))
                    });
                    made.0.clone()
                });
                theirs(p, |entry| {
                    *entry = given.clone();
                    EDIT.get()(entry, p)
                })
            }],
        );
        let ledger = f.ledger(true, true);
        let (_, link) = GIVEN.take().unwrap();
        let id = f.p[1].user_id.clone();
        let after =
            ledger.entry_after_upgrade(GROUP.into(), shown(&ledger), id, pin_keys(&f.p[1]), vec![link]);
        assert_eq!(after, what == "nothing", "{what}");
    }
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
        let before = ledger.entry_before_upgrade(
            GROUP.into(),
            shown(&ledger),
            id,
            pinned,
            m.members[1].links.clone(),
            from(&m.f.p[1]),
        );
        assert_eq!(before, what == "nothing", "{what}");
    }
    // The list names another person's ML-KEM key, said to be this one's.
    let entries: Entries =
        |p| theirs(p, |entry| entry.kem_public_key_digest = p[3].active(&[]).kem_public_key_digest);
    let m = upgraded_from(family_with(&[GroupRole::Members], &[entries]), &[2]);
    let ledger = m.ledger();
    let kem_public_key = m.f.p[3].keys.kem_public_key.clone().unwrap();
    let said = from(&m.f.p[1]).map(|by| UpgradedFrom { kem_public_key, ..by });
    for replaced in [from(&m.f.p[1]), said] {
        let pinned = key_commitment(pin_keys(&m.now.p[1])).unwrap();
        let (at, id) = (shown(&ledger), m.now.p[1].user_id.clone());
        let links = m.members[1].links.clone();
        assert!(!ledger.entry_before_upgrade(GROUP.into(), at, id, pinned, links, replaced));
    }
}

/* What the server gives of the identity a person's upgrade replaced. */
fn from(p: &Person) -> Option<UpgradedFrom> {
    let keys_signature = p.envelope.keys_signature.clone()?;
    Some(UpgradedFrom { kem_public_key: p.keys.kem_public_key.clone()?, keys_signature })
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
        only_version2: vec![],
    }
}

#[test]
fn everybody_no_link_leads_to_the_keys_of_is_named_and_nobody_else() {
    // Person 2 upgraded; 1 and 3 have keys no link leads to.
    let m = moved(family(), &[1, 2, 3], &[1, 3]);
    let ledger = m.ledger();
    let id = |at: usize| m.now.p[at - 1].user_id.clone();
    let shouted =
        |member: &MemberKeys| MemberKeys { user_id: member.user_id.to_uppercase(), ..member.clone() };
    let all: Vec<_> = m.members.iter().map(shouted).collect();
    assert_eq!(ledger.unlinked_members(GROUP.into(), all.clone()), Ok(vec![id(1), id(3)]));
    assert_eq!(ledger.unlinked_members(GROUP.into(), vec![all[1].clone()]), Ok(vec![]));
    let stranger = MemberKeys { user_id: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f".into(), ..all[0].clone() };
    assert_eq!(ledger.unlinked_members(GROUP.into(), vec![stranger]), Ok(vec![]));
    assert_eq!(AreaLedger::new().unlinked_members(GROUP.into(), all), Ok(vec![]));
    // Nobody whose keys are the listed ones.
    let m = moved(family(), &[], &[]);
    assert_eq!(m.ledger().unlinked_members(GROUP.into(), m.members.clone()), Ok(vec![]));
}
