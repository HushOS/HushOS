//! Who wrote a record in a family folder where version 2 has a part in it, and what a copy of it may be signed as
//! (docs/identity-v3-design.md 4). `packages/crypto/scripts/version-two-family-cases.ts` writes the cases, with every
//! answer stated by hand, and `packages/crypto/src/groups/version-two-family-cases.test.ts` reads the same file. An
//! answer that differs between the two would blame a member on one device and clear them on another.

use super::group_trust::{
    accept_rosters, AcceptedRosters, GroupAnchor, GroupReading, GroupVerdict, RosterChain, WriterPin,
};
use super::group_verdicts::{
    copy_prior, GroupWriter, Judge, NoKeptKeys, RecordReader, RecordStatement, RecordVerdict, ServedRecord,
};
use super::groups::tests::{reader, GROUP};
use super::groups::{GroupPublicKey, GroupSignature, SignedGroupStatement};
use super::rotation_records::ServedRekey;
use crate::account::identity::ServedKeys;
use crate::drive::record_verdicts::{asked_prior, family_copy_prior, key_change_prior};
use crate::drive::signature_halves::{signature_half_ids, SignatureHalves};
use crate::primitives::bytes::decode;
use crate::primitives::signatures::{
    digest, Integrity, MetadataStatement, NodeKind, ServedOrigin, TrustedKeys,
};
use crate::trust::contact_follow::identity_links_read;
use crate::trust::contacts::PinKeys;
use crate::trust::only_version2::SigningIdentity;
use crate::trust::writer_keys::SignerPin;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use zeroize::Zeroizing;

fn s(of: &Value) -> String {
    of.as_str().unwrap().to_string()
}
fn b(of: &Value) -> Vec<u8> {
    decode("field", &s(of), None).unwrap()
}
fn all(of: &Value) -> &[Value] {
    of.as_array().unwrap()
}

struct Cases {
    cases: Value,
    chains: HashMap<String, Arc<AcceptedRosters>>,
}

impl Cases {
    fn new() -> Cases {
        let cases: Value =
            serde_json::from_str(include_str!("../../fixtures/version-two-family-cases.json")).unwrap();
        let people = cases["people"].as_object().unwrap().values();
        let ml_dsa: HashMap<_, _> = people
            .map(|who| s(&who["served"]["mlDsaPublicKey"]))
            .map(|key| (digest(&decode("key", &key, None).unwrap()), key))
            .collect();
        let first = GroupPublicKey {
            ed25519_public_key: s(&cases["firstKeys"]["ed25519PublicKey"]),
            ml_dsa_public_key: s(&cases["firstKeys"]["mlDsaPublicKey"]),
        };
        let accepted = |rosters: &Value| {
            let signed = |at: &Value| SignedGroupStatement {
                statement: b(&at["statement"]),
                signature: GroupSignature {
                    ed25519: b(&at["signature"]["ed25519"]),
                    ml_dsa: b(&at["signature"]["mlDsa"]),
                },
                signer_signature: b(&at["signerSignature"]),
            };
            let rosters = all(rosters).iter().map(signed).collect();
            let anchor = Some(GroupAnchor::Created);
            let (group, keys) = (GROUP.to_string(), ml_dsa.clone());
            match accept_rosters(group, first.clone(), anchor, vec![], rosters, vec![], keys, reader(), None)
            {
                Ok(RosterChain::Accepted { chain }) => chain,
                other => panic!("{other:?}"),
            }
        };
        let chains = cases["chains"].as_object().unwrap();
        let chains = chains.iter().map(|(name, rosters)| (name.clone(), accepted(rosters))).collect();
        Cases { cases, chains }
    }

    fn person(&self, name: &Value) -> &Value {
        &self.cases["people"][name.as_str().unwrap()]
    }

    fn id(&self, name: &Value) -> Option<String> {
        (!name.is_null()).then(|| s(&self.person(name)["userId"]))
    }

    fn keys(&self, name: &Value) -> TrustedKeys {
        let current = b(&self.person(name)["served"]["signingPublicKey"]);
        TrustedKeys { current, retired: vec![], seen: false, only_version2: vec![] }
    }

