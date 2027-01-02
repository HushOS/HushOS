//! What a member's batch replaced, looked at by a manager's ledger and put back by its walk
//! (replaced_look.rs). What is the same and what isn't is the shared cases' (tests/replaced_cases.rs).

use super::*;
use crate::drive::replaced::{ReplacedAnswer, ReplacedFile, ReplacedWait};
use crate::drive::stored_file::FileStep;
use crate::groups::groups::{area_grant_seal, AreaGrantContext};
use crate::groups::replaced_look::{FileSaid, ReplacedLook};
use crate::primitives::bytes::encode;
use crate::{chunk_encrypt, Content};
use serde_json::{json, Value};

const HAD: [u8; 32] = [0x51; 32];
const HERS: [u8; 32] = [0x52; 32];
/* The change number the page has the item at. */
const AT: u64 = 7;

fn rekey_json(rekey: &Option<ServedRekey>) -> Value {
    let Some(rekey) = rekey else { return Value::Null };
    let by = |id: &Option<String>| id.as_ref().map(|id| json!({ "id": id, "name": "Someone" }));
    json!({
        "origin": {
            "envelope": encode(&rekey.origin.envelope), "signer": by(&rekey.origin.signer_id),
            "signature": rekey.origin.signature.as_deref().map(encode), "keyEnvelope": encode(&rekey.origin.key_envelope),
        },
        "signature": encode(&rekey.signature),
    })
}

/*
 * The page a manager is served: `now` as it is, with what person 2's batch replaced of it: `before`'s
 * key and, but for `same`, its name and versions.
 */
struct Look<'a> {
    now: &'a RotatingNode,
    before: &'a RotatingNode,
    grants: Vec<Value>,
    steps: Vec<Value>,
}

impl Look<'_> {
    fn page(&self, f: &Family) -> String {
        let (now, before) = (self.now, self.before);
        let mut page: Value = serde_json::from_str(&kept_page(f, now, &[])).unwrap();
        let someone = |id: &Option<String>| id.as_ref().map(|id| json!({ "id": id, "name": "Someone" }));
        for row in ["items", "above"] {
            page[row][0]["node"]["kind"] = json!(if row == "items" { "file" } else { "folder" });
        }
        let node = &mut page["items"][0]["node"];
        node["metadataSigner"] = json!(someone(&now.metadata_signer));
        node["metadataSignature"] = json!(now.metadata_signature.as_deref().map(encode));
        node["metadataRekey"] = rekey_json(&now.metadata_rekey);
        let versions = now.versions.iter().map(|version| {
            json!({
                "id": version.version_id, "objectId": version.object_id, "contentSuite": version.content_suite,
                "contentKeyEnvelope": encode(&version.envelope), "plaintextSize": "100",
                "contentNonce": encode(&[5u8; 16]), "signer": someone(&version.signer),
                "signature": version.signature.as_deref().map(encode), "rekey": rekey_json(&version.rekey),
            })
        });
        page["items"][0]["versions"] = versions.collect();
        let part = |version: Option<u64>,
                    id: Option<&String>,
                    envelope: &[u8],
                    signer,
                    signature: &Option<Vec<u8>>,
                    rekey| {
            json!({
                "metadataVersion": version, "versionId": id, "keyEpoch": before.key_epoch,
                "envelope": encode(envelope), "replacedBy": [{ "id": f.id(2), "name": "Bob" }],
                "signer": someone(signer), "signature": signature.as_deref().map(encode), "rekey": rekey_json(rekey),
            })
        };
        let mut parts = vec![part(
            Some(before.metadata_version),
            None,
            &before.metadata_envelope,
            &before.metadata_signer,
            &before.metadata_signature,
            &before.metadata_rekey,
        )];
        parts.extend(
            before
                .versions
                .iter()
                .map(|v| part(None, Some(&v.version_id), &v.envelope, &v.signer, &v.signature, &v.rekey)),
        );
        page["items"][0]["replaced"] = json!({
            "keys": [{
                "keyEpoch": before.key_epoch, "keyEnvelope": encode(&before.key_envelope),
                "parentId": before.parent_id, "parentKeyEpoch": before.wrapped_parent_key_epoch,
            }],
            "parts": parts,
        });
        page["replacedSteps"] = json!(self.steps);
        page["grants"] = json!(self.grants);
        page.to_string()
    }

    fn judged(&self, f: &Family, ledger: &AreaLedger) -> CoreResult<Vec<ReplacedLook>> {
        ledger.judge_replaced(
            GROUP.into(),
            AREA.into(),
            f.reader(1),
            f.writers(),
            vec![f.people[0].keys.clone()],
            self.page(f),
            false,
            None,
            None,
        )
    }

    fn answer(&self, f: &Family, ledger: &AreaLedger) -> ReplacedAnswer {
        match self.judged(f, ledger).unwrap().remove(0) {
            ReplacedLook::Settled { verdict } => verdict.answer,
            asked => panic!("{asked:?}"),
        }
    }
}

