//! Who wrote a row signed in version 2, as both languages are held to it (docs/identity-v3-design.md 4).
//! `packages/crypto/scripts/version-two-cases.ts` writes the cases, with every answer stated by hand, and
//! `packages/crypto/src/drive/version-two-cases.test.ts` reads the same file. An answer that differs between the two
//! would blame a writer on one device and clear them on another.

use hushos_core::*;
use serde_json::{json, Value};
use std::sync::Arc;

fn cases() -> Value {
    serde_json::from_str(include_str!("../fixtures/version-two-cases.json")).unwrap()
}
fn text(value: &Value) -> String {
    value.as_str().unwrap().into()
}
fn bytes(value: &Value) -> Vec<u8> {
    base64url_decode(text(value)).unwrap()
}
fn maybe(value: &Value) -> Option<String> {
    value.as_str().map(str::to_string)
}

fn pin_of(pin: &Value) -> SignerPin {
    SignerPin {
        keys: PinKeys {
            key_version: pin["keyVersion"].as_u64(),
            encryption_public_key: text(&pin["encryptionPublicKey"]),
            signing_public_key: text(&pin["signingPublicKey"]),
            ml_dsa_public_key_hash: maybe(&pin["mlDsaPublicKeyHash"]),
            kem_public_key_hash: maybe(&pin["kemPublicKeyHash"]),
            fingerprint: text(&pin["fingerprint"]),
            only_version2: pin["onlyVersion2"].as_array().into_iter().flatten().map(text).collect(),
        },
        replaced_keys: pin["replacedKeys"]
            .as_array()
            .unwrap()
            .iter()
            .map(|one| ReplacedKeys {
                key_version: one["keyVersion"].as_u64().unwrap(),
                signing_public_key: text(&one["signingPublicKey"]),
                ml_dsa_public_key_hash: text(&one["mlDsaPublicKeyHash"]),
            })
            .collect(),
    }
}

/* A person of the file as an app hands them over, with the Ed25519 keys their pin has. */
fn person_of(cases: &Value, person: &Value) -> DrivePerson {
    let links: Vec<Value> = person["links"]
        .as_array()
        .unwrap()
        .iter()
        .map(|link| cases["links"][link.as_str().unwrap()].clone())
        .collect();
    let served = person["served"].as_str().map(|name| text(&cases["identities"][name]["mlDsaPublicKey"]));
    let pin = pin_of(&person["pin"]);
    let key = |key: &String| base64url_decode(key.clone()).unwrap();
    DrivePerson {
        user_id: text(&person["userId"]),
        keys: TrustedKeys {
            current: key(&pin.keys.signing_public_key),
            retired: pin.replaced_keys.iter().map(|one| key(&one.signing_public_key)).collect(),
            seen: false,
            only_version2: vec![],
        },
        pin,
        ml_dsa_public_key: served,
        links: identity_links_read(Value::from(links).to_string()).unwrap(),
    }
}

#[test]
fn a_contacts_pairs_are_the_shared_answer() {
    let cases = cases();
    for person in cases["people"].as_object().unwrap().values() {
        let pair = |pair: &Value| SigningIdentity {
            key_version: pair["keyVersion"].as_u64().unwrap(),
            signing_public_key: text(
                &cases["identities"][pair["signing"].as_str().unwrap()]["signingPublicKey"],
            ),
            ml_dsa_public_key: maybe(&cases["identities"][pair["mlDsa"].as_str().unwrap()]["mlDsaPublicKey"]),
        };
        let DrivePerson { user_id, pin, ml_dsa_public_key, links, .. } = person_of(&cases, person);
        let found = signer_pairs(user_id, pin, ml_dsa_public_key, links);
        let current = Some(&person["pairs"]["current"]).filter(|at| !at.is_null()).map(pair);
        let retired: Vec<_> = person["pairs"]["retired"].as_array().unwrap().iter().map(pair).collect();
        assert_eq!((&found.current, &found.retired), (&current, &retired), "{}", person["name"]);
        let mut never: Vec<String> = person["never"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| text(&cases["identities"][name.as_str().unwrap()]["signingPublicKey"]))
            .collect();
        let all: Vec<_> = found.retired.into_iter().chain(found.current).collect();
        let mut shown = only_version2_keys(&all);
        never.sort();
        shown.sort();
        assert_eq!(shown, never, "{}", person["name"]);
    }
}