    fn writer(&self, given: &Value) -> GroupWriter {
        let served = (!given["served"].is_null()).then(|| &self.person(&given["served"])["served"]);
        let links = given["links"].as_array().map(|names| {
            let links =
                names.iter().map(|name| self.cases["links"][name.as_str().unwrap()].clone()).collect();
            identity_links_read(Value::Array(links).to_string()).unwrap()
        });
        let pin = |name: &Value| (!name.is_null()).then(|| &self.person(name)["pin"]);
        GroupWriter {
            user_id: self.id(&given["user"]).unwrap(),
            pinned: pin(&given["pinned"]).map(|pin| WriterPin {
                key_version: pin["keyVersion"].as_u64(),
                encryption_public_key: s(&pin["encryptionPublicKey"]),
                signing_public_key: s(&pin["signingPublicKey"]),
                ml_dsa_public_key_hash: s(&pin["mlDsaPublicKeyHash"]),
                trusted_via: None,
            }),
            served: served.map(|keys| ServedKeys {
                key_version: given["version"].as_u64().or(keys["keyVersion"].as_u64()).unwrap(),
                encryption_public_key: s(&keys["encryptionPublicKey"]),
                signing_public_key: s(&keys["signingPublicKey"]),
                ml_dsa_public_key: s(&keys["mlDsaPublicKey"]),
                kem_public_key: s(&keys["kemPublicKey"]),
            }),
            links,
            personal: (!given["personal"].is_null()).then(|| self.keys(&given["personal"])),
            gone: given["gone"] == json!(true),
            kept: given["kept"].as_str().map(|kept| match kept {
                "nothing" => NoKeptKeys::Nothing,
                _ => NoKeptKeys::NoAnswer,
            }),
            keys_signature: served
                .filter(|_| given["unsaid"].is_null())
                .map(|keys| s(&keys["keysSignature"])),
            pin: pin(&given["personal"]).map(|pin| SignerPin {
                keys: PinKeys {
                    key_version: pin["keyVersion"].as_u64(),
                    encryption_public_key: s(&pin["encryptionPublicKey"]),
                    signing_public_key: s(&pin["signingPublicKey"]),
                    ml_dsa_public_key_hash: Some(s(&pin["mlDsaPublicKeyHash"])),
                    kem_public_key_hash: None,
                    fingerprint: String::new(),
                    only_version2: given["noted"]
                        .as_bool()
                        .map(|_| s(&pin["signingPublicKey"]))
                        .into_iter()
                        .collect(),
                },
                replaced_keys: vec![],
            }),
        }
    }

    fn judge(&self, case: &Value, halves: &Arc<SignatureHalves>) -> Judge {
        let reading = case["chain"].as_str().map_or(GroupReading::Unavailable, |name| {
            GroupReading::Accepted { chain: Arc::clone(&self.chains[name]) }
        });
        let me = &self.person(&case["me"])["served"];
        let reader = RecordReader {
            user_id: self.id(&case["me"]).unwrap(),
            keys: self.keys(&case["me"]),
            identities: vec![SigningIdentity {
                key_version: me["keyVersion"].as_u64().unwrap(),
                signing_public_key: s(&me["signingPublicKey"]),
                ml_dsa_public_key: Some(s(&me["mlDsaPublicKey"])),
            }],
        };
        let area = s(&self.cases["statement"]["workspaceId"]);
        let writers = all(&case["writers"]).iter().map(|writer| self.writer(writer)).collect();
        let areas = HashMap::from([(area.clone(), 1)]);
        Judge::new(GROUP.into(), area, reading, areas, reader, writers, None)
            .with_halves(Some(Arc::clone(halves)))
    }

    fn statement(&self) -> RecordStatement {
        let at = &self.cases["statement"];
        let statement = MetadataStatement {
            workspace_id: s(&at["workspaceId"]),
            node_id: s(&at["nodeId"]),
            kind: NodeKind::File,
            metadata_version: at["metadataVersion"].as_u64().unwrap(),
        };
        RecordStatement::Metadata { statement }
    }

    /* A half as the server hands it out, for the signature it is asked for by; nothing where it was left out. */
    fn give(&self, halves: &SignatureHalves, signature: &[u8], half: &Value) {
        let mut record = self.record(&self.cases["envelope"], &Value::Null);
        record.signature = Some(signature.to_vec());
        let ids = signature_half_ids(vec![record]);
        let answer = match (ids.first(), half["signature"].as_u64()) {
            (Some(id), Some(at)) => json!({
                "batches": [{
                    "count": half["count"], "signature": self.cases["latticeSignatures"][at as usize],
                }],
                "records": [{ "id": id, "batch": 0, "index": half["index"], "path": half["path"] }],
            }),
            _ => json!({ "batches": [], "records": [] }),
        };
        halves.add(ids, answer.to_string()).unwrap();
    }