fn look<'a>(now: &'a RotatingNode, before: &'a RotatingNode) -> Look<'a> {
    Look { now, before, grants: vec![], steps: vec![] }
}

/* `n` as the work of the change that puts something back serves it, at the change number compared. */
fn work(n: &RotatingNode) -> RotatingNode {
    RotatingNode { change_seq: Some(AT), ..n.clone() }
}

fn put_back(key: bool, name: Option<u64>, versions: &[u32]) -> ReplacedAnswer {
    ReplacedAnswer::PutBack {
        key,
        name,
        versions: versions.iter().map(|n| version_id(*n)).collect(),
        within: None,
        by: None,
    }
}
/* The verdict without whose batch it was, which every one here is person 2's. */
fn by_2(f: &Family, answer: ReplacedAnswer) -> ReplacedAnswer {
    match answer {
        ReplacedAnswer::PutBack { key, name, versions, within, by } => {
            assert_eq!(by, (name.is_some() || !versions.is_empty()).then(|| f.id(2)));
            ReplacedAnswer::PutBack { key, name, versions, within, by: None }
        }
        other => other,
    }
}

/* A file person 2 wrote, and as their batch left it: a key, a name and a version that open for nobody. */
fn lost(f: &Family) -> (RotatingNode, RotatingNode) {
    let mut before = file_node(f, &HAD, 1, 2, Some(2));
    before.versions = vec![version_by(f, 1, &HAD, Some(2))];
    let mut now = RotatingNode {
        key_epoch: 2,
        key_envelope: vec![7; 72],
        metadata_envelope: vec![7; before.metadata_envelope.len()],
        ..before.clone()
    };
    now.versions[0].envelope = vec![7; before.versions[0].envelope.len()];
    (before, now)
}

#[test]
fn what_a_batch_left_unreadable_goes_back_in_the_walk_as_its_writer_s() {
    let f = family();
    let (before, now) = lost(&f);
    let ledger = f.ledger(1);
    assert_eq!(by_2(&f, look(&now, &before).answer(&f, &ledger)), put_back(true, Some(1), &[1]));
    // Only for the item as it was compared.
    let later = RotatingNode { change_seq: Some(AT + 1), ..now.clone() };
    assert!(ledger.rotate_node(AREA.into(), later, 3, f.seed(1)).is_err());
    assert!(ledger.rotate_node(AREA.into(), now.clone(), 3, f.seed(1)).is_err());
    let rotated = ledger.rotate_node(AREA.into(), work(&now), 3, f.seed(1)).unwrap();
    assert_eq!((rotated.metadata_from_replaced, rotated.versions[0].from_replaced), (Some(1), true));
    assert!(!rotated.hold);
    // Another device reads it, as written by person 2.
    let reading = reading_ledger(&f, &rotated, 3, 4);
    let fresh = reading.node_key(AREA.into(), node(FILE)).unwrap().key.to_vec();
    let name = metadata_open(name_ctx(1), fresh.clone(), rotated.metadata.as_ref().unwrap().envelope.clone());
    assert_eq!(name.unwrap().name, "plan.txt");
    let envelope = rotated.versions[0].record.envelope.clone();
    assert_eq!(version_open(version_ctx(1), 3, fresh, envelope, None).unwrap().key, vec![1; 32]);
    let wrote = rekeyed(side(GroupVerdict::Verified, true), side(GroupVerdict::Verified, true), Some(true));
    let read = read_all(&f, &reading, served_after(&f, &before, &rotated, 3, 1), 4);
    assert_eq!(read, vec![wrote.clone(), wrote]);
}

