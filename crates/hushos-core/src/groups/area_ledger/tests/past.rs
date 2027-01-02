//! A file's past keys in a family folder: in a member's walk, for another member who reads an earlier version,
//! and put right by a manager's walk. What becomes of each key is the shared cases' (tests/past_cases.rs).

use super::*;
use crate::drive::history::{
    history_entry_open, history_entry_seal, history_sign_list, HistoryCloses, HistoryEntry,
    HistoryEntryContext, HistoryList, ListSigner,
};
use crate::drive::past::{Listed, PastKey, VersionRead, VersionToRead};
use crate::drive::replaced::{ReplacedAnswer, ReplacedVerdict};
use crate::drive::ring::{
    digest_of, line_of, EndingKey, FileHistory, FileHistoryBefore, PastKeyClosed, PastKeyEntry, PastKeyRing,
};
use crate::groups::group_verdicts::Judge;
use crate::groups::replaced_look::ReplacedLook;
use crate::history_key_id;
use crate::primitives::bytes::encode;
use serde_json::{json, Value};

/* The key a file had for its first version, and the one it has now. */
const FIRST: [u8; 32] = [0x61; 32];
const HAD: [u8; 32] = [0x63; 32];
const NOW: [u8; 32] = [0x62; 32];
const AT: u64 = 7;

fn id_of(key: &[u8]) -> Vec<u8> {
    history_key_id(key.to_vec().into()).unwrap()
}

fn line(version: &RotatingVersion) -> Vec<u8> {
    line_of(version).unwrap().expect("a signed version")
}

/* The list of `key`, of these lines, as person `by` signs it: the signature, and what an entry names it by. */
fn closed(f: &Family, key: &[u8], lines: &[u8], by: usize) -> (PastKeyClosed, Vec<u8>) {
    let list = HistoryList {
        version: 1,
        workspace_id: AREA.into(),
        node_id: node(FILE),
        closes: HistoryCloses::Key { key_id: id_of(key) },
        signer_id: f.id(by),
        signer_key_version: 1,
    };
    let count = (lines.len() / 32) as u64;
    let signed = history_sign_list(list, count, digest_of(lines), f.seed(by).into()).unwrap();
    let closed = PastKeyClosed {
        listed: lines.to_vec(),
        signer_id: f.id(by),
        signer_key_version: 1,
        signature: signed.signature,
    };
    (closed, signed.statement_digest)
}

fn entry_at(key: &[u8], epoch: u64) -> HistoryEntryContext {
    HistoryEntryContext {
        workspace_id: AREA.into(),
        node_id: node(FILE),
        key_id: id_of(key),
        key_epoch: epoch,
    }
}

/* The entry of `key` under the file's key of `epoch`, naming `list`. */
fn entry(key: &[u8], under: &[u8], epoch: u64, list: Option<Vec<u8>>) -> Vec<u8> {
    let holds = HistoryEntry { key: key.to_vec().into(), list, upgrade: None, reserved: None };
    history_entry_seal(entry_at(key, epoch), under.to_vec().into(), holds).unwrap()
}

/* What the entry a walk made of `key` holds, opened with the file's new key. */
fn holds(rotated: &RotatedNode, key: &[u8], f: &Family) -> Option<HistoryEntry> {
    let fresh = reading_ledger(f, rotated, 3, 4).node_key(AREA.into(), node(FILE)).unwrap().key;
    let ring = rotated.ring.as_ref().expect("a file's past keys");
    let made = ring.entries.iter().find(|entry| entry.key_id == id_of(key)).expect("left out");
    let envelope = made.key_envelope.clone()?;
    Some(history_entry_open(entry_at(key, 3), fresh, envelope).unwrap())
}

/* The file at `NOW`, epoch 2, which its first version isn't under: that key ends in the next change. */
fn file(f: &Family) -> RotatingNode {
    let mut file = file_node(f, &NOW, 2, 2, Some(2));
    file.versions = vec![version_by(f, 2, &NOW, Some(2))];
    file
}

fn ready(f: &Family, n: usize) -> Arc<AreaLedger> {
    let ledger = f.ledger(n);
    ledger.use_past_signers(GROUP.into(), AREA.into(), f.reader(n), f.writers(), 1, None).unwrap();
    ledger
}

/* Version 1 as the server has it after a walk that closed its key: with the entry made, and the list it was given. */
fn first_version(
    ring: &PastKeyRing,
    version: &RotatingVersion,
    listed: Vec<u8>,
    by: String,
) -> VersionToRead {
    let key_id = id_of(&NOW);
    let made = |id: &Vec<u8>| ring.entries.iter().find(|entry| entry.key_id == *id).unwrap().clone();
    VersionToRead {
        workspace_id: AREA.into(),
        node_id: node(FILE),
        version: version.clone(),
        plaintext_size: None,
        past_key: Some(PastKey {
            key_envelope: made(&key_id).key_envelope,
            key_epoch: 3,
            of_epoch: Some(2),
            listed,
            signer_id: by,
            signer_key_version: 1,
            signature: ring.closes.iter().find(|close| close.key_id == key_id).unwrap().signature.clone(),
            key_id,
        }),
        content_root: None,
    }
}