    fn record(&self, envelope: &Value, signer: &Value) -> ServedRecord {
        ServedRecord {
            statement: self.statement(),
            key_epoch: Some(1),
            envelope: b(envelope),
            signer: self.id(signer),
            signature: None,
            rekey: None,
        }
    }
}

fn word(verdict: GroupVerdict) -> &'static str {
    match verdict {
        GroupVerdict::Verified => "verified",
        GroupVerdict::Seen => "seen",
        GroupVerdict::SavedFromLink => "saved-from-link",
        GroupVerdict::Resealed => "resealed",
        GroupVerdict::RetiredKey => "retired-key",
        GroupVerdict::UnknownSigner => "unknown-signer",
        GroupVerdict::BadSignature => "bad-signature",
        GroupVerdict::Unsigned => "unsigned",
        GroupVerdict::Unchecked => "unchecked",
        GroupVerdict::KeyConflict => "key-conflict",
        GroupVerdict::FormerMember => "former-member",
        GroupVerdict::NewerApp => "newer-app",
        GroupVerdict::Untold => "untold",
        GroupVerdict::Unasked => "unasked",
    }
}

fn form_of(prior: Integrity) -> &'static str {
    match prior {
        Integrity::Verified | Integrity::Seen => "ordinary",
        Integrity::SavedFromLink => "saved",
        _ => "resealed",
    }
}

fn check_signing(
    case: &Value,
    judge: Judge,
    halves: &SignatureHalves,
    record: ServedRecord,
    node_key: Option<Zeroizing<Vec<u8>>>,
) {
    let verdict = judge.signing().record(&record, node_key);
    if let Some(put_back) = case["putBack"].as_str() {
        let prior = key_change_prior(&record, &verdict, Some(halves));
        assert_eq!(form_of(prior), put_back, "put back in a key change: {}", case["name"]);
    }
    let Some(copy) = case.get("copy") else { return };
    if let Some(to_sign) = case["toSign"].as_str() {
        assert_eq!(word(verdict.writer()), to_sign, "what is signed by {}", case["name"]);
    }
    let form = family_copy_prior(&record, &verdict, Some(halves)).ok().map(form_of);
    assert_eq!(json!(form), *copy, "a copy of {}", case["name"]);
}

/* Nothing a person asks for signs by what nobody asked about, and a key change signs it as nobody's. */
fn not_signed_again(said: &str, record: &ServedRecord, verdict: &RecordVerdict, halves: &SignatureHalves) {
    if said != "unasked" {
        return;
    }
    assert!(copy_prior(verdict.writer()).is_err());
    assert!(family_copy_prior(record, verdict, Some(halves)).is_err());
    assert!(asked_prior(record, verdict, Some(halves)).is_err());
    assert_eq!(key_change_prior(record, verdict, Some(halves)), Integrity::Resealed);
}

#[test]
fn a_record_is_judged_and_copied_as_the_shared_answer() {
    let cases = Cases::new();
    for case in all(&cases.cases["cases"]) {
        let signature = b(&cases.cases["rows"][s(&case["row"])]["signature"]);
        let halves = SignatureHalves::new();
        // None: asked for, and left out.
        let half = case["half"].as_str().map_or(&Value::Null, |whose| &cases.cases["rows"][whose]["half"]);
        cases.give(&halves, &signature, half);
        let mut record = cases.record(&cases.cases["envelope"], &case["signer"]);
        record.signature = Some(signature.clone());
        let judge = cases.judge(case, &halves);
        let found =
            judge.signed(&record.statement, &record.envelope, record.signer.as_deref(), Some(&signature));
        let expected = (case["expected"].as_str().unwrap(), case["byFamily"] == json!(true));
        assert_eq!((word(found.verdict), found.via.is_some()), expected, "{}", case["name"]);
        // As a list shows it: nobody asked for its half.
        if let Some(unasked) = case["unasked"].as_str() {
            let none = SignatureHalves::new();
            let verdict = cases.judge(case, &none).record(&record, None);
            assert_eq!(word(verdict.writer()), unasked, "without asking, {}", case["name"]);
            not_signed_again(unasked, &record, &verdict, &none);
        }
        check_signing(case, judge, &halves, record, None);
    }
}