#[test]
fn the_stored_file_says_which_of_two_records_is_its_own() {
    let f = family();
    let mut before = file_node(&f, &HAD, 1, 2, Some(2));
    before.versions = vec![version_by(&f, 1, &HAD, Some(2))];
    let mut now = file_node(&f, &HERS, 2, 2, None);
    let other = version_seal(version_ctx(1), HERS.to_vec(), vec![9; 32], 100, 0).unwrap().envelope;
    // The name is as its writer signed it.
    now.metadata_envelope = metadata_seal(
        name_ctx(1),
        HERS.to_vec(),
        metadata_open(name_ctx(1), HAD.to_vec(), before.metadata_envelope.clone()).unwrap(),
    )
    .unwrap();
    now.metadata_signer = Some(f.id(2));
    now.metadata_signature =
        Some(metadata_sign(f.seed(2), meta_statement(), now.metadata_envelope.clone()).unwrap());
    now.versions = vec![RotatingVersion { envelope: other, ..before.versions[0].clone() }];

    let stored = |key: u8| {
        let content = Content {
            workspace_id: AREA.into(),
            object_id: object_id(1),
            suite: 3,
            key: vec![key; 32].into(),
            nonce: vec![5; 16],
            plaintext_size: 100,
            thumbnail_bytes: 0,
            thumbnail_hash: None,
            hashes: None,
        };
        chunk_encrypt(content, 0, vec![3; 100]).unwrap()
    };
    let ask = |ledger: &AreaLedger, said| {
        ledger.replaced_file(AREA.into(), node(FILE), AT, version_id(1), said).unwrap()
    };
    let settle = |ledger: &AreaLedger| ledger.settle_replaced(AREA.into(), node(FILE), AT).unwrap().answer;
    let judged = |ledger: &AreaLedger| {
        let looks = look(&now, &before).judged(&f, ledger).unwrap();
        let [ReplacedLook::Files { files, change_seq: AT, .. }] = &looks[..] else { panic!("{looks:?}") };
        assert_eq!(
            files.iter().map(|file| (&file.version_id, file.size)).collect::<Vec<_>>(),
            [(&version_id(1), 100)]
        );
    };
    // The file of content key `key`: read as asked, until it is settled.
    let answered = |ledger: &AreaLedger, key: u8| {
        let mut step = ask(ledger, FileSaid::Begin);
        for _ in 0..4 {
            let FileStep::Read { range } = &step else { break };
            let file = stored(key);
            let bytes = file[range.start as usize..file.len().min(range.end as usize + 1)].to_vec();
            step = ask(ledger, FileSaid::Bytes { bytes: Some(bytes) });
        }
        settle(ledger)
    };
    let ledger = f.ledger(1);
    judged(&ledger);
    assert_eq!(by_2(&f, answered(&ledger, 1)), put_back(false, None, &[1]));
    let rotated = ledger.rotate_node(AREA.into(), work(&now), 3, f.seed(1)).unwrap();
    // The name beside it goes on from what is there now.
    assert_eq!((rotated.metadata_from_replaced, rotated.versions[0].from_replaced), (None, true));
    let fresh = reading_ledger(&f, &rotated, 3, 4).node_key(AREA.into(), node(FILE)).unwrap().key.to_vec();
    let envelope = rotated.versions[0].record.envelope.clone();
    assert_eq!(version_open(version_ctx(1), 3, fresh, envelope, None).unwrap().key, vec![1; 32]);
    ledger.rotate_drop(AREA.into(), vec![node(FILE)]);

    // The present one's own: nothing goes back, and nothing is left from the look before.
    judged(&ledger);
    assert_eq!(answered(&ledger, 9), ReplacedAnswer::Confirm);
    let rotated = ledger.rotate_node(AREA.into(), work(&now), 3, f.seed(1)).unwrap();
    assert!(!rotated.versions[0].from_replaced);
    ledger.rotate_drop(AREA.into(), vec![node(FILE)]);
    // Neither's, or gone, or not to be reached: it waits as it is.
    let wait = |reason| ReplacedAnswer::Wait { reason };
    judged(&ledger);
    assert_eq!(answered(&ledger, 4), wait(ReplacedWait::File));
    judged(&ledger);
    assert_eq!(ask(&ledger, FileSaid::Gone), FileStep::Settled { file: ReplacedFile::Neither });
    assert_eq!(settle(&ledger), wait(ReplacedWait::File));
    judged(&ledger);
    ask(&ledger, FileSaid::Begin);
    assert_eq!(settle(&ledger), wait(ReplacedWait::Fetch));
    // Settled once: asked again, nothing is there to say.
    assert_eq!(settle(&ledger), wait(ReplacedWait::Fetch));
}