#[test]
fn what_one_member_s_walk_closes_another_reads_with_its_writer() {
    let f = family();
    // Two versions under the key that ends: the present one, which the walk seals again, and one from before.
    let earlier = version_by(&f, 1, &NOW, Some(2));
    let listed = line(&earlier);
    let ending = EndingKey { key_id: id_of(&NOW), count: 1, digest: digest_of(&listed), listed: None };
    let history = FileHistory { open: vec![ending], ..FileHistory::default() };
    let work = RotatingNode { history: Some(history), ..file(&f) };

    // Never without saying who may close a key: the walk says nothing of the past it was served.
    assert!(f.ledger(1).rotate_node(AREA.into(), work.clone(), 3, f.seed(1)).is_err());
    let rotated = ready(&f, 1).rotate_node(AREA.into(), work, 3, f.seed(1)).unwrap();
    let ring = rotated.ring.clone().unwrap();
    assert_eq!((ring.entries.len(), ring.closes.len(), rotated.versions.len()), (1, 1, 1));
    assert!(!rotated.past_from_replaced && !ring.from_before);

    let reading = reading_ledger(&f, &rotated, 3, 4);
    let read = |served: VersionToRead, writers: Vec<GroupWriter>| -> VersionRead {
        reading.version_read(GROUP.into(), f.reader(4), writers, served, 3, None, None).unwrap()
    };
    let served = first_version(&ring, &earlier, listed.clone(), f.id(1));
    let found = read(served.clone(), f.writers());
    assert_eq!(found.content.as_ref().unwrap().key, vec![1; 32]);
    assert_eq!(found.verdict, RecordVerdict::Signed { verdict: side(GroupVerdict::Verified, true) });
    assert_eq!((found.listed, found.confirmed), (Some(Listed::Listed), true));
    assert_eq!(found.restore_as, Some(Integrity::Verified));

    // Another record in its place, its writer's own: it opens, and nobody can say that it is as old as it says.
    let other = version_by(&f, 1, &NOW, Some(2));
    let found = read(first_version(&ring, &other, listed.clone(), f.id(1)), f.writers());
    assert_eq!((found.listed, found.confirmed), (Some(Listed::Unlisted), false));
    assert!(found.content.is_some() && found.verdict == read(served.clone(), f.writers()).verdict);
    assert_eq!(found.restore_as, Some(Integrity::Resealed));

    // Said to be closed by another member, or by nobody of the family.
    for by in [f.id(2), "0f0f0f0f-0000-4000-8000-0000000000ff".into()] {
        let found = read(first_version(&ring, &earlier, listed.clone(), by), f.writers());
        assert_eq!(found.listed, Some(Listed::Unlisted));
    }
    // Not by a key of whoever closed it, as far as is known: they may have had another while their earlier ones
    // aren't loaded here, and nothing is copied while that can't be told.
    let mut signed = served.clone();
    signed.past_key.as_mut().unwrap().signature[0] ^= 1;
    assert_eq!(read(signed.clone(), f.writers()).listed, Some(Listed::Unlisted));
    let known = f.writers().into_iter().filter(|writer| writer.user_id != f.id(1)).collect();
    let found = read(signed, known);
    assert_eq!((found.listed, found.confirmed, found.restore_as), (Some(Listed::Unchecked), false, None));
    assert!(found.content.is_some());

    // Whoever closed it has had new keys since: their own list still counts.
    let mut renewed = f.reader(1);
    let current = std::mem::replace(&mut renewed.keys.current, f.keys(2).current);
    renewed.keys.retired.push(current);
    let own = reading_ledger(&f, &rotated, 3, 1);
    own.open_account(f.id(1), renewed.keys.current.clone(), vec![9; 32]).unwrap();
    let found = own.version_read(GROUP.into(), renewed, f.writers(), served.clone(), 3, None, None).unwrap();
    assert_eq!(found.listed, Some(Listed::Listed));

    // The present version is under the file's own key: no list is asked for.
    let present = VersionToRead {
        version: RotatingVersion {
            envelope: rotated.versions[0].record.envelope.clone(),
            signer: Some(f.id(1)),
            signature: None,
            rekey: served_after(&f, &file(&f), &rotated, 3, 1).remove(1).rekey,
            ..earlier.clone()
        },
        ..served
    };
    let present = VersionToRead {
        version: RotatingVersion {
            version_id: version_id(2),
            object_id: object_id(2),
            ..present.version.clone()
        },
        ..present
    };
    let found = read(present, f.writers());
    assert_eq!((found.listed, found.confirmed), (None, true));
}

#[test]
fn a_past_key_that_came_without_its_entry_is_taken_with_a_list_of_who_is_a_member_now() {
    let f = family();
    let under_first = line(&version_by(&f, 1, &FIRST, Some(2)));
    let before = file_node(&f, &FIRST, 1, 2, Some(2));
    // The file's keys are here from a look: its present one, and that of before.
    let ledger = ready(&f, 1);
    let kept = ledger.judge_kept(AREA.into(), kept_page(&f, &file(&f), &[&before]), None).unwrap();
    let walker = f.people[0].keys.clone();
    let made = |ledger: &AreaLedger, by: usize| {
        let (closed, digest) = closed(&f, &FIRST, &under_first, by);
        let of_then = PastKeyEntry {
            key_id: id_of(&FIRST),
            key_envelope: None,
            key_epoch: 2,
            of_epoch: Some(1),
            closed: Some(closed),
        };
        let history = FileHistory { entries: vec![of_then], ..FileHistory::default() };
        let work = RotatingNode { history: Some(history), ..file(&f) };
        let kept = Arc::clone(&kept);
        let rotated = ledger.rotate_node_with_kept(AREA.into(), work, 3, walker.clone(), None, kept);
        let rotated = rotated.unwrap().node;
        ledger.rotate_drop(AREA.into(), vec![node(FILE)]);
        (holds(&rotated, &FIRST, &f).map(|entry| (entry.key.to_vec(), entry.list)), digest)
    };
    let (by_member, digest) = made(&ledger, 2);
    assert_eq!(by_member, Some((FIRST.to_vec(), Some(digest))));
    // Person 3 has left: the versions under it open, and none is confirmed.
    assert_eq!(made(&ledger, 3).0, Some((FIRST.to_vec(), None)));
    // Whose signature it is can't be told here: it stays without an entry, for a device that can.
    let known = f.writers().into_iter().filter(|writer| writer.user_id != f.id(2)).collect();
    let ledger = f.ledger(1);
    ledger.use_past_signers(GROUP.into(), AREA.into(), f.reader(1), known, 1, None).unwrap();
    assert_eq!(made(&ledger, 2).0, None);
}