#[test]
fn a_record_locked_again_is_judged_and_copied_as_the_shared_answer() {
    let cases = Cases::new();
    let node_key = b(&cases.cases["nodeKey"]);
    for case in all(&cases.cases["keptCases"]) {
        let locked = &cases.cases["locked"][s(&case["record"])];
        let origin = &locked["origin"];
        let halves = SignatureHalves::new();
        for (whose, signed) in [("writer", origin), ("change", &locked["change"])] {
            let left_out = all(&case["without"]).iter().any(|out| out == whose);
            let half = if left_out { &Value::Null } else { &signed["half"] };
            cases.give(&halves, &b(&signed["signature"]), half);
        }
        let rekey = ServedRekey {
            origin: ServedOrigin {
                envelope: b(&origin["envelope"]),
                signer_id: origin["signerId"].as_str().map(str::to_string),
                signature: Some(b(&origin["signature"])),
                key_envelope: b(&origin["keyEnvelope"]),
            },
            signature: b(&locked["change"]["signature"]),
        };
        let mut record = cases.record(&locked["envelope"], &case["rekeyer"]);
        (record.key_epoch, record.rekey) = (Some(2), Some(rekey.clone()));
        let judge = cases.judge(case, &halves);
        let found = judge.rekeyed(
            &record.statement,
            2,
            &record.envelope,
            &rekey,
            record.signer.as_deref(),
            Some(Zeroizing::new(node_key.clone())),
        );
        let said = json!([word(found.origin.verdict), word(found.rekeyer.verdict), found.bound]);
        assert_eq!(said, case["expected"], "{}", case["name"]);
        if let Some(unasked) = case.get("unasked") {
            let none = SignatureHalves::new();
            let node_key = Some(Zeroizing::new(node_key.clone()));
            let verdict = cases.judge(case, &none).record(&record, node_key);
            let RecordVerdict::Rekeyed { verdict: found } = &verdict else { panic!("by its key change") };
            let said = json!([word(found.origin.verdict), word(found.rekeyer.verdict), found.bound]);
            assert_eq!(said, *unasked, "without asking, {}", case["name"]);
            not_signed_again(unasked[0].as_str().unwrap(), &record, &verdict, &none);
        }
        check_signing(case, judge, &halves, record, Some(Zeroizing::new(node_key.clone())));
    }
}

/* A half the server left out of its answer isn't one nobody asked for, whichever of the two it is. */
#[test]
fn a_half_left_out_is_never_one_nobody_asked_for() {
    let cases = Cases::new();
    let case =
        all(&cases.cases["keptCases"]).iter().find(|one| one["name"] == "its writer’s, whoever locked it");
    let case = case.unwrap();
    let locked = &cases.cases["locked"][s(&case["record"])];
    let (origin, change) = (&locked["origin"], &locked["change"]);
    let rekey = ServedRekey {
        origin: ServedOrigin {
            envelope: b(&origin["envelope"]),
            signer_id: origin["signerId"].as_str().map(str::to_string),
            signature: Some(b(&origin["signature"])),
            key_envelope: b(&origin["keyEnvelope"]),
        },
        signature: b(&change["signature"]),
    };
    let mut record = cases.record(&locked["envelope"], &case["rekeyer"]);
    (record.key_epoch, record.rekey) = (Some(2), Some(rekey));
    // None: nobody asked. Some(false): left out. Some(true): here.
    for (writers, changes, expected) in [
        (None, Some(true), ["unasked", "verified"]),
        (Some(true), None, ["verified", "unasked"]),
        (Some(false), None, ["unchecked", "unasked"]),
        (None, Some(false), ["unchecked", "unchecked"]),
        (Some(false), Some(true), ["unchecked", "verified"]),
    ] {
        let halves = SignatureHalves::new();
        for (signed, given) in [(origin, writers), (change, changes)] {
            let Some(is_here) = given else { continue };
            let half = if is_here { &signed["half"] } else { &Value::Null };
            cases.give(&halves, &b(&signed["signature"]), half);
        }
        let node_key = Some(Zeroizing::new(b(&cases.cases["nodeKey"])));
        let RecordVerdict::Rekeyed { verdict } = cases.judge(case, &halves).record(&record, node_key) else {
            panic!("by its key change")
        };
        let said = [word(verdict.origin.verdict), word(verdict.rekeyer.verdict)];
        assert_eq!(said, expected, "the writer's {writers:?}, the change's {changes:?}");
    }
}