/* The file with another name under the item's key, signed by whom, if by anyone. */
fn renamed(f: &Family, name: &str, by: Option<usize>) -> RotatingNode {
    let words = NodeMetadata {
        name: name.into(),
        mime: None,
        size: None,
        modified: None,
        attributes: Default::default(),
    };
    let envelope = metadata_seal(name_ctx(1), HERS.to_vec(), words).unwrap();
    RotatingNode {
        metadata_envelope: envelope.clone(),
        metadata_signer: by.map(|who| f.id(who)),
        metadata_signature: by.map(|who| metadata_sign(f.seed(who), meta_statement(), envelope).unwrap()),
        ..file_node(f, &HERS, 2, 2, None)
    }
}

/* As the web answers (the shared cases): two devices never judge one key change differently. */
#[test]
fn a_file_in_suite_4_is_judged_as_the_others_and_one_in_a_later_suite_waits() {
    let f = family();
    let ledger = f.ledger(1);
    let (mut before, mut now) = lost(&f);
    before.versions = vec![version_by_v4(&f, 1, &HAD, 2, None)];
    now.versions = vec![RotatingVersion { envelope: vec![7; 120], ..before.versions[0].clone() }];
    // A version 1 signature says nothing of such a file, so its stored bytes are asked which record is theirs.
    let looks = look(&now, &before).judged(&f, &ledger).unwrap();
    let [ReplacedLook::Files { files, .. }] = &looks[..] else { panic!("{looks:?}") };
    assert_eq!(
        files.iter().map(|file| (&file.version_id, file.size)).collect::<Vec<_>>(),
        [(&version_id(1), 100)]
    );
    for versions in [&mut before.versions, &mut now.versions] {
        versions[0].content_suite = 5;
    }
    let format = ReplacedAnswer::Wait { reason: ReplacedWait::Format };
    assert_eq!(look(&now, &before).answer(&f, &ledger), format);
}

#[test]
fn a_name_stays_only_while_its_writer_signed_it() {
    let f = family();
    let answer = |before: usize, now: Option<usize>, tampered: bool| {
        let before = file_node(&f, &HAD, 1, 2, Some(before));
        let mut now = renamed(&f, "Hers", now);
        if tampered {
            now.metadata_signature = before.metadata_signature.clone();
        }
        by_2(&f, look(&now, &before).answer(&f, &f.ledger(1)))
    };
    let back = put_back(false, Some(1), &[]);
    // Signed by nobody, by another than wrote it, or with a signature of another name.
    assert_eq!(answer(2, None, false), back);
    assert_eq!(answer(4, Some(2), false), back);
    assert_eq!(answer(2, Some(2), true), back);
    // The writer's own, and that of one who has left since.
    assert_eq!(answer(2, Some(2), false), ReplacedAnswer::Confirm);
    assert_eq!(answer(3, Some(3), false), ReplacedAnswer::Confirm);
}