/* A manager's look at the file after person 2's batch: what is there now, its key of before, and what was replaced of it. */
fn judged(
    f: &Family,
    ledger: &AreaLedger,
    (now, before): (&RotatingNode, &RotatingNode),
    versions: &[Value],
    parts: Value,
    past: Value,
) -> ReplacedVerdict {
    let mut page: Value = serde_json::from_str(&kept_page(f, now, &[])).unwrap();
    page["items"][0]["node"]["kind"] = json!("file");
    page["above"][0]["node"]["kind"] = json!("folder");
    page["items"][0]["versions"] = json!(versions);
    page["items"][0]["replaced"] = json!({
        "keys": [{
            "keyEpoch": 1, "keyEnvelope": encode(&before.key_envelope),
            "parentId": before.parent_id, "parentKeyEpoch": 2,
        }],
        "parts": parts,
    });
    page["items"][0]["past"] = past;
    page["replacedSteps"] = json!([]);
    page["grants"] = json!([]);
    let grantees = vec![f.people[0].keys.clone()];
    let looks = ledger.judge_replaced(
        GROUP.into(),
        AREA.into(),
        f.reader(1),
        f.writers(),
        grantees,
        page.to_string(),
        false,
        None,
        None,
    );
    match looks.unwrap().remove(0) {
        ReplacedLook::Settled { verdict } => verdict,
        asked => panic!("{asked:?}"),
    }
}

fn row(f: &Family, version: &RotatingVersion, earlier: bool) -> Value {
    let by = version.signer.as_ref().map(|id| json!({ "id": id, "name": "Someone" }));
    assert!(version.rekey.is_none() && f.people.len() == 4);
    json!({
        "id": version.version_id, "objectId": version.object_id, "contentSuite": version.content_suite,
        "contentKeyEnvelope": encode(&version.envelope), "plaintextSize": "100",
        "contentNonce": encode(&[5u8; 16]), "earlier": earlier, "signer": by,
        "signature": version.signature.as_deref().map(encode), "rekey": null,
    })
}

#[test]
fn a_manager_s_walk_signs_a_list_again_that_leaves_a_version_out() {
    let f = family();
    // Person 2's batch gave the file its present key, and closed the first one without the version under it.
    let earlier = version_by(&f, 1, &FIRST, Some(4));
    let mut now = file(&f);
    now.change_seq = Some(AT);
    let (without, digest) = closed(&f, &FIRST, &[], 2);
    let served = entry(&FIRST, &NOW, 2, Some(digest));
    let page = json!({
        "entries": [{
            "keyId": encode(&id_of(&FIRST)), "keyEnvelope": encode(&served), "keyEpoch": 2, "ofEpoch": 1,
            "waits": true, "listed": "", "signerId": f.id(2), "signerKeyVersion": 1,
            "signature": encode(&without.signature), "rest": "",
        }],
        "kept": [],
        // As the server sends it: the version is beside it, and only named here.
        "versions": [{ "id": version_id(1), "keyId": encode(&id_of(&FIRST)) }],
    });
    let ledger = ready(&f, 1);
    let rows = [row(&f, &now.versions[0], false), row(&f, &earlier, true)];
    let was = file_node(&f, &FIRST, 1, 2, Some(2));
    let verdict = judged(&f, &ledger, (&now, &was), &rows, json!([]), page);
    assert!(verdict.past, "{verdict:?}");
    let ReplacedAnswer::PutBack { key: false, name: None, versions, .. } = &verdict.answer else {
        panic!("{verdict:?}")
    };
    assert!(versions.is_empty());

    let entries = vec![PastKeyEntry {
        key_id: id_of(&FIRST),
        key_envelope: Some(served),
        key_epoch: 2,
        of_epoch: Some(1),
        closed: None,
    }];
    let history = FileHistory { entries, ..FileHistory::default() };
    let work = RotatingNode { history: Some(history), ..now };
    // Nor in a change that carries no past keys: nothing of them is said to have gone back.
    let alone = RotatingNode { history: None, ..work.clone() };
    let alone = ledger.rotate_node(AREA.into(), alone, 3, f.seed(1)).unwrap();
    assert!(alone.ring.is_none() && !alone.past_from_replaced);
    ledger.rotate_drop(AREA.into(), vec![node(FILE)]);
    // Only for the item as it was compared: another change number carries what is there.
    let later = RotatingNode { change_seq: Some(AT + 1), ..work.clone() };
    let as_it_was = ledger.rotate_node(AREA.into(), later, 3, f.seed(1)).unwrap();
    assert!(!as_it_was.past_from_replaced && as_it_was.ring.unwrap().closes.is_empty());
    ledger.rotate_drop(AREA.into(), vec![node(FILE)]);
    // Nor for one given a key again, with what it had before the change: what was compared isn't in it.
    let mut again = work.clone();
    let of_then = again.history.as_mut().unwrap();
    of_then.before = Some(FileHistoryBefore { entries: of_then.entries.clone(), open: vec![], key_epoch: 2 });
    of_then.from_before = true;
    let again = ledger.rotate_node(AREA.into(), again, 3, f.seed(1)).unwrap();
    let ring = again.ring.unwrap();
    assert!(ring.from_before && ring.closes.is_empty() && !again.past_from_replaced);
    ledger.rotate_drop(AREA.into(), vec![node(FILE)]);

    let rotated = ledger.rotate_node(AREA.into(), work, 3, f.seed(1)).unwrap();
    assert!(rotated.past_from_replaced);
    let (right, digest) = closed(&f, &FIRST, &line(&earlier), 1);
    let ring = rotated.ring.clone().unwrap();
    assert_eq!(ring.closes.len(), 1);
    assert_eq!((&ring.closes[0].key_id, &ring.closes[0].signature), (&id_of(&FIRST), &right.signature));
    assert_eq!(holds(&rotated, &FIRST, &f).unwrap().list, Some(digest));
}

