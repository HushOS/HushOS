//! Who wrote an item read from the device, by what the last accepted check
//! kept, over the lists of `fixtures/device-ledger-cases.json`. Kim is this
//! account, Maya and Sam the family's others; on list 3 Maya has version 3
//! keys (her Ed25519 key is the one she had) and Sam version 2 ones.

mod common;
#[path = "common/device_ledger.rs"]
mod device_ledger;

use common::groups::*;
use device_ledger::*;
use hushos_core::*;
use serde_json::Value;
use std::sync::Arc;

const FILES: &str = "80558a81-8dfc-8914-8447-0417b55e2ec5";
const ITEM: &str = "0e0e0e0e-0e0e-4e0e-8e0e-0000000000aa";

fn statement() -> MetadataStatement {
    MetadataStatement {
        workspace_id: FILES.into(),
        node_id: ITEM.into(),
        kind: NodeKind::File,
        metadata_version: 1,
    }
}

fn record(signer: &Person, signature: Option<Vec<u8>>) -> ServedRecord {
    ServedRecord {
        statement: RecordStatement::Metadata { statement: statement() },
        key_epoch: Some(2),
        envelope: record_envelope(),
        signer: Some(signer.user_id.clone()),
        signature,
        rekey: None,
    }
}

/* `with`'s signature on the item, said to be `signer`'s. */
fn signed(signer: &Person, with: &Person) -> ServedRecord {
    let signature = metadata_sign(with.keys.signing_seed.to_vec(), statement(), record_envelope());
    record(signer, Some(signature.unwrap()))
}

fn writer(of: &Person, pin: Option<&Person>) -> FamilyPerson {
    let writer = GroupWriter {
        user_id: of.user_id.clone(),
        pinned: pin.map(|keys| WriterPin::of(pinned(keys), None)),
        served: Some(served_keys(of)),
        links: Some(vec![]),
        personal: None,
        gone: false,
        kept: None,
        keys_signature: None,
        pin: None,
    };
    let name = Some(format!("Person {}", of.n));
    FamilyPerson { writer, name, email: Some("someone@example.com".into()), contact: None }
}

/* Kim's judgement, with Sam checked by Kim (or a pin of other keys of his) and Maya on the family's word. */
fn people(sam_pin: Option<&Person>) -> FamilyPeople {
    let (maya, sam, kim) = (person(1), person(2), person(3));
    // Maya's version 3 keys aren't told to this reader: her entry on the list is what speaks for her.
    let mut maya = writer(&maya, None);
    (maya.writer.served, maya.writer.links) = (None, None);
    let current = base64url_decode(kim.served.signing_public_key.clone()).unwrap();
    FamilyPeople {
        reader: RecordReader {
            user_id: kim.user_id,
            keys: TrustedKeys { current, retired: vec![], seen: false, only_version2: vec![] },
            identities: vec![],
        },
        people: vec![maya, writer(&sam, sam_pin)],
        checked: true,
        contacts: "contacts 7".into(),
    }
}

struct Launch {
    shared: Value,
    session: Arc<AreaLedger>,
    ledger: Arc<AreaLedger>,
}

impl Launch {
    /* A session that accepted `list`, and the next launch with the family open from the device at list `open`. */
    fn at(list: usize, open: usize) -> Launch {
        let shared = cases();
        let ledger = launched(&shared);
        open_family(&shared, &ledger, open);
        Launch { session: accepted(&shared, list).0, shared, ledger }
    }

    fn keep(&self, people: FamilyPeople, guard: &str) -> CoreResult<String> {
        let guard = FamilyGuard::Held { pin: guard_of(&self.shared["guards"][guard]) };
        self.session.keep_people(s(&self.shared, "groupId"), people, guard)
    }

    fn open(&self, envelope: &str, contacts: &str) -> CoreResult<FamilyPeople> {
        self.ledger.open_people(s(&self.shared, "groupId"), envelope.into(), contacts.into())
    }