/* `n` with its name's signature in version 2, whose other half isn't here. */
fn halved(n: RotatingNode) -> RotatingNode {
    RotatingNode { metadata_signature: Some(without_its_half()), ..n }
}

#[test]
fn a_name_nobody_can_check_now_waits() {
    let f = family();
    let answer =
        |before: &RotatingNode, now: &RotatingNode| by_2(&f, look(now, before).answer(&f, &f.ledger(1)));
    let waits = ReplacedAnswer::Wait { reason: ReplacedWait::Unchecked };
    let before = file_node(&f, &HAD, 1, 2, Some(2));
    // Whichever of the two can't be checked, neither is chosen.
    assert_eq!(answer(&halved(before.clone()), &renamed(&f, "Hers", Some(4))), waits);
    assert_eq!(answer(&before, &halved(renamed(&f, "Hers", Some(2)))), waits);
    // Nor where a stranger is named, who may be somebody else once the half is here.
    let stranger = Some("99999999-9999-4999-8999-999999999999".to_string());
    let theirs = RotatingNode { metadata_signer: stranger, ..halved(renamed(&f, "Hers", Some(2))) };
    assert_eq!(answer(&before, &theirs), waits);
    // Unless the present one is its writer's own.
    assert_eq!(answer(&halved(before.clone()), &renamed(&f, "Hers", Some(2))), ReplacedAnswer::Confirm);
    // Where nothing opens the present one, the kept one goes back with its writer's signature. As a new name it would
    // be signed anew.
    let unreadable = |metadata_version| RotatingNode {
        metadata_version,
        metadata_envelope: vec![7; before.metadata_envelope.len()],
        ..file_node(&f, &HERS, 2, 2, Some(2))
    };
    let kept = halved(before.clone());
    assert_eq!(answer(&kept, &unreadable(1)), put_back(false, Some(1), &[]));
    assert_eq!(answer(&kept, &unreadable(2)), waits);
}

#[test]
fn a_name_from_before_one_nothing_opens_goes_back_as_a_new_one() {
    let f = family();
    let before = file_node(&f, &HAD, 1, 2, Some(2));
    // Renamed since, by a record nothing opens.
    let now = RotatingNode {
        key_epoch: 2,
        metadata_version: 2,
        metadata_envelope: vec![7; before.metadata_envelope.len()],
        ..file_node(&f, &HERS, 2, 2, Some(2))
    };
    let ledger = f.ledger(1);
    assert_eq!(by_2(&f, look(&now, &before).answer(&f, &ledger)), put_back(false, Some(1), &[]));
    let rotated = ledger.rotate_node(AREA.into(), work(&now), 3, f.seed(1)).unwrap();
    assert_eq!(rotated.metadata_from_replaced, Some(1));
    let record = rotated.metadata.clone().unwrap();
    let reading = reading_ledger(&f, &rotated, 3, 4);
    let fresh = reading.node_key(AREA.into(), node(FILE)).unwrap().key.to_vec();
    assert_eq!(metadata_open(name_ctx(3), fresh, record.envelope.clone()).unwrap().name, "plan.txt");
    // It held as person 2's, so the one who puts it back signs it as an ordinary name.
    let served = ServedRecord {
        statement: RecordStatement::Metadata {
            statement: MetadataStatement { metadata_version: 3, ..meta_statement() },
        },
        key_epoch: Some(3),
        envelope: record.envelope,
        signer: Some(f.id(1)),
        signature: record.signature,
        rekey: None,
    };
    let [RecordVerdict::Signed { verdict }] = &read_all(&f, &reading, vec![served], 4)[..] else { panic!() };
    assert_eq!(verdict.verdict, GroupVerdict::Verified);
}

#[test]
fn a_version_is_put_back_unasked_only_as_a_member_s_own() {
    let f = family();
    // Written by who, and signed by whom: the present record opens for nobody.
    for (writer, signed_by, unasked) in
        [(2, Some(2), true), (3, Some(3), false), (2, Some(4), false), (2, None, false)]
    {
        let (mut before, now) = lost(&f);
        before.versions = vec![version_by(&f, 1, &HAD, signed_by)];
        before.versions[0].signer = Some(f.id(writer));
        let looks = look(&now, &before).judged(&f, &f.ledger(1)).unwrap();
        assert_eq!(matches!(looks[0], ReplacedLook::Settled { .. }), unasked, "{writer} {signed_by:?}");
    }
}