#[test]
fn an_earlier_version_goes_back_before_what_is_wrong_of_the_lists() {
    let f = family();
    // Of a version under the first key, person 2's batch left a record that opens for nobody, and its list with it.
    let before = version_by(&f, 1, &FIRST, Some(4));
    let lost = RotatingVersion { envelope: vec![7; before.envelope.len()], ..before.clone() };
    let mut now = file(&f);
    now.change_seq = Some(AT);
    let (of_it, digest) = closed(&f, &FIRST, &[], 2);
    let served = entry(&FIRST, &NOW, 2, Some(digest));
    let page = json!({
        "entries": [{
            "keyId": encode(&id_of(&FIRST)), "keyEnvelope": encode(&served), "keyEpoch": 2, "ofEpoch": 1,
            "waits": true, "listed": "", "signerId": f.id(2), "signerKeyVersion": 1,
            "signature": encode(&of_it.signature), "rest": encode(&line(&version_by(&f, 3, &FIRST, Some(4)))),
        }],
        "kept": [],
        "versions": [],
    });
    let part = json!([{
        "metadataVersion": null, "versionId": version_id(1), "keyEpoch": 1,
        "envelope": encode(&before.envelope), "replacedBy": [{ "id": f.id(2), "name": "Bob" }],
        "signer": { "id": f.id(4), "name": "Someone" },
        "signature": before.signature.as_deref().map(encode), "rekey": null,
    }]);
    let ledger = ready(&f, 1);
    let rows = [row(&f, &now.versions[0], false), row(&f, &lost, true)];
    let was = file_node(&f, &FIRST, 1, 2, Some(2));
    let verdict = judged(&f, &ledger, (&now, &was), &rows, part, page);
    let ReplacedAnswer::PutBack { versions, .. } = &verdict.answer else { panic!("{verdict:?}") };
    assert_eq!((versions, verdict.past), (&vec![version_id(1)], true));

    let work = RotatingNode { history: Some(FileHistory::default()), ..now.clone() };
    let rotated = ledger.rotate_node(AREA.into(), work, 3, f.seed(1)).unwrap();
    // Sealed under the file's new key beside the present one; the list waits for the look after this.
    let ids: Vec<_> = rotated.versions.iter().map(|v| (v.version_id.clone(), v.from_replaced)).collect();
    assert_eq!(ids, [(version_id(2), false), (version_id(1), true)]);
    assert!(!rotated.past_from_replaced);
    let fresh = reading_ledger(&f, &rotated, 3, 4).node_key(AREA.into(), node(FILE)).unwrap().key.to_vec();
    let envelope = rotated.versions[1].record.envelope.clone();
    assert_eq!(version_open(version_ctx(1), 3, fresh, envelope, None).unwrap().key, vec![1; 32]);
    ledger.rotate_drop(AREA.into(), vec![node(FILE)]);

    // In a change that carries no past keys, the version isn't the walk's at all.
    let rotated = ledger.rotate_node(AREA.into(), now, 3, f.seed(1)).unwrap();
    assert_eq!((rotated.versions.len(), rotated.ring), (1, None));
}