    fn judged(&self, records: Vec<ServedRecord>) -> CoreResult<Vec<RecordVerdict>> {
        self.ledger.device_verdicts(s(&self.shared, "groupId"), FILES.into(), records)
    }

    /* The same records as the session judges them, with the server's word. */
    fn online(&self, people: &FamilyPeople, records: Vec<ServedRecord>) -> Vec<RecordVerdict> {
        let writers: Vec<_> = people.people.iter().map(|person| person.writer.clone()).collect();
        let group = s(&self.shared, "groupId");
        let one = |record| {
            self.session.record_verdict(
                group.clone(),
                people.reader.clone(),
                writers.clone(),
                record,
                None,
                None,
            )
        };
        records.into_iter().map(|record| one(record).unwrap()).collect()
    }
}

fn open_family(shared: &Value, ledger: &AreaLedger, list: usize) {
    let (session, record) = accepted(shared, list);
    let guard = guard_of(&shared["guards"][format!("list {list}")]);
    let kept = keep_all(&session, shared, &guard).unwrap();
    ledger.open_device(s(shared, "groupId"), record, FamilyGuard::Held { pin: guard }, kept).unwrap();
}

fn said(verdicts: &[RecordVerdict]) -> Vec<GroupVerdict> {
    verdicts
        .iter()
        .map(|verdict| match verdict {
            RecordVerdict::Signed { verdict } => verdict.verdict,
            RecordVerdict::Rekeyed { verdict } => panic!("a signed record: {verdict:?}"),
        })
        .collect()
}

#[test]
fn an_item_says_who_wrote_it_as_the_last_check_would_and_the_names_are_there() {
    let launch = Launch::at(3, 3);
    let (maya, sam, kim) = (person(1), person(2), person(3));
    let people = people(Some(&sam));
    let envelope = launch.keep(people.clone(), "list 3").unwrap();
    let opened = launch.open(&envelope, "contacts 7").unwrap();
    let names: Vec<_> = opened.people.iter().map(|person| person.name.as_deref().unwrap()).collect();
    assert_eq!(names, ["Person 1", "Person 2"]);
    let records = || {
        let other = person(9);
        vec![
            signed(&maya, &maya),
            signed(&sam, &sam),
            signed(&kim, &kim),
            record(&sam, None),
            record(&other, None),
        ]
    };
    let verdicts = launch.judged(records()).unwrap();
    assert_eq!(
        said(&verdicts),
        [
            GroupVerdict::Verified,
            GroupVerdict::Verified,
            GroupVerdict::Verified,
            GroupVerdict::Unsigned,
            GroupVerdict::Unsigned
        ]
    );
    // Whose word it is comes with it: the family's for Maya, Kim's own for Sam.
    assert_eq!(verdicts, launch.online(&people, records()));
}

#[test]
fn a_member_whose_keys_differ_from_the_ones_checked_isnt_vouched_for_by_the_family() {
    let launch = Launch::at(3, 3);
    let (sam, before) = (person(2), person_at(2, 2));
    let envelope = launch.keep(people(Some(&before)), "list 3").unwrap();
    launch.open(&envelope, "contacts 7").unwrap();
    assert_eq!(said(&launch.judged(vec![signed(&sam, &sam)]).unwrap()), [GroupVerdict::KeyConflict]);
}

/* Online, whose keys the checked ones are can't be told any more. On the next launch the server hasn't said so yet. */
#[test]
fn that_a_members_account_is_gone_isnt_kept_for_the_next_launch() {
    let launch = Launch::at(3, 3);
    let (sam, before) = (person(2), person_at(2, 2));
    let mut people = people(Some(&before));
    let writer = &mut people.people[1].writer;
    (writer.served, writer.links, writer.gone) = (None, None, true);
    let envelope = launch.keep(people.clone(), "list 3").unwrap();
    launch.open(&envelope, "contacts 7").unwrap();
    let record = || vec![signed(&sam, &sam)];
    assert_eq!(said(&launch.online(&people, record())), [GroupVerdict::UnknownSigner]);
    assert_eq!(said(&launch.judged(record()).unwrap()), [GroupVerdict::Unchecked]);
}

