//! What a row keeps of a writer's signature, read as the web and the server read it: `fixtures/record-signature-cases.json`,
//! written by hand and read by `packages/crypto/src/drive/record-signature.test.ts` as well. A row one of them reads
//! otherwise would name another writer or another key.

use hushos_core::*;
use serde_json::Value;

fn hex(text: &Value) -> Vec<u8> {
    let text = text.as_str().unwrap();
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
}

#[test]
fn every_row_reads_as_it_does_on_the_web_and_packs_to_the_same_bytes() {
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/record-signature-cases.json")).unwrap();
    let signature = hex(&fixture["signature"]);
    for case in fixture["cases"].as_array().unwrap() {
        let (name, served, read) = (&case["name"], hex(&case["served"]), &case["read"]);
        let got = record_signature_read(served.clone());
        let expected = match read["is"].as_str() {
            None => {
                assert!(got.is_err(), "{name}");
                continue;
            }
            Some("v1") => ServedSignature::V1 { signature: signature.clone() },
            Some("newer") => ServedSignature::Newer,
            Some(_) => {
                let signed = RecordSignature {
                    form: match read["form"].as_str().unwrap() {
                        "written" => SignatureForm::Written,
                        "saved" => SignatureForm::Saved,
                        "resealed" => SignatureForm::Resealed,
                        "rekeyed" => SignatureForm::Rekeyed,
                        other => panic!("{other}"),
                    },
                    writer: match read["writer"].as_str().unwrap() {
                        "account" => WriterKind::Account,
                        "link" => WriterKind::Link,
                        other => panic!("{other}"),
                    },
                    version: read["version"].as_u64().unwrap().try_into().unwrap(),
                    link_id: read["linkId"].as_str().map(Into::into),
                    origin_version: read["originVersion"].as_u64().map(|version| version.try_into().unwrap()),
                    held: read["held"].as_bool().unwrap(),
                    signature: signature.clone(),
                };
                assert_eq!(record_signature_pack(signed.clone()).unwrap(), served, "{name}");
                ServedSignature::V2 { signed }
            }
        };
        assert_eq!(got.unwrap(), expected, "{name}");
    }
}

#[test]
fn a_signature_nobody_could_read_back_is_not_packed() {
    let good = RecordSignature {
        form: SignatureForm::Resealed,
        writer: WriterKind::Account,
        version: 1,
        link_id: None,
        origin_version: None,
        held: false,
        signature: vec![7; 64],
    };
    let link = "0a1b2c3d-4e5f-4678-89ab-cdef01234567";
    assert!(record_signature_pack(good.clone()).is_ok());
    for bad in [
        RecordSignature { version: 0, ..good.clone() },
        RecordSignature { link_id: Some(link.into()), ..good.clone() },
        RecordSignature { writer: WriterKind::Link, ..good.clone() },
        RecordSignature { writer: WriterKind::Link, link_id: Some(link.to_uppercase()), ..good.clone() },
        RecordSignature { origin_version: Some(1), ..good.clone() },
        RecordSignature { form: SignatureForm::Rekeyed, ..good.clone() },
        RecordSignature { form: SignatureForm::Rekeyed, origin_version: Some(0), ..good.clone() },
        RecordSignature { held: true, ..good.clone() },
        RecordSignature { signature: vec![7; 63], ..good.clone() },
    ] {
        assert!(record_signature_pack(bad.clone()).is_err(), "{bad:?}");
    }
}