#[test]
fn a_key_that_goes_back_goes_with_the_past_of_before_the_change() {
    let f = family();
    // Under the key the file had: the entry of the first one, and an earlier version that is on no list yet.
    let (under_first, digest) = closed(&f, &FIRST, &[], 2);
    let of_first = entry(&FIRST, &HAD, 1, Some(digest.clone()));
    let first = |key_envelope: Vec<u8>, key_epoch: u64| PastKeyEntry {
        key_id: id_of(&FIRST),
        key_envelope: Some(key_envelope),
        key_epoch,
        of_epoch: Some(1),
        closed: Some(under_first.clone()),
    };
    let listed = line(&version_by(&f, 3, &HAD, Some(2)));
    let ending = EndingKey { key_id: id_of(&HAD), count: 1, digest: digest_of(&listed), listed: None };
    // Person 2's batch then left a key nobody has, and the past under that.
    let mut before = file_node(&f, &HAD, 1, 2, Some(2));
    before.versions = vec![version_by(&f, 1, &HAD, Some(2))];
    let mut now = RotatingNode { key_epoch: 2, key_envelope: vec![7; 72], ..before.clone() };
    now.metadata_envelope = vec![7; before.metadata_envelope.len()];
    now.versions[0].envelope = vec![7; before.versions[0].envelope.len()];
    now.change_seq = Some(AT);
    let history = FileHistory {
        entries: vec![first(vec![7; of_first.len()], 2)],
        before: Some(FileHistoryBefore {
            entries: vec![first(of_first, 1)],
            open: vec![ending],
            key_epoch: 1,
        }),
        ..FileHistory::default()
    };

    let part =
        |version: Option<u64>, of: Option<&RotatingVersion>, envelope: &[u8], signature: &Option<Vec<u8>>| {
            json!({
                "metadataVersion": version, "versionId": of.map(|of| &of.version_id), "keyEpoch": 1,
                "envelope": encode(envelope), "replacedBy": [{ "id": f.id(2), "name": "Bob" }],
                "signer": { "id": f.id(2), "name": "Bob" },
                "signature": signature.as_deref().map(encode), "rekey": null,
            })
        };
    let kept = &before.versions[0];
    let parts = json!([
        part(Some(1), None, &before.metadata_envelope, &before.metadata_signature),
        part(None, Some(kept), &kept.envelope, &kept.signature),
    ]);
    let ledger = ready(&f, 1);
    let rows = [row(&f, &now.versions[0], false)];
    let verdict = judged(&f, &ledger, (&now, &before), &rows, parts, Value::Null);
    assert!(matches!(verdict.answer, ReplacedAnswer::PutBack { key: true, .. }), "{verdict:?}");

    // By itself, and beside a look at what is kept, which called another key right than the comparison did.
    let other = file_node(&f, &NOW, 2, 2, Some(2));
    let unopened = RotatingNode { key_envelope: vec![7; 72], ..other.clone() };
    let looked = ledger.judge_kept(AREA.into(), kept_page(&f, &unopened, &[&other]), None).unwrap();
    let work = RotatingNode { history: Some(history), ..now };
    for looked in [None, Some(looked)] {
        let rotated = match looked {
            None => ledger.rotate_node(AREA.into(), work.clone(), 3, f.seed(1)).unwrap(),
            Some(looked) => {
                let walker = f.people[0].keys.clone();
                let rotated =
                    ledger.rotate_node_with_kept(AREA.into(), work.clone(), 3, walker, None, looked);
                rotated.unwrap().node
            }
        };
        let ring = rotated.ring.clone().unwrap();
        assert!(ring.from_before && crate::past_keys_whole(ring.clone()));
        let of_first = holds(&rotated, &FIRST, &f).unwrap();
        assert_eq!((of_first.key.to_vec(), of_first.list.as_ref()), (FIRST.to_vec(), Some(&digest)));
        // The key that went back ends in this change, with the version that was under it.
        let (list, of_had) = closed(&f, &HAD, &listed, 1);
        assert_eq!(ring.closes.len(), 1);
        assert_eq!((&ring.closes[0].key_id, &ring.closes[0].signature), (&id_of(&HAD), &list.signature));
        assert_eq!(holds(&rotated, &HAD, &f).unwrap().list, Some(of_had));
        ledger.rotate_drop(AREA.into(), vec![node(FILE)]);
    }
}

#[test]
fn a_key_and_what_a_comparison_found_of_the_past_keys_go_back_together() {
    let f = family();
    // Person 2's batch left the file a key nobody has, and the entry of its first key under that.
    let (under_first, digest) = closed(&f, &FIRST, &[], 2);
    let of_first = entry(&FIRST, &HAD, 1, Some(digest.clone()));
    let before = file_node(&f, &HAD, 1, 2, Some(2));
    let mut now = RotatingNode { key_epoch: 2, key_envelope: vec![7; 72], ..before.clone() };
    now.metadata_envelope = vec![7; before.metadata_envelope.len()];
    now.change_seq = Some(AT);
    let page = json!({
        "entries": [{
            "keyId": encode(&id_of(&FIRST)), "keyEnvelope": encode(&vec![7; of_first.len()]), "keyEpoch": 2,
            "ofEpoch": 1, "waits": false, "listed": "", "signerId": f.id(2), "signerKeyVersion": 1,
            "signature": encode(&under_first.signature), "rest": "",
        }],
        "kept": [{
            "keyId": encode(&id_of(&FIRST)), "keyEnvelope": encode(&of_first), "keyEpoch": 1, "since": false,
        }],
        "versions": [],
    });
    let name = json!({
        "metadataVersion": 1, "versionId": null, "keyEpoch": 1,
        "envelope": encode(&before.metadata_envelope), "replacedBy": [{ "id": f.id(2), "name": "Bob" }],
        "signer": { "id": f.id(2), "name": "Bob" },
        "signature": before.metadata_signature.as_deref().map(encode), "rekey": null,
    });
    let ledger = ready(&f, 1);
    let verdict = judged(&f, &ledger, (&now, &before), &[], json!([name]), page);
    assert!(matches!(verdict.answer, ReplacedAnswer::PutBack { key: true, .. }), "{verdict:?}");
    assert!(verdict.past);

    let first = |key_envelope: Vec<u8>, key_epoch: u64| PastKeyEntry {
        key_id: id_of(&FIRST),
        key_envelope: Some(key_envelope),
        key_epoch,
        of_epoch: Some(1),
        closed: Some(under_first.clone()),
    };
    // What was found stands for the entries as they are, so those of before aren't taken as well.
    let history = FileHistory {
        entries: vec![first(vec![7; of_first.len()], 2)],
        before: Some(FileHistoryBefore { entries: vec![first(of_first, 1)], open: vec![], key_epoch: 1 }),
        ..FileHistory::default()
    };
    let work = RotatingNode { history: Some(history), ..now };
    let rotated = ledger.rotate_node(AREA.into(), work, 3, f.seed(1)).unwrap();
    assert!(rotated.past_from_replaced && !rotated.ring.as_ref().unwrap().from_before);
    let of_first = holds(&rotated, &FIRST, &f).unwrap();
    assert_eq!((of_first.key.to_vec(), of_first.list), (FIRST.to_vec(), Some(digest)));
}