/* Sam, or Kim on another phone, may have new keys since, and somebody may have joined. */
#[test]
fn a_signature_none_of_the_kept_keys_fits_is_unchecked_and_never_said_to_be_bad() {
    let launch = Launch::at(3, 3);
    let (sam, kim, new) = (person(2), person(3), person(4));
    let people = people(Some(&sam));
    let envelope = launch.keep(people.clone(), "list 3").unwrap();
    launch.open(&envelope, "contacts 7").unwrap();
    let records = || vec![signed(&sam, &person_at(2, 2)), signed(&kim, &person_at(3, 2)), signed(&new, &new)];
    let online = said(&launch.online(&people, records()));
    assert_eq!(online, [GroupVerdict::BadSignature, GroupVerdict::BadSignature, GroupVerdict::UnknownSigner]);
    assert_eq!(said(&launch.judged(records()).unwrap()), [GroupVerdict::Unchecked; 3]);
}

#[test]
fn a_rekeyed_item_names_its_writer_and_who_changed_the_key_by_the_items_own_key() {
    let launch = Launch::at(3, 3);
    let (maya, sam) = (person(1), person(2));
    let envelope = launch.keep(people(Some(&sam)), "list 3").unwrap();
    launch.open(&envelope, "contacts 7").unwrap();
    // Sam's words under another key, others in their place, or his signed ones no longer opening, with `by`'s
    // signature as `named`'s.
    let rekeyed = |named: &Person, by: &Person, but: &str| {
        let (old, key) = (vec![7u8; 32], vec![8u8; 32]);
        let ctx = MetadataContext { workspace_id: FILES.into(), node_id: ITEM.into(), metadata_version: 1 };
        let words = NodeMetadata {
            name: "letter.txt".into(),
            mime: None,
            size: None,
            modified: None,
            attributes: Default::default(),
        };
        let origin = metadata_seal(ctx.clone(), old.clone(), words.clone()).unwrap();
        let signature = metadata_sign(sam.keys.signing_seed.to_vec(), statement(), origin.clone()).unwrap();
        let envelope = match but {
            "other words" => {
                metadata_seal(ctx, key.clone(), NodeMetadata { name: "bill.txt".into(), ..words }).unwrap()
            }
            _ => metadata_rekey(ctx, old.clone(), key.clone(), origin.clone()).unwrap(),
        };
        let origin_key = OriginKeyContext {
            workspace_id: FILES.into(),
            node_id: ITEM.into(),
            record: OriginRecord::Metadata { metadata_version: 1 },
            key_epoch: 3,
            origin_envelope: origin.clone(),
        };
        let opening = origin_opening_key(origin.clone(), old).unwrap();
        let mut said = RecordOrigin {
            envelope: origin,
            signer_id: sam.user_id.clone(),
            signature,
            key_envelope: origin_key_wrap(origin_key, key.clone(), opening).unwrap(),
        };
        if but == "a closed origin" {
            *said.key_envelope.last_mut().unwrap() ^= 1;
        }
        let seed = by.keys.signing_seed.to_vec();
        let rekey = ServedRekey {
            signature: metadata_rekey_sign(seed, statement(), 3, envelope.clone(), said.clone()).unwrap(),
            origin: ServedOrigin {
                envelope: said.envelope,
                signer_id: Some(said.signer_id),
                signature: Some(said.signature),
                key_envelope: said.key_envelope,
            },
        };
        (key, ServedRecord { key_epoch: Some(3), envelope, rekey: Some(rekey), ..record(named, None) })
    };
    let sides = |record: &ServedRecord| match launch.judged(vec![record.clone()]).unwrap().remove(0) {
        RecordVerdict::Rekeyed { verdict } => {
            (verdict.origin.verdict, verdict.rekeyer.verdict, verdict.bound)
        }
        other => panic!("a re-keyed record: {other:?}"),
    };
    let (key, record) = rekeyed(&maya, &maya, "");
    // Before its name is read, nothing says the words are the ones Sam signed.
    assert_eq!(sides(&record).2, None);
    let root = read_root(&launch);
    let wrapped = NodeKeyContext {
        workspace_id: FILES.into(),
        node_id: ITEM.into(),
        parent_id: root.0,
        parent_key_epoch: 2,
        key_epoch: 3,
    };
    let node = ServedNodeKey {
        node_id: ITEM.into(),
        parent_id: wrapped.parent_id.clone(),
        parent_key_epoch: 2,
        key_epoch: 3,
        key_envelope: node_wrap(wrapped, root.1, key).unwrap(),
        prev_key_envelope: None,
        prev_key_epoch: None,
        prev_parent_key_epoch: None,
    };
    let group = s(&launch.shared, "groupId");
    let name = launch.ledger.read_device_node(group, FILES.into(), node, 1, record.envelope.clone());
    assert_eq!(name.unwrap().name, "letter.txt");
    assert_eq!(sides(&record), (GroupVerdict::Verified, GroupVerdict::Verified, Some(true)));
    // Somebody whose keys fit nothing kept changed it: Sam still wrote it.
    let (_, record) = rekeyed(&sam, &person_at(2, 2), "");
    assert_eq!(sides(&record), (GroupVerdict::Verified, GroupVerdict::Unchecked, Some(true)));
    // Other words than Sam's: said as it is, for no key of his decides it.
    let (_, record) = rekeyed(&maya, &maya, "other words");
    assert_eq!(sides(&record), (GroupVerdict::BadSignature, GroupVerdict::Verified, Some(false)));
    // What Sam signed doesn't open: only Maya's kept key, which she may have replaced, would hold that against it.
    let (_, record) = rekeyed(&maya, &maya, "a closed origin");
    assert_eq!(sides(&record), (GroupVerdict::Unchecked, GroupVerdict::Verified, None));
}