fn record_of(row: &Value) -> ServedRecord {
    let at = &row["record"]["statement"];
    let id = |name: &str| text(&at[name]);
    let statement = if row["record"]["record"] == "metadata" {
        RecordStatement::Metadata {
            statement: MetadataStatement {
                workspace_id: id("workspaceId"),
                node_id: id("nodeId"),
                kind: NodeKind::File,
                metadata_version: at["metadataVersion"].as_u64().unwrap(),
            },
        }
    } else {
        RecordStatement::Version {
            statement: VersionStatement {
                workspace_id: id("workspaceId"),
                node_id: id("nodeId"),
                version_id: id("versionId"),
                object_id: id("objectId"),
                content_suite: at["contentSuite"].as_u64().unwrap() as u32,
            },
            content_root: maybe(&row["contentRoot"]),
        }
    };
    ServedRecord {
        statement,
        key_epoch: Some(1),
        envelope: bytes(&row["record"]["envelope"]),
        signer: maybe(&row["signer"]),
        signature: Some(bytes(&row["signature"])),
        rekey: None,
    }
}

/* The server's answer to a request for a row's half, which leaves out one it doesn't have. */
fn answer_of(cases: &Value, row: &Value) -> String {
    let half = &row["half"];
    let Some(at) = half["signature"].as_u64() else {
        return json!({ "batches": [], "records": [] }).to_string();
    };
    let signature = &cases["latticeSignatures"][at as usize];
    json!({
        "batches": [{ "count": half["count"], "signature": signature }],
        "records": [{ "id": row["id"], "batch": 0, "index": half["index"], "path": half["path"] }],
    })
    .to_string()
}

/* This account, which none of the rows is by. */
fn reader() -> RecordReader {
    let keys = TrustedKeys { current: vec![1; 32], retired: vec![], seen: false, only_version2: vec![] };
    RecordReader { user_id: "99999999-0000-4000-8000-000000000009".into(), keys, identities: vec![] }
}

fn word(verdict: &RecordVerdict) -> &'static str {
    let RecordVerdict::Signed { verdict } = verdict else { panic!("a row by its own signature") };
    match verdict.verdict {
        GroupVerdict::Verified => "verified",
        GroupVerdict::Seen => "seen",
        GroupVerdict::SavedFromLink => "saved-from-link",
        GroupVerdict::Resealed => "resealed",
        GroupVerdict::RetiredKey => "retired-key",
        GroupVerdict::UnknownSigner => "unknown-signer",
        GroupVerdict::BadSignature => "bad-signature",
        GroupVerdict::Unchecked => "unchecked",
        GroupVerdict::NewerApp => "newer-app",
        GroupVerdict::Unasked => "unasked",
        other => panic!("{other:?}"),
    }
}

/* What an app has of a row: whom it knows, the row, and the server's answer about its half. */
fn given(cases: &Value, row: &Value) -> (Vec<DrivePerson>, ServedRecord, Arc<SignatureHalves>) {
    let record = record_of(row);
    let halves = SignatureHalves::new();
    let ids = signature_half_ids(vec![record.clone()]);
    assert_eq!(ids, maybe(&row["id"]).into_iter().collect::<Vec<_>>(), "{}", row["name"]);
    halves.add(ids, answer_of(cases, row)).unwrap();
    let person = row["by"].as_str().map(|name| {
        let mut person = person_of(cases, &cases["people"][name]);
        person.keys.seen = row["seen"] == true;
        person
    });
    (person.into_iter().collect(), record, halves)
}

fn judged(cases: &Value, row: &Value) -> JudgedRecord {
    let (people, record, halves) = given(cases, row);
    drive_record_verdicts(reader(), people, vec![record], Some(halves)).remove(0)
}

#[test]
fn a_row_is_judged_as_the_shared_answer() {
    let cases = cases();
    for row in cases["rows"].as_array().unwrap() {
        let found = judged(&cases, row);
        assert_eq!(word(&found.verdict), row["expected"].as_str().unwrap(), "{}", row["name"]);
        // What a file in suite 4 is opened by comes with every verdict, a bad one too, and with no other file.
        let is_in_suite_4 = row["record"]["statement"]["contentSuite"] == 4;
        let opens = is_in_suite_4 && row["contentRoot"].is_string();
        assert_eq!(found.root.is_some(), opens, "{}", row["name"]);
    }
}

/*
 * As a list shows it: nobody asked for its half, nor for its writer's keys. And with the keys here, where the half alone
 * wasn't asked for. What the server left out of an answer is another matter: that is `expected`'s.
 */