#[test]
fn what_a_comparison_found_of_a_past_key_stands_before_the_list_served_with_it() {
    let f = family();
    // Person 3, who has left since, closed the first key; a batch then took the file along without that key's entry.
    let earlier = version_by(&f, 1, &FIRST, Some(2));
    let (under_first, digest) = closed(&f, &FIRST, &line(&earlier), 3);
    let of_first = entry(&FIRST, &HAD, 1, Some(digest.clone()));
    let mut now = file(&f);
    now.change_seq = Some(AT);
    let page = json!({
        "entries": [{
            "keyId": encode(&id_of(&FIRST)), "keyEnvelope": null, "keyEpoch": 2, "ofEpoch": 1, "waits": false,
            "listed": "", "signerId": f.id(3), "signerKeyVersion": 1,
            "signature": encode(&under_first.signature), "rest": "",
        }],
        "kept": [{
            "keyId": encode(&id_of(&FIRST)), "keyEnvelope": encode(&of_first), "keyEpoch": 1, "since": false,
        }],
        "versions": [{ "id": version_id(1), "keyId": encode(&id_of(&FIRST)) }],
    });
    let ledger = ready(&f, 1);
    let rows = [row(&f, &now.versions[0], false), row(&f, &earlier, true)];
    let before = file_node(&f, &HAD, 1, 2, Some(2));
    assert!(judged(&f, &ledger, (&now, &before), &rows, json!([]), page).past);

    // A look has the first key too, and by the list alone it would be sealed without one: whoever signed that has left.
    let had = file_node(&f, &FIRST, 1, 2, Some(2));
    let kept = ledger.judge_kept(AREA.into(), kept_page(&f, &now, &[&had]), None).unwrap();
    let entries = vec![PastKeyEntry {
        key_id: id_of(&FIRST),
        key_envelope: None,
        key_epoch: 2,
        of_epoch: Some(1),
        closed: Some(under_first),
    }];
    let history = FileHistory { entries, ..FileHistory::default() };
    let work = RotatingNode { history: Some(history), ..now };
    let walker = f.people[0].keys.clone();
    let rotated = ledger.rotate_node_with_kept(AREA.into(), work, 3, walker, None, kept).unwrap().node;
    let found = holds(&rotated, &FIRST, &f).unwrap();
    assert_eq!((found.key.to_vec(), found.list), (FIRST.to_vec(), Some(digest)));
}

#[test]
fn a_list_no_entry_names_is_taken_in_a_comparison_only_from_a_member_of_now() {
    let f = family();
    let earlier = version_by(&f, 1, &FIRST, Some(4));
    let mut now = file(&f);
    now.change_seq = Some(AT);
    let was = file_node(&f, &FIRST, 1, 2, Some(2));
    // The first key was closed by a device that didn't have it, with all there is on the list.
    let made = |by: usize| {
        let (closed, digest) = closed(&f, &FIRST, &line(&earlier), by);
        let page = json!({
            "entries": [{
                "keyId": encode(&id_of(&FIRST)), "keyEnvelope": null, "keyEpoch": 2, "ofEpoch": 1,
                "waits": true, "listed": encode(&closed.listed), "signerId": f.id(by), "signerKeyVersion": 1,
                "signature": encode(&closed.signature), "rest": "",
            }],
            "kept": [],
            "versions": [{ "id": version_id(1), "keyId": encode(&id_of(&FIRST)) }],
        });
        let ledger = ready(&f, 1);
        let rows = [row(&f, &now.versions[0], false), row(&f, &earlier, true)];
        assert!(judged(&f, &ledger, (&now, &was), &rows, json!([]), page).past);
        let entries = vec![PastKeyEntry {
            key_id: id_of(&FIRST),
            key_envelope: None,
            key_epoch: 2,
            of_epoch: Some(1),
            closed: Some(closed),
        }];
        let history = FileHistory { entries, ..FileHistory::default() };
        let work = RotatingNode { history: Some(history), ..now.clone() };
        let rotated = ledger.rotate_node(AREA.into(), work, 3, f.seed(1)).unwrap();
        let closes = rotated.ring.as_ref().unwrap().closes.len();
        (closes, holds(&rotated, &FIRST, &f).unwrap().list == Some(digest))
    };
    assert_eq!(made(2), (0, true));
    // Person 3 has left: this device signs what it found under the key itself.
    assert_eq!(made(3), (1, false));
}