/* The family's top folder, read from the device: its id, and the key the lists commit to. */
fn read_root(launch: &Launch) -> (String, Vec<u8>) {
    assert_eq!(read(&launch.ledger, &launch.shared, "files").unwrap(), "Family files");
    (s(&launch.shared["rows"]["files"], "id"), root_key_at(FILES, 2))
}

#[test]
fn they_speak_only_beside_the_list_the_contacts_and_the_account_they_were_kept_with() {
    let launch = Launch::at(3, 3);
    let envelope = launch.keep(people(None), "list 3").unwrap();
    let nobody = |launch: &Launch, envelope: &str, contacts: &str, why: &str| {
        assert!(launch.open(envelope, contacts).is_err(), "{why}");
        assert!(launch.judged(vec![record(&person(2), None)]).is_err(), "{why}");
    };
    nobody(&launch, &envelope, "contacts 8", "a contact was checked or changed since");
    nobody(&Launch::at(3, 4), &envelope, "contacts 7", "the member list has moved on");
    let mut bytes = base64url_decode(envelope.clone()).unwrap();
    *bytes.last_mut().unwrap() ^= 1;
    nobody(&launch, &base64url_encode(bytes), "contacts 7", "damaged");
    // The account's signing key was replaced: Kim's own items would read as somebody else's.
    let moved = Launch::at(3, 3);
    let account = &moved.shared["account"];
    let signing = base64url_decode(person_at(3, 2).served.signing_public_key).unwrap();
    moved.ledger.open_account(s(account, "userId"), signing, b(account, "root")).unwrap();
    open_family(&moved.shared, &moved.ledger, 3);
    nobody(&moved, &envelope, "contacts 7", "the account has new keys");
    // Kept as one family's, given as another's.
    let other = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b".to_string();
    assert!(launch.ledger.open_people(other, envelope.clone(), "contacts 7".into()).is_err());
    let closed = Launch::at(3, 3);
    closed.ledger.close_device(s(&closed.shared, "groupId"), None);
    nobody(&closed, &envelope, "contacts 7", "the family isn’t open from the device");
    assert!(launch.open(&envelope, "contacts 7").is_ok());
}