#[test]
fn a_row_nobody_asked_a_half_for_is_told_from_one_that_cant_be_checked() {
    let cases = cases();
    for row in cases["rows"].as_array().unwrap() {
        let Some(unasked) = row["unasked"].as_str() else {
            assert!(row["id"].is_null(), "{} has no answer", row["name"]);
            continue;
        };
        let with_keys = row["unaskedWithKeys"].as_str().unwrap_or(unasked);
        let (people, record, _) = given(&cases, row);
        let alone = people.iter().cloned().map(|person| DrivePerson {
            ml_dsa_public_key: None,
            links: vec![],
            ..person
        });
        for (people, expected) in [(alone.collect(), unasked), (people, with_keys)] {
            for halves in [None, Some(SignatureHalves::new())] {
                let (people, records) = (Vec::clone(&people), vec![record.clone()]);
                let found = drive_record_verdicts(reader(), people, records, halves);
                assert_eq!(word(&found[0].verdict), expected, "{}", row["name"]);
            }
        }
    }
}

/* What a person does with a record that can't be told is refused, and a key change signs it as nobody's. */
#[test]
fn a_row_that_cant_be_told_is_not_signed_again_as_somebodys() {
    let cases = cases();
    for row in cases["rows"].as_array().unwrap() {
        let prior = match word(&judged(&cases, row).verdict) {
            "verified" => Some(Integrity::Verified),
            "seen" => Some(Integrity::Seen),
            "saved-from-link" => Some(Integrity::SavedFromLink),
            "unchecked" | "newer-app" => None,
            // Without its other half nothing is signed again, whatever the first says.
            _ if row["id"].is_string() && row["half"].is_null() => None,
            _ => Some(Integrity::Resealed),
        };
        let (people, record, halves) = given(&cases, row);
        let again = record_prior(reader(), people.clone(), record.clone(), Some(Arc::clone(&halves)));
        assert_eq!(again.ok(), prior, "{}", row["name"]);
        let change = key_change_priors(reader(), people.clone(), vec![record], Some(halves));
        assert_eq!(change, [prior.unwrap_or(Integrity::Resealed)], "{}", row["name"]);
        // Nor a stranger's, who reads as nobody this reader knows with a half or without. One that has no form of a
        // signature in version 2 is bad by itself: no half can be missing of it.
        if row["id"].is_string() {
            let record = record_of(row);
            let is_whole = record.signature.as_ref().is_some_and(|one| matches!(one.len(), 76 | 92));
            let expected = (!is_whole).then_some(Integrity::Resealed);
            for halves in [None, Some(SignatureHalves::new())] {
                let again = record_prior(reader(), vec![], record.clone(), halves.clone());
                assert_eq!(again.ok(), expected, "{}", row["name"]);
                let change = key_change_priors(reader(), vec![], vec![record.clone()], halves.clone());
                assert_eq!(change, [Integrity::Resealed], "{}", row["name"]);
                // Nor somebody's this reader knows, while nobody asked for its half.
                let again = record_prior(reader(), people.clone(), record.clone(), halves.clone());
                assert_eq!(again.ok(), expected, "{}", row["name"]);
                let change = key_change_priors(reader(), people.clone(), vec![record.clone()], halves);
                assert_eq!(change, [Integrity::Resealed], "{}", row["name"]);
            }
        }
    }
}

/* One half that was garbled on its way takes no other with it. */
#[test]
fn what_is_garbled_in_an_answer_is_left_out_alone() {
    let cases = cases();
    let rows = cases["rows"].as_array().unwrap();
    for case in cases["answers"].as_array().unwrap() {
        let named = |name: &Value| rows.iter().find(|row| row["name"] == *name).unwrap();
        let asked: Vec<_> = case["rows"].as_array().unwrap().iter().map(named).collect();
        let mut answer = json!({ "batches": [], "records": [] });
        for (at, row) in asked.iter().enumerate() {
            let mut one: Value = serde_json::from_str(&answer_of(&cases, row)).unwrap();
            one["records"][0]["batch"] = json!(at);
            for list in ["batches", "records"] {
                answer[list].as_array_mut().unwrap().push(one[list][0].take());
            }
        }
        for (list, fields) in case["garbled"].as_object().unwrap() {
            let last = answer[list].as_array_mut().unwrap().last_mut().unwrap().as_object_mut().unwrap();
            for (field, value) in fields.as_object().unwrap() {
                last.remove(field);
                if !value.is_null() {
                    last.insert(field.clone(), value.clone());
                }
            }
        }
        let halves = SignatureHalves::new();
        let ids: Vec<_> = asked.iter().map(|row| text(&row["id"])).collect();
        halves.add(ids.clone(), answer.to_string()).unwrap();
        let here = case["here"].as_array().unwrap();
        for (row, state) in asked.iter().zip(halves.states(ids)) {
            let expected = if here.contains(&row["name"]) { HalfState::Here } else { HalfState::LeftOut };
            assert_eq!(state, expected, "{}: {}", case["name"], row["name"]);
        }
    }
}

