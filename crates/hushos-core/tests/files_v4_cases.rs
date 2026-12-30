//! The cases both languages are held to about records signed in version 2, the writers they name and a stored chunk
//! (docs/identity-v3-design.md 4 and 5). `packages/crypto/scripts/files-v4-cases.ts` writes them, with every answer
//! stated by hand, and `packages/crypto/src/drive/files-v4-cases.test.ts` reads the same file. An answer that differs
//! between the two would blame a writer on one device and clear them on another.

mod common;

use common::groups::{b, n, s};
use hushos_core::*;
use serde_json::Value;

fn cases() -> Value {
    serde_json::from_str(include_str!("../fixtures/files-v4-cases.json")).unwrap()
}
fn each<'a>(cases: &'a Value, list: &str) -> &'a [Value] {
    let list = cases[list].as_array().unwrap();
    assert!(!list.is_empty());
    list
}
/* Bytes that may be null, or none at all. */
fn maybe(of: &Value, field: &str) -> Option<Vec<u8>> {
    match of[field].as_str() {
        Some("") => Some(vec![]),
        Some(_) => Some(b(of, field)),
        None => {
            assert!(of[field].is_null(), "{field}");
            None
        }
    }
}

/* Built as it stands, not read: a case may name a writer nobody could be. */
fn writer(of: &Value) -> RecordWriter {
    match s(of, "kind").as_str() {
        "account" => RecordWriter::Account { user_id: s(of, "userId"), key_version: n(of, "keyVersion") },
        "link" => RecordWriter::Link { link_id: s(of, "linkId"), generation: n(of, "generation") },
        kind => panic!("{kind}"),
    }
}
fn keys(cases: &Value, name: &Value) -> WriterKeys {
    let of = &cases["keys"][name.as_str().unwrap()];
    WriterKeys {
        writer: writer(&of["writer"]),
        signing_public_key: b(of, "signingPublicKey"),
        ml_dsa_public_key: b(of, "mlDsaPublicKey"),
    }
}
fn trusted(cases: &Value, of: &Value) -> Option<TrustedWriter> {
    (!of.is_null()).then(|| TrustedWriter {
        current: keys(cases, &of["current"]),
        retired: of["retired"].as_array().unwrap().iter().map(|name| keys(cases, name)).collect(),
        seen: of["seen"].as_bool().unwrap(),
        only_version2: of["onlyVersion2"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| keys(cases, name).signing_public_key)
            .collect(),
    })
}
fn record(of: &Value) -> SignedRecord {
    let (at, envelope) = (&of["statement"], b(of, "envelope"));
    match s(of, "record").as_str() {
        "metadata" => SignedRecord::Metadata {
            statement: MetadataStatement {
                workspace_id: s(at, "workspaceId"),
                node_id: s(at, "nodeId"),
                kind: if s(at, "kind") == "folder" { NodeKind::Folder } else { NodeKind::File },
                metadata_version: n(at, "metadataVersion"),
            },
            envelope,
        },
        _ => SignedRecord::Version {
            statement: VersionStatement {
                workspace_id: s(at, "workspaceId"),
                node_id: s(at, "nodeId"),
                version_id: s(at, "versionId"),
                object_id: s(at, "objectId"),
                content_suite: n(at, "contentSuite") as u32,
            },
            envelope,
            bytes: match of["bytes"]["root"].as_str() {
                Some(root) => StoredBytes::Root { root: root.into() },
                None => StoredBytes::Unread,
            },
        },
    }
}
fn origin(of: &Value) -> KeptOrigin {
    KeptOrigin {
        writer: writer(&of["writer"]),
        envelope: b(of, "envelope"),
        signature: b(of, "signature"),
        key_epoch: n(of, "keyEpoch"),
        key_envelope: b(of, "keyEnvelope"),
        held: of["held"].as_bool().unwrap(),
    }
}
fn proof(cases: &Value, of: &Value) -> Option<BatchProof> {
    (!of.is_null()).then(|| {
        let signatures = &cases["latticeSignatures"];
        BatchProof {
            signature: base64url_decode(signatures[n(of, "signature") as usize].as_str().unwrap().into())
                .unwrap(),
            place: BatchPlace {
                count: n(of, "count") as u32,
                index: n(of, "index") as u32,
                path: maybe(of, "path").unwrap(),
            },
        }
    })
}
fn verdict(of: &Value) -> SignedVerdict {
    SignedVerdict::Of(match of.as_str().unwrap() {
        "by-link" => return SignedVerdict::ByLink,
        "rekeyed" => return SignedVerdict::Rekeyed,
        "newer-app" => return SignedVerdict::NewerApp,
        "verified" => Integrity::Verified,
        "seen" => Integrity::Seen,
        "saved-from-link" => Integrity::SavedFromLink,
        "resealed" => Integrity::Resealed,
        "retired-key" => Integrity::RetiredKey,
        "unknown-signer" => Integrity::UnknownSigner,
        "bad-signature" => Integrity::BadSignature,
        "unsigned" => Integrity::Unsigned,
        "unchecked" => Integrity::Unchecked,
        other => panic!("{other}"),
    })
}