#[test]
fn nobody_speaks_once_the_family_is_closed_or_opened_again_without_them() {
    for again in [false, true] {
        let launch = Launch::at(3, 3);
        let envelope = launch.keep(people(None), "list 3").unwrap();
        launch.open(&envelope, "contacts 7").unwrap();
        let judge = || launch.judged(vec![record(&person(2), None)]);
        assert!(judge().is_ok());
        if again {
            open_family(&launch.shared, &launch.ledger, 3);
        } else {
            launch.ledger.close_device(s(&launch.shared, "groupId"), None);
        }
        assert!(judge().is_err(), "opened again: {again}");
    }
}

#[test]
fn only_the_unlocked_accounts_own_judgement_is_kept_and_not_before_the_guard_is() {
    let launch = Launch::at(4, 4);
    assert_eq!(launch.keep(people(None), "list 3").unwrap_err().to_string(), GUARD_NOT_KEPT);
    let mut sams = people(None);
    sams.reader.user_id = person(2).user_id;
    assert!(launch.keep(sams, "list 4").is_err());
    assert!(launch.keep(people(None), "list 4").is_ok());
}

/*
 * The check answers in the same session. Whichever way it says it, the device's word is gone: with the
 * keys as they are now, what didn't fit is the writer's after all, or it isn't.
 */
#[test]
fn the_checks_answer_replaces_the_devices_word_whichever_way_it_goes() {
    let launch = Launch::at(3, 3);
    let (sam, moved) = (person(2), person_at(2, 2));
    let people = people(None);
    let envelope = launch.keep(people.clone(), "list 3").unwrap();
    launch.open(&envelope, "contacts 7").unwrap();
    let record = || signed(&sam, &moved);
    assert_eq!(said(&launch.judged(vec![record()]).unwrap()), [GroupVerdict::Unchecked]);
    let guard = guard_of(&launch.shared["guards"]["list 3"]);
    serve(&launch.ledger, &launch.shared, 3, &guard).unwrap();
    // The device's rows still draw, but it judges none of them any more, nor when it is opened late.
    assert_eq!(read(&launch.ledger, &launch.shared, "files").unwrap(), "Family files");
    assert!(launch.judged(vec![record()]).is_err());
    assert!(launch.open(&envelope, "contacts 7").is_err());
    let area = &launch.shared["served"]["areas"][0];
    assert_eq!(s(area, "workspaceId"), FILES);
    let group = s(&launch.shared, "groupId");
    launch
        .ledger
        .open_area(group.clone(), FILES.into(), s(area, "idSeed"), 2, area_key_at(FILES, 2), 2)
        .unwrap();
    let online = |writer: GroupWriter| {
        let verdict = launch.ledger.record_verdict(
            group.clone(),
            people.reader.clone(),
            vec![writer],
            record(),
            None,
            None,
        );
        said(&[verdict.unwrap()])[0]
    };
    let as_kept = people.people[1].writer.clone();
    assert_eq!(online(as_kept.clone()), GroupVerdict::BadSignature);
    let (next, link) = succeed(&sam);
    assert_eq!(next.served.signing_public_key, moved.served.signing_public_key);
    let followed = GroupWriter {
        served: Some(served_keys(&next)),
        links: Some(vec![IdentityLink::Succession(link)]),
        ..as_kept
    };
    assert_eq!(online(followed), GroupVerdict::Verified);
}

#[test]
fn a_refused_check_closes_the_devices_word_too() {
    let launch = Launch::at(3, 3);
    let envelope = launch.keep(people(None), "list 3").unwrap();
    launch.open(&envelope, "contacts 7").unwrap();
    let guard = guard_of(&launch.shared["guards"]["list 3, another history"]);
    assert!(serve(&launch.ledger, &launch.shared, 3, &guard).is_err());
    assert!(launch.judged(vec![signed(&person(2), &person(2))]).is_err());
    assert!(launch.open(&envelope, "contacts 7").is_err());
}

