//! A family taken over by the stand-in its member list names: person 2.

use super::*;
use crate::groups::groups::{group_public_key_of, GroupKeySet};
use crate::primitives::sizes::ML_DSA_87;

/* The family once its list names person 2, on `h`'s key, with `who` on newer keys than the list has. */
fn stand_in(h: History, who: &[usize], next: fn(&Person) -> (Person, IdentityLink)) -> Moved {
    let mut f = family_in(h, &[GroupRole::Members], &[]);
    f.h.policies = vec![RosterPolicy { name: "standIn".into(), value: f.p[1].user_id.clone() }];
    let members = f.chain().roster.members.clone();
    f.h.roster_with(&f.p[0], members, None, Some(vec![]));
    moved_by(f, who, &[], next)
}
fn smaller() -> History {
    History { format: 3, ..History::new() }
}
fn upgrade(person: &Person) -> (Person, IdentityLink) {
    let (next, link) = person.upgrade();
    (next, IdentityLink::Upgrade(link))
}

/* What a call is made of beside the stand-in's own state. */
#[derive(Clone)]
struct Given {
    kems: HashMap<String, String>,
    left: Vec<String>,
    links: Vec<IdentityLink>,
    history: Vec<IdentityEnvelope>,
}

impl Moved {
    fn me_at(&self, who: usize) -> OwnIdentities {
        let identities = vec![self.f.p[who - 1].served_keys(), self.now.p[who - 1].served_keys()];
        OwnIdentities { user_id: self.f.p[who - 1].user_id.clone(), identities }
    }
    /* Everybody's ML-KEM key as the list has it, and the way from person 2's listed keys to theirs. */
    fn given(&self) -> Given {
        let links = self.members[1].links.clone();
        Given { kems: self.f.kems(), left: vec![], links, history: vec![self.f.p[1].envelope.clone()] }
    }
    /* Person `who`'s ledger with the keys they have now, holding the list that names person 2. */
    fn holding(&self, who: usize) -> Arc<AreaLedger> {
        let (ledger, now) = (AreaLedger::new(), &self.now.p[who - 1]);
        let signing = decode("k", &now.keys.signing_public_key, None).unwrap();
        ledger.open_account(now.user_id.clone(), signing, now.root.clone()).unwrap();
        let pins = [(GROUP.to_string(), self.f.pin())].into();
        ledger.use_settings(now.user_id.clone(), Some(pins), HashMap::new()).unwrap();
        self.taken_by(&ledger, who, None);
        ledger
    }
    /* `who`'s device takes the served family, `body` with it, by its own rules. */
    fn taken_by(&self, ledger: &AreaLedger, who: usize, body: Option<&Value>) {
        let mut served = self.served(body);
        served.successions.extend(body.map(|body| signed_of(&body["takeover"])));
        let guard = FamilyGuard::Absent;
        let taken = ledger.accept_served(self.me_at(who), GROUP.into(), None, served, guard, CHECKED.into());
        assert!(matches!(taken, Ok(ServedAcceptance::Accepted { .. })), "{taken:?}");
    }
    fn made_as(&self, who: usize, ledger: &AreaLedger, given: Given) -> CoreResult<RosterCall> {
        let Given { kems, left, links, history } = given;
        let envelope = self.now.p[who - 1].envelope.clone();
        ledger.takeover_body(self.me_at(who), envelope, GROUP.into(), 8, kems, left, links, history)
    }
    fn take_over_as(&self, who: usize, ledger: &AreaLedger, given: Given) -> CoreResult<Value> {
        Ok(serde_json::from_str(&staged(self.made_as(who, ledger, given))?.body).unwrap())
    }
    fn take_over(&self, given: Given) -> CoreResult<Value> {
        self.take_over_as(2, &self.holding(2), given)
    }
    /* The family after it, as somebody outside takes it from version 1. */
    fn taken_over(&self, body: &Value) -> Arc<AcceptedRosters> {
        self.after(&json!({ "roster": body["roster"], "succession": body["takeover"] }))
    }
    /* Whom the new key reaches, each opening it with the keys they have on the new list. */
    fn reached(&self, body: &Value) -> Vec<usize> {
        let after = self.taken_over(body);
        let set = GroupKeySet::of(&after.group_key).unwrap();
        let opened = |seal: &Value| {
            let at = self.f.p.iter().position(|p| json!(p.user_id) == seal["holderUserId"]).unwrap();
            let holder = if at == 1 { &self.now.p[at] } else { &self.f.p[at] };
            let sealer = &self.now.p[1];
            let ctx = GroupKeySealContext {
                group_id: GROUP.into(),
                group_key_version: seal["groupKeyVersion"].as_u64().unwrap(),
                holder_user_id: holder.user_id.clone(),
                holder_key_version: seal["holderKeyVersion"].as_u64().unwrap(),
                sealer_user_id: sealer.user_id.clone(),
                roster_version: seal["rosterVersion"].as_u64().unwrap(),
                roster_digest: seal["rosterDigest"].as_str().unwrap().into(),
            };
            let seed = group_key_open(
                decode("k", seal["envelope"].as_str().unwrap(), None).unwrap(),
                ctx,
                Arc::clone(&after),
                sealer.ml_dsa(),
                None,
                holder.user_id.clone(),
                holder.keys.key_version,
                holder.keys.clone(),
            )
            .unwrap();
            assert_eq!(group_public_key_of(&seed, set).unwrap(), after.group_key);
            at + 1
        };
        body["seals"].as_array().unwrap().iter().map(opened).collect()
    }
}