#[test]
fn a_file_served_with_a_past_key_as_its_own_ends_the_one_a_look_called_right() {
    let f = family();
    let own = file(&f);
    let swapped =
        RotatingNode { key_envelope: file_node(&f, &FIRST, 2, 2, Some(2)).key_envelope, ..own.clone() };
    let ledger = ready(&f, 1);
    let kept = ledger.judge_kept(AREA.into(), kept_page(&f, &swapped, &[&own]), None).unwrap();
    let entries = vec![PastKeyEntry {
        key_id: id_of(&FIRST),
        key_envelope: Some(entry(&FIRST, &NOW, 2, None)),
        key_epoch: 2,
        of_epoch: Some(1),
        closed: None,
    }];
    let unnamed = vec![version_by(&f, 1, &NOW, Some(2))];
    let history = FileHistory { entries, unnamed, ..FileHistory::default() };
    let work = RotatingNode { history: Some(history), ..swapped };
    let walker = f.people[0].keys.clone();
    let rotated = ledger.rotate_node_with_kept(AREA.into(), work, 3, walker, None, kept).unwrap().node;
    let ring = rotated.ring.clone().unwrap();
    assert!(crate::past_keys_whole(ring.clone()));
    assert_eq!(ring.closes.iter().map(|close| &close.key_id).collect::<Vec<_>>(), [&id_of(&NOW)]);
    assert_eq!(holds(&rotated, &FIRST, &f).unwrap().key.to_vec(), FIRST);
}

#[test]
fn nothing_is_told_of_who_closed_a_key_while_the_family_s_list_can_t_be_read() {
    let f = family();
    let judge = |reading: GroupReading| {
        Judge::new(GROUP.into(), AREA.into(), reading, HashMap::new(), f.reader(1), f.writers(), None)
    };
    let of = |judge: Judge, by: usize| judge.list_signer(&f.id(by));
    // They may be on it: nobody is said to have no say.
    assert_eq!(of(judge(GroupReading::Unavailable), 2), ListSigner::Unchecked);
    let stranger = "0f0f0f0f-0000-4000-8000-0000000000ff";
    assert_eq!(judge(GroupReading::Unavailable).list_signer(stranger), ListSigner::Unchecked);
    // This account's own keys are known all the same.
    assert!(matches!(of(judge(GroupReading::Unavailable), 1), ListSigner::Known { links_loaded: true, .. }));
}

#[test]
fn who_may_close_a_key_goes_with_the_folder_and_what_is_known_of_them_changes_the_reach() {
    let f = family();
    let work = RotatingNode { history: Some(FileHistory::default()), ..file(&f) };
    let ledger = ready(&f, 1);
    ledger.lock().drop_workspace(AREA);
    open(&ledger, 2, 2);
    ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
    assert!(ledger.rotate_node(AREA.into(), work, 3, f.seed(1)).is_err());

    let reach = |writers| ledger.replaced_reach_by(AREA.into(), 1, writers).unwrap();
    let all = reach(f.writers());
    let mut turned = f.writers();
    turned.reverse();
    assert_eq!(reach(turned), all);
    // Somebody's keys that weren't here before, or that they have none any more.
    assert_ne!(reach(f.writers().into_iter().skip(1).collect()), all);
    let mut gone = f.writers();
    gone[2].gone = true;
    assert_ne!(reach(gone), all);
}

#[test]
fn a_folder_has_no_past_keys() {
    let f = family();
    // Each by itself: a key made and not committed stands in the way of the next.
    let rotated = |node: RotatingNode| ready(&f, 1).rotate_node(AREA.into(), node, 3, f.seed(1));
    let work = RotatingNode { history: Some(FileHistory::default()), ..file(&f) };
    assert!(rotated(work).unwrap().ring.is_some());
    let folder = |history| RotatingNode { history, ..file_node(&f, &NOW, 2, 2, Some(2)) };
    let folder = |history| RotatingNode { kind: NodeKind::Folder, metadata_signer: None, ..folder(history) };
    assert!(rotated(folder(None)).unwrap().ring.is_none());
    assert!(rotated(folder(Some(FileHistory::default()))).is_err());
}

#[test]
fn who_may_close_a_key_is_said_again_once_the_account_has_other_keys() {
    let f = family();
    let work = RotatingNode { history: Some(FileHistory::default()), ..file(&f) };
    let ledger = ready(&f, 1);
    let mut renewed = f.reader(1);
    let before = std::mem::replace(&mut renewed.keys.current, f.keys(2).current);
    renewed.keys.retired.push(before);
    ledger.open_account(f.id(1), renewed.keys.current.clone(), vec![9; 32]).unwrap();
    // It would sign with the new key, and say the version of the one before.
    assert!(ledger.rotate_node(AREA.into(), work.clone(), 3, f.seed(2)).is_err());
    ledger.use_past_signers(GROUP.into(), AREA.into(), renewed, f.writers(), 2, None).unwrap();
    let made = ledger.rotate_node(AREA.into(), work, 3, f.seed(2)).unwrap();
    assert!(made.ring.is_some());
}