#[test]
fn one_answer_is_told_from_none_and_a_half_serves_no_other_record() {
    let cases = cases();
    let rows = cases["rows"].as_array().unwrap();
    let (one, other) = (&rows[0], &rows[1]);
    let records = vec![record_of(one), record_of(other)];
    let ids = signature_half_ids(records.clone());
    let halves = SignatureHalves::new();
    assert_eq!(halves.states(ids.clone()), [HalfState::NotAsked, HalfState::NotAsked]);
    // An answer nobody can read is none.
    assert!(halves.add(ids.clone(), "{}".into()).is_err());
    assert_eq!(halves.states(ids.clone()), [HalfState::NotAsked, HalfState::NotAsked]);
    // It brings the first alone, though both were asked for.
    halves.add(ids.clone(), answer_of(&cases, one)).unwrap();
    assert_eq!(halves.states(ids.clone()), [HalfState::Here, HalfState::LeftOut]);
    assert_eq!(halves.missing(records.clone(), false), ids[1..]);
    // Nor does what came change what is asked for next, whoever the records name.
    let strangers = records.iter().map(|record| ServedRecord { signer: None, ..record.clone() }).collect();
    assert_eq!(signature_half_ids(strangers), ids);
    // One that wasn't asked for is not taken, and a later answer without it takes none away.
    halves.add(vec![ids[0].clone()], answer_of(&cases, other)).unwrap();
    assert_eq!(halves.states(ids.clone()), [HalfState::Here, HalfState::LeftOut]);
    halves.add(vec![ids[1].clone()], answer_of(&cases, other)).unwrap();
    assert!(halves.missing(records, false).is_empty());
}

/* A record locked again has up to three signatures. In a family folder the one of its own is for older apps. */
#[test]
fn what_is_missing_is_what_the_verdict_goes_by() {
    let cases = cases();
    let rows = cases["rows"].as_array().unwrap();
    let [own, change, written] = [0, 1, 3].map(|at| bytes(&rows[at]["signature"]));
    let origin = ServedOrigin {
        envelope: vec![2; 80],
        signer_id: None,
        signature: Some(written),
        key_envelope: vec![3; 72],
    };
    let record = ServedRecord {
        signature: Some(own),
        rekey: Some(ServedRekey { signature: change, origin }),
        ..record_of(&rows[0])
    };
    let ids: Vec<_> = [0, 1, 3].iter().map(|at| text(&rows[*at]["id"])).collect();
    assert_eq!(signature_half_ids(vec![record.clone()]), ids);
    let none = SignatureHalves::new();
    assert_eq!(none.missing(vec![record.clone()], true), ids[1..]);
    assert_eq!(none.missing(vec![record.clone()], false), ids[..1]);
    // Outside one its own half alone tells who wrote it.
    let own = SignatureHalves::new();
    own.add(ids, answer_of(&cases, &rows[0])).unwrap();
    assert!(own.missing(vec![record.clone()], false).is_empty());
    let maya = person_of(&cases, &cases["people"]["maya"]);
    assert_eq!(
        word(&drive_record_verdicts(reader(), vec![maya], vec![record], Some(own))[0].verdict),
        "verified"
    );
}

/* Whose keys are asked for goes by the records alone too: nobody of one in version 1, else everybody it names. */
#[test]
fn everybody_a_record_in_version_2_names_is_asked_about() {
    let cases = cases();
    let rows = cases["rows"].as_array().unwrap();
    let [first, one] = [rows.iter().find(|row| row["id"].is_null()).unwrap(), &rows[0]].map(record_of);
    let origin = ServedOrigin {
        envelope: vec![2; 80],
        signer_id: Some("ABCDEF00-0000-4000-8000-000000000007".into()),
        signature: Some(vec![4; 64]),
        key_envelope: vec![3; 72],
    };
    let rekey = |signature| Some(ServedRekey { signature, origin: origin.clone() });
    let change = one.signature.clone().unwrap();
    let records = vec![
        first.clone(),
        one.clone(),
        ServedRecord { rekey: rekey(vec![5; 64]), ..first.clone() },
        ServedRecord { rekey: rekey(change), signature: None, ..first },
    ];
    let maya = text(&cases["maya"]);
    let both = vec![maya.clone(), "abcdef00-0000-4000-8000-000000000007".to_string()];
    assert_eq!(version_two_people(records), [vec![], vec![maya], vec![], both]);
}