fn error<T: std::fmt::Debug>(result: CoreResult<T>) -> String {
    result.unwrap_err().to_string()
}

#[test]
fn a_take_over_every_device_takes_reaches_everybody_who_manages_the_family_and_the_stand_in() {
    let m = stand_in(smaller(), &[], upgrade);
    let body = m.take_over(m.given()).unwrap();
    assert_eq!(body["expectedRevision"], json!(8));
    let after = m.taken_over(&body);
    assert_eq!((after.roster.roster_version, after.group_key_version), (4, 2));
    let managers: Vec<bool> =
        after.roster.members.iter().map(|at| at.active_with(Some(GroupRole::Members))).collect();
    assert_eq!(managers, [true; 3]);
    assert_eq!(GroupKeySet::of(&after.group_key), Ok(GroupKeySet::MlDsa65));
    assert_eq!(m.reached(&body), [1, 2, 3]);
    for who in 1..=3 {
        m.taken_by(&m.holding(who), who, Some(&body));
    }
}

#[test]
fn whoever_left_gets_no_new_key_and_the_stand_in_always_does() {
    let m = stand_in(smaller(), &[], upgrade);
    let id = |who: usize| m.f.p[who - 1].user_id.to_uppercase();
    let mut given = m.given();
    // No key of theirs is needed either.
    given.kems.remove(&m.f.p[2].user_id);
    given.left = vec![id(3), id(2)];
    assert_eq!(m.reached(&m.take_over(given).unwrap()), [1, 2]);
}

#[test]
fn nobody_but_the_stand_in_the_list_names_takes_over() {
    let m = stand_in(smaller(), &[], upgrade);
    for who in [1, 3] {
        assert!(error(m.take_over_as(who, &m.holding(who), m.given())).contains(NOT_THE_STAND_IN));
    }
    let f = family_in(smaller(), &[GroupRole::Members], &[]);
    let nobody = moved(f, &[], &[]);
    assert!(error(nobody.take_over(nobody.given())).contains(NOT_THE_STAND_IN));
}

#[test]
fn nothing_is_given_back_while_the_key_would_not_reach_somebody_who_manages_the_family() {
    let m = stand_in(smaller(), &[], upgrade);
    let sam = m.f.p[2].user_id.clone();
    let mut given = m.given();
    // Another key than the one the list names is the server's word alone.
    given.kems.insert(sam.clone(), m.f.p[3].keys.kem_public_key.clone().unwrap());
    assert!(m.take_over(given.clone()).is_err());
    given.kems.remove(&sam);
    assert!(error(m.take_over(given)).contains(KEYS_MISSING));
}