#[test]
fn what_the_server_kept_of_somebody_gone_is_for_the_screen_and_a_copy_is_signed_as_without_it() {
    let f = family();
    let earlier = version_by(&f, 1, &NOW, Some(1));
    let listed = line(&earlier);
    let ending = EndingKey { key_id: id_of(&NOW), count: 1, digest: digest_of(&listed), listed: None };
    let history = FileHistory { open: vec![ending], ..FileHistory::default() };
    let work = RotatingNode { history: Some(history), ..file(&f) };
    let rotated = ready(&f, 2).rotate_node(AREA.into(), work, 3, f.seed(2)).unwrap();
    let reading = reading_ledger(&f, &rotated, 3, 4);
    let read = |served: &VersionToRead, writers: Vec<GroupWriter>| -> VersionRead {
        reading.version_read(GROUP.into(), f.reader(4), writers, served.clone(), 3, None, None).unwrap()
    };
    let nothing = || {
        let mut writers = f.writers();
        writers[1] = GroupWriter { served: None, links: None, gone: true, ..writers[1].clone() };
        writers
    };

    // Person 1 wrote it, and person 2 closed its key, with the keys only their own link leads to.
    let mut closed = first_version(rotated.ring.as_ref().unwrap(), &earlier, listed.clone(), f.id(2));
    assert_eq!(read(&closed, nothing()).restore_as, Some(Integrity::Verified), "with the listed keys");
    let list = HistoryList {
        version: 1,
        workspace_id: AREA.into(),
        node_id: node(FILE),
        closes: HistoryCloses::Key { key_id: id_of(&NOW) },
        signer_id: f.id(2),
        signer_key_version: 1,
    };
    let signed = history_sign_list(list, 1, digest_of(&listed), f.seed(3).into()).unwrap();
    closed.past_key.as_mut().unwrap().signature = signed.signature;
    let (screen, before) = (read(&closed, f.writers_kept()), read(&closed, nothing()));
    assert_eq!((screen.listed, before.listed), (Some(Listed::Listed), Some(Listed::Unlisted)));
    assert_eq!(
        (screen.restore_as, before.restore_as),
        (Some(Integrity::Resealed), Some(Integrity::Resealed))
    );

    // In version 2, so that it isn't the one on the list any more, it goes back as nobody's and never as its writer's,
    // though its other half isn't here: that couldn't change it.
    let stranger = "99999999-9999-4999-8999-999999999999".to_string();
    for signer in [f.id(1), stranger.clone()] {
        let mut off = closed.clone();
        (off.version.signer, off.version.signature) = (Some(signer), Some(without_its_half()));
        for writers in [f.writers_kept(), nothing()] {
            let found = read(&off, writers);
            assert_eq!((found.listed, found.confirmed), (Some(Listed::Unlisted), false));
            assert_eq!((found.content.is_some(), found.restore_as), (true, Some(Integrity::Resealed)));
        }
    }

    // Person 2 wrote it, with those keys.
    let mut written = closed;
    let version = version_by(&f, 1, &NOW, Some(3));
    written.version = RotatingVersion { signer: Some(f.id(2)), ..version };
    written.past_key = None;
    let (screen, before) = (read(&written, f.writers_kept()), read(&written, nothing()));
    assert_eq!(screen.verdict, RecordVerdict::Signed { verdict: side(GroupVerdict::Verified, true) });
    assert_eq!(before.verdict, RecordVerdict::Signed { verdict: side(GroupVerdict::UnknownSigner, false) });
    assert_eq!(
        (screen.restore_as, before.restore_as),
        (Some(Integrity::Resealed), Some(Integrity::Resealed))
    );

    // In version 2 it doesn't go back while its other half isn't here, whoever is named beside it.
    written.version.signature = Some(without_its_half());
    for (signer, said) in [(f.id(2), GroupVerdict::Unchecked), (stranger, GroupVerdict::UnknownSigner)] {
        written.version.signer = Some(signer);
        let found = read(&written, f.writers());
        assert_eq!(found.verdict, RecordVerdict::Signed { verdict: side(said, false) });
        assert_eq!(found.restore_as, None);
    }
}

#[test]
fn a_key_change_takes_a_file_in_suite_4_along_and_refuses_one_of_a_later_suite() {
    let f = family();
    let signed = version_by_v4(&f, 1, &NOW, 2, Some(vec![6; 32]));
    let beside = version_by(&f, 2, &NOW, Some(2));
    let work = |versions: Vec<RotatingVersion>| RotatingNode { versions, history: None, ..file(&f) };
    let rotated =
        ready(&f, 1).rotate_node(AREA.into(), work(vec![signed.clone(), beside.clone()]), 3, f.seed(1));
    let rotated = rotated.unwrap();
    let fresh = reading_ledger(&f, &rotated, 3, 4).node_key(AREA.into(), node(FILE)).unwrap().key;
    let opens = |at: usize, n: u32, suite: u32| {
        let record = &rotated.versions[at].record;
        assert!(!record.carried);
        crate::version_open(version_ctx(n), suite, fresh.to_vec(), record.envelope.clone(), None).unwrap()
    };
    let opened = opens(0, 1, 4);
    assert_eq!((opened.key.to_vec(), opened.thumbnail_hash), (vec![1; 32], Some(vec![6; 32])));
    assert_eq!(opens(1, 2, 3).key, vec![2; 32]);

    // Carried as one that nothing opens, or sealed again as it isn't meant to be: neither is this release's to decide.
    for unopened in [false, true] {
        let later = RotatingVersion { content_suite: 5, unopened, ..signed.clone() };
        let refused = ready(&f, 1).rotate_node(AREA.into(), work(vec![beside.clone(), later]), 3, f.seed(1));
        assert!(matches!(refused, Err(CoreError::UnknownSuite(_))));
    }
}