#[test]
fn a_key_from_before_the_folder_s_last_change_is_opened_by_this_account_s_own_grant() {
    let f = family();
    // The item's key was wrapped under the folder's top key of version 1, which only its area key opens.
    let mut before = file_node(&f, &HAD, 1, 1, Some(2));
    before.versions = vec![version_by(&f, 1, &HAD, Some(2))];
    let (_, now) = lost(&f);
    let top = served(&node(ROOT), AREA, 1, 1, &area_key_at(AREA, 1), &root_key(1));
    let step = json!({
        "nodeId": node(ROOT), "keyEpoch": 1, "keyEnvelope": encode(&top.key_envelope),
        "parentId": null, "parentKeyEpoch": 1, "previous": false,
    });
    let granted = |to: usize, key: u64| {
        let context = AreaGrantContext {
            group_id: GROUP.into(),
            workspace_id: AREA.into(),
            workspace_key_version: 1,
            grantee_user_id: f.id(to),
            grantee_key_version: f.people[to - 1].keys.key_version,
            granter_user_id: f.id(2),
            roster_version: 2,
            roster_digest: f.chain.roster_digest(),
        };
        let envelope = area_grant_seal(
            area_key_at(AREA, key),
            context.clone(),
            Arc::clone(&f.chain),
            AREA_SEED.into(),
            crate::primitives::bytes::decode("kem", &f.people[to - 1].served().kem_public_key, None).unwrap(),
            f.people[1].keys.clone(),
        );
        json!({
            "workspaceKeyVersion": 1, "granteeKeyVersion": context.grantee_key_version,
            "granterUserId": context.granter_user_id, "rosterVersion": 2,
            "rosterDigest": context.roster_digest, "envelope": encode(&envelope.unwrap()),
        })
    };
    let answer = |grants: Vec<Value>| {
        let look = Look { grants, steps: vec![step.clone()], ..look(&now, &before) };
        by_2(&f, look.answer(&f, &f.ledger(1)))
    };
    let back = put_back(true, Some(1), &[1]);
    assert_eq!(answer(vec![]), ReplacedAnswer::Wait { reason: ReplacedWait::Key });
    assert_eq!(answer(vec![granted(1, 1)]), back);
    // One that doesn't open is passed over, and the next of the same key tried.
    assert_eq!(answer(vec![granted(4, 1), granted(1, 1)]), back);
    let mut other = granted(1, 1);
    other["granteeKeyVersion"] = json!(5);
    assert_eq!(answer(vec![other.clone()]), ReplacedAnswer::Wait { reason: ReplacedWait::Key });
    assert_eq!(answer(vec![other, granted(1, 1)]), back);
}

#[test]
fn what_is_to_go_back_goes_with_the_folder_and_the_account() {
    let f = family();
    let (before, now) = lost(&f);
    let due = |ledger: &AreaLedger| ledger.rotate_node(AREA.into(), work(&now), 3, f.seed(1)).is_ok();
    let looked = || {
        let ledger = f.ledger(1);
        look(&now, &before).answer(&f, &ledger);
        ledger
    };
    let ledger = looked();
    assert!(due(&ledger));
    let ledger = looked();
    ledger.lock().drop_workspace(AREA);
    open(&ledger, 2, 2);
    ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
    assert!(!due(&ledger));
    // And with the next look, whatever that says.
    let ledger = looked();
    // Nothing opens what this page has as kept, and no key is missing: there is nothing to put back.
    let nothing = Look {
        grants: vec![],
        steps: vec![],
        now: &now,
        before: &RotatingNode { key_envelope: vec![9; 72], ..before.clone() },
    };
    assert_eq!(nothing.answer(&f, &ledger), ReplacedAnswer::Confirm);
    assert!(!due(&ledger));
}