#[test]
fn a_stand_in_with_newer_keys_signs_with_the_listed_ones_and_the_newer_go_into_the_list() {
    let m = stand_in(smaller(), &[2], upgrade);
    let without = |change: fn(&mut Given)| {
        let mut given = m.given();
        change(&mut given);
        error(m.take_over(given))
    };
    assert!(without(|given| given.links.clear()).contains(NOT_THE_LISTED_KEYS));
    assert!(without(|given| given.history.clear()).contains(EARLIER_KEYS_NEEDED));
    let body = m.take_over(m.given()).unwrap();
    let after = m.taken_over(&body);
    assert!(entry_names(after.roster.entry(&m.f.p[1].user_id), &m.now.p[1].served_keys()));
    // With keys of the larger size the family's becomes one too.
    let ml_dsa = decode("k", &after.group_key.ml_dsa_public_key, None).unwrap();
    assert_eq!(ml_dsa.len(), ML_DSA_87.public_key);
    assert_eq!(m.reached(&body), [1, 2, 3]);
    m.taken_by(&m.holding(1), 1, Some(&body));
}

#[test]
fn the_identity_the_list_still_names_makes_no_take_over_once_there_is_a_newer_one() {
    let m = stand_in(smaller(), &[2], upgrade);
    let Given { kems, left, links, history } = m.given();
    let earlier = m.f.p[1].envelope.clone();
    let made = m.holding(2).takeover_body(m.me_at(2), earlier, GROUP.into(), 8, kems, left, links, history);
    assert!(error(made).contains(OPEN_IDENTITY));
}

#[test]
fn a_family_whose_key_is_larger_keeps_one_whatever_keys_the_stand_in_has() {
    let m = stand_in(History { larger_from: Some(1), ..smaller() }, &[], upgrade);
    let after = m.taken_over(&m.take_over(m.given()).unwrap());
    assert_eq!(GroupKeySet::of(&after.group_key), Ok(GroupKeySet::MlDsa87));
}

#[test]
fn nothing_is_given_back_once_the_family_s_list_or_key_moved_on_or_the_account_locked_while_it_was_made() {
    let m = stand_in(smaller(), &[], upgrade);
    for chain in moved_on(&m.f.h, &m.f.p[0], &m.f.people()) {
        let made = meanwhile(
            move |at| at.commit(Arc::clone(&chain)).unwrap(),
            || m.made_as(2, &m.holding(2), m.given()),
        );
        assert_eq!(made.unwrap(), RosterCall::SyncFirst);
    }
    assert_eq!(error(meanwhile(|at| at.clear(), || m.take_over(m.given()))), NOT_THIS_ACCOUNT);
}

#[test]
fn a_kept_one_goes_out_again_as_it_was_signed_by_somebody_who_does_not_manage_until_its_list_is_there() {
    let m = stand_in(smaller(), &[], upgrade);
    let ledger = m.holding(2);
    let call = staged(m.made_as(2, &ledger, m.given())).unwrap();
    assert_eq!(call.route, ChainRoute::Takeover);
    let me = m.f.p[1].user_id.clone();
    let read = |ledger: &AreaLedger| {
        ledger.outbox_open(GROUP.into(), call.outbox_id.clone(), me.clone(), call.entry.clone()).unwrap()
    };
    let OutboxCall::Send { outbox_id, route, body } = read(&ledger) else { panic!("{:?}", read(&ledger)) };
    assert_eq!((&outbox_id, &route, &body), (&call.outbox_id, &call.route, &call.body));
    // The app was closed meanwhile: another ledger reads the same.
    assert_eq!(read(&m.holding(2)), read(&ledger));
    let sent: Value = serde_json::from_str(&call.body).unwrap();
    m.taken_by(&ledger, 2, Some(&sent));
    assert!(matches!(read(&ledger), OutboxCall::Landed { route: ChainRoute::Takeover, .. }));
    // Another list instead: it can never land.
    let other = m.holding(2);
    other.commit(Arc::clone(&moved_on(&m.f.h, &m.f.p[0], &m.f.people())[0])).unwrap();
    assert!(matches!(read(&other), OutboxCall::Superseded { route: ChainRoute::Takeover, .. }));
}