#[test]
fn a_record_is_judged_as_the_cases_say() {
    let cases = cases();
    for at in each(&cases, "records") {
        let form = match s(&at["as"], "form").as_str() {
            "written" => RecordForm::Written,
            "saved" => RecordForm::Saved,
            "resealed" => RecordForm::Resealed,
            "rekeyed" => RecordForm::Rekeyed { origin: origin(&at["as"]["origin"]) },
            form => panic!("{form}"),
        };
        let (by, signature) = (writer(&at["as"]["writer"]), maybe(at, "signature"));
        let (signed, trusted) = (record(&at["signed"]), trusted(&cases, &at["trusted"]));
        let listed =
            record_integrity(signed.clone(), form.clone(), by.clone(), signature.clone(), trusted.clone());
        assert_eq!(listed, verdict(&at["listed"]), "listed: {}", s(at, "name"));
        let whole = whole_integrity(signed, form, by, signature, proof(&cases, &at["proof"]), trusted);
        assert_eq!(whole, verdict(&at["whole"]), "whole: {}", s(at, "name"));
    }
}

#[test]
fn a_record_locked_again_is_judged_as_the_cases_say() {
    let cases = cases();
    for at in each(&cases, "kept") {
        let row = &at["row"];
        let served = RekeyedRow {
            record: record(&row["signed"]),
            writer: writer(&row["writer"]),
            signature: maybe(row, "signature"),
            origin: origin(&row["origin"]),
            form: match row["form"].as_str() {
                None => KeptForm::VersionOne,
                Some("written") => KeptForm::Written,
                Some("saved") => KeptForm::Saved,
                Some("resealed") => KeptForm::Resealed,
                Some(form) => panic!("{form}"),
            },
            proofs: row["proofs"].is_object().then(|| KeptProofs {
                rekeyer: proof(&cases, &row["proofs"]["rekeyer"]),
                origin: proof(&cases, &row["proofs"]["origin"]),
            }),
        };
        let trust = &at["trust"];
        let trust = trust.is_object().then(|| KeptTrust {
            rekeyer: trusted(&cases, &trust["rekeyer"]),
            origin: trusted(&cases, &trust["origin"]),
        });
        let expected = &at["expected"];
        let expected = OriginVerdicts {
            origin: verdict(&expected["origin"]),
            rekeyer: verdict(&expected["rekeyer"]),
            bound: expected["bound"].as_bool(),
        };
        assert_eq!(kept_integrity(served, maybe(at, "nodeKey"), trust), expected, "{}", s(at, "name"));
    }
}

#[test]
fn a_record_locked_again_in_version_1_is_judged_as_the_cases_say() {
    let cases = cases();
    for at in each(&cases, "mixed") {
        let (row, origin) = (&at["row"], &at["row"]["origin"]);
        let served = MixedRow {
            record: record(&row["signed"]),
            key_epoch: n(row, "keyEpoch"),
            signature: maybe(row, "signature"),
            origin_envelope: b(origin, "envelope"),
            origin_signer_id: origin["signerId"].as_str().map(str::to_owned),
            origin_signature: b(origin, "signature"),
            origin_key_envelope: b(origin, "keyEnvelope"),
        };
        let half = if row["proof"].is_object() { proof(&cases, &row["proof"]) } else { None };
        let asked = if row["proof"] == "not asked" { Asked::Not } else { Asked::Proof(half.as_ref()) };
        let trust = &at["trust"];
        let trust = trust.is_object().then(|| MixedTrust {
            // A member on version 2: a reader goes by their Ed25519 keys, whichever version those had.
            rekeyer: trusted(&cases, &trust["rekeyer"]).map(|by| TrustedKeys {
                current: by.current.signing_public_key,
                retired: by.retired.into_iter().map(|keys| keys.signing_public_key).collect(),
                seen: by.seen,
                only_version2: by.only_version2,
            }),
            origin: trusted(&cases, &trust["origin"]),
        });
        let expected = &at["expected"];
        let expected = OriginVerdicts {
            origin: verdict(&expected["origin"]),
            rekeyer: verdict(&expected["rekeyer"]),
            bound: expected["bound"].as_bool(),
        };
        let found = mixed_integrity(served, asked, maybe(at, "nodeKey"), trust);
        assert_eq!(found, expected, "{}", s(at, "name"));
    }
}

#[test]
fn a_chunk_opens_only_as_the_one_its_writer_stored() {
    let cases = cases();
    let chunk = &cases["chunk"];
    let (object, plaintext) = (&chunk["object"], b(chunk, "plaintext"));
    for at in each(chunk, "parts") {
        let stored = StoredObject {
            object_id: s(object, "objectId"),
            content_nonce: b(object, "contentNonce"),
            object_bytes: n(object, "objectBytes"),
        };
        let content = Content {
            workspace_id: s(chunk, "workspaceId"),
            object_id: s(object, "objectId"),
            suite: 4,
            key: b(chunk, "contentKey").into(),
            nonce: b(object, "contentNonce"),
            plaintext_size: plaintext.len() as u64,
            thumbnail_bytes: 0,
            thumbnail_hash: None,
            hashes: None,
        };
        let opened = CheckedHashes::new(stored, b(at, "hashes"), s(chunk, "root"))
            .and_then(|list| signed_chunk_decrypt(content, &list, 0, b(at, "part")));
        if at["opens"].as_bool().unwrap() {
            assert_eq!(opened.unwrap(), plaintext, "{}", s(at, "name"));
        } else {
            assert!(opened.is_err(), "{}", s(at, "name"));
        }
    }
}