/* Sam has left. Kim checked him in person, and his keys are the ones he had: still nobody's word for his work. */
#[test]
fn a_checked_member_who_left_isnt_said_to_be_fine() {
    let (maya, sam, kim) = (person(1), person(2), person(3));
    let mut lists = History::format_2();
    let members = |sams| {
        let maya = maya.entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active);
        vec![maya, sam.entry(&[], 1, sams), kim.entry(&[], 1, MemberStatus::Active)]
    };
    lists.roster(&maya, members(MemberStatus::Active), None);
    lists.roster(&maya, members(MemberStatus::Left), None);
    let everyone = [&maya, &sam, &kim];
    let shared = cases();
    let (session, next) = (launched(&shared), launched(&shared));
    session.use_settings_envelope(kim.user_id.clone(), None, None).unwrap();
    let served = ServedChain {
        after: 0,
        first_keys: lists.key(1),
        rosters: lists.rosters.clone(),
        successions: vec![],
        signer_keys: served_ml_dsa(&everyone),
    };
    let me = OwnIdentities { user_id: kim.user_id.clone(), identities: vec![served_keys(&kim)] };
    let guard = |version| FamilyGuard::Held { pin: pin_of(&lists, version, &everyone) };
    let accepted = session.accept_served(me, GROUP.into(), None, served, guard(1), CHECKED.into()).unwrap();
    let ServedAcceptance::Accepted { record: list, .. } = accepted else { panic!("accepted: {accepted:?}") };
    let area = &shared["served"]["areas"][0];
    session.open_area(GROUP.into(), FILES.into(), s(area, "idSeed"), 2, area_key_at(FILES, 2), 2).unwrap();
    let kept = session.keep_area(GROUP.into(), FILES.into(), "Lindqvist".into(), guard(2)).unwrap();
    let mut people = people(Some(&sam));
    let current = base64url_decode(sam.served.signing_public_key.clone()).unwrap();
    people.people[1].writer.personal =
        Some(TrustedKeys { current, retired: vec![], seen: false, only_version2: vec![] });
    let envelope = session.keep_people(GROUP.into(), people, guard(2)).unwrap();
    next.open_device(GROUP.into(), list, guard(2), vec![kept]).unwrap();
    next.open_people(GROUP.into(), envelope, "contacts 7".into()).unwrap();
    let verdicts = next.device_verdicts(GROUP.into(), FILES.into(), vec![signed(&sam, &sam)]);
    assert_eq!(said(&verdicts.unwrap()), [GroupVerdict::FormerMember]);
}

/* Person 5 is a contact this person checked, with the right signature, whom the family's list doesn't name. */
#[test]
fn a_checked_contact_the_list_doesnt_name_isnt_said_to_be_fine() {
    let launch = Launch::at(3, 3);
    let five = person(5);
    let mut people = people(None);
    let mut contact = writer(&five, Some(&five));
    let current = base64url_decode(five.served.signing_public_key.clone()).unwrap();
    contact.writer.personal =
        Some(TrustedKeys { current, retired: vec![], seen: false, only_version2: vec![] });
    people.people.push(contact);
    let envelope = launch.keep(people.clone(), "list 3").unwrap();
    launch.open(&envelope, "contacts 7").unwrap();
    let records = || vec![signed(&five, &five), record(&five, None)];
    assert_eq!(said(&launch.online(&people, records())), [GroupVerdict::Verified, GroupVerdict::Unsigned]);
    assert_eq!(said(&launch.judged(records()).unwrap()), [GroupVerdict::Unchecked, GroupVerdict::Unsigned]);
}

/* Records of a folder judged as another's, whose family may be another. */
#[test]
fn a_record_is_judged_only_in_its_own_folder() {
    let launch = Launch::at(3, 3);
    let envelope = launch.keep(people(None), "list 3").unwrap();
    launch.open(&envelope, "contacts 7").unwrap();
    let mut elsewhere = signed(&person(2), &person(2));
    elsewhere.statement = RecordStatement::Metadata {
        statement: MetadataStatement {
            workspace_id: "24fc87b4-0743-82c0-bec7-d54b04bea48b".into(),
            ..statement()
        },
    };
    assert!(launch.judged(vec![elsewhere]).is_err());
}
