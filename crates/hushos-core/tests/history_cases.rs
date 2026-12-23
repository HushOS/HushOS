//! A past key's name, its entry and the list of what it sealed, on the cases both twins are held to;
//! `packages/crypto/src/drive/history.test.ts` holds the web to the same file. A form that differs by one byte on one
//! client has another's lists fail there, and its files' earlier versions stop opening.

use hushos_core::{
    history_checked_list, history_entry_open, history_entry_seal, history_is_listed, history_key_id,
    history_listed_version, history_sign_list, HistoryCloses, HistoryEntry, HistoryEntryContext, HistoryList,
    ListedVersion, RecordWriter, SecretBytes,
};
use serde_json::Value;
use sha2::{Digest as _, Sha256};

fn cases() -> Value {
    serde_json::from_str(include_str!("../fixtures/history-cases.json")).expect("the cases")
}
fn each<'a>(cases: &'a Value, of: &str) -> &'a Vec<Value> {
    let some = cases[of].as_array().expect("a list of cases");
    assert!(!some.is_empty(), "{of}");
    some
}
fn text(value: &Value) -> String {
    value.as_str().expect("a text").to_owned()
}
fn number(value: &Value) -> u64 {
    value.as_u64().expect("a number")
}
fn bytes(value: &Value) -> Vec<u8> {
    hushos_core::base64url_decode(text(value)).expect("bytes")
}
fn some_bytes(value: &Value) -> Option<Vec<u8>> {
    (!value.is_null()).then(|| bytes(value))
}

#[test]
fn a_key_has_the_name_every_client_gives_it() {
    let cases = cases();
    for case in each(&cases, "keyIds") {
        assert_eq!(history_key_id(SecretBytes::new(bytes(&case["key"]))).unwrap(), bytes(&case["keyId"]));
    }
    assert!(history_key_id(SecretBytes::new(vec![0; 31])).is_err());
}

#[test]
fn a_version_has_the_place_on_a_list_every_client_gives_it() {
    let cases = cases();
    for case in each(&cases, "versions") {
        let (name, version) = (text(&case["name"]), &case["version"]);
        let (id, at) = (text(&version["writer"][1]), number(&version["writer"][2]));
        let place = history_listed_version(
            number(&case["listVersion"]) as u32,
            ListedVersion {
                version_id: text(&version["versionId"]),
                object_id: text(&version["objectId"]),
                content_suite: number(&version["contentSuite"]) as u32,
                content_key_envelope: bytes(&version["contentKeyEnvelope"]),
                writer: match version["writer"][0].as_str() {
                    Some("account") => RecordWriter::Account { user_id: id, key_version: at },
                    _ => RecordWriter::Link { link_id: id, generation: at },
                },
                signature: some_bytes(&version["signature"]),
                rekey_signature: some_bytes(&version["rekeySignature"]),
            },
        );
        if case["refused"] == true {
            assert!(place.is_err(), "{name}");
        } else {
            assert_eq!(place.expect(&name), some_bytes(&case["listed"]), "{name}");
        }
    }
}

fn list_of(list: &Value) -> HistoryList {
    HistoryList {
        version: number(&list["version"]) as u32,
        workspace_id: text(&list["workspaceId"]),
        node_id: text(&list["nodeId"]),
        closes: match list["closes"][0].as_str() {
            Some("key") => HistoryCloses::Key { key_id: bytes(&list["closes"][1]) },
            _ => HistoryCloses::Upgrade,
        },
        signer_id: text(&list["signer"]["userId"]),
        signer_key_version: number(&list["signer"]["keyVersion"]),
    }
}
fn checked(case: &Value) -> Option<Vec<u8>> {
    history_checked_list(
        list_of(&case["list"]),
        bytes(&case["listed"]),
        bytes(&case["signature"]),
        bytes(&case["signingPublicKey"]),
    )
}

#[test]
fn a_list_holds_as_it_was_signed_and_in_no_other_way() {
    let cases = cases();
    for case in each(&cases, "lists") {
        let (name, listed) = (text(&case["name"]), bytes(&case["listed"]));
        assert_eq!(checked(case), Some(bytes(&case["digest"])), "{name}");
        // Signed here it is the same, bit for bit: Ed25519 has one signature for a statement.
        let signed = history_sign_list(
            list_of(&case["list"]),
            (listed.len() / 32) as u64,
            Sha256::digest(&listed).to_vec(),
            SecretBytes::new(bytes(&case["signingSeed"])),
        )
        .expect(&name);
        assert_eq!(signed.signature, bytes(&case["signature"]), "{name}");
        assert_eq!(signed.statement_digest, bytes(&case["digest"]), "{name}");
    }
    for case in each(&cases, "refusedLists") {
        assert_eq!(checked(case), None, "{}", case["name"]);
    }
}

#[test]
fn what_is_on_a_list_is_found_there_and_nothing_across_two_of_its_places() {
    let listed = bytes(&each(&cases(), "lists")[0]["listed"]);
    for at in [0, 32] {
        assert!(history_is_listed(listed.clone(), listed[at..at + 32].to_vec()).unwrap());
    }
    assert!(!history_is_listed(listed.clone(), listed[16..48].to_vec()).unwrap());
    assert!(history_is_listed(listed[1..].to_vec(), listed[..32].to_vec()).is_err());
}

fn context(of: &Value) -> HistoryEntryContext {
    HistoryEntryContext {
        workspace_id: text(&of["workspaceId"]),
        node_id: text(&of["nodeId"]),
        key_id: bytes(&of["keyId"]),
        key_epoch: number(&of["keyEpoch"]),
    }
}

#[test]
fn an_entry_opens_where_it_belongs_and_nowhere_else() {
    let cases = cases();
    for case in each(&cases, "entries") {
        let name = text(&case["name"]);
        let (ctx, present) = (context(&case["context"]), SecretBytes::new(bytes(&case["presentKey"])));
        let opened = history_entry_open(ctx.clone(), present.clone(), bytes(&case["envelope"]));
        if case["opens"].is_null() {
            assert!(opened.is_err(), "{name}");
            continue;
        }
        let expected = HistoryEntry {
            key: SecretBytes::new(bytes(&case["opens"]["key"])),
            list: some_bytes(&case["opens"]["list"]),
            upgrade: some_bytes(&case["opens"]["upgrade"]),
            reserved: some_bytes(&case["opens"]["reserved"]),
        };
        assert_eq!(opened.expect(&name), expected, "{name}");
        // Sealed again for the next key change, all of it goes along as it is.
        let next = HistoryEntryContext { key_epoch: ctx.key_epoch + 1, ..ctx.clone() };
        let fresh = SecretBytes::new(vec![7; 32]);
        let again = history_entry_seal(next.clone(), fresh.clone(), expected.clone()).expect(&name);
        assert_eq!(history_entry_open(next.clone(), fresh.clone(), again.clone()).expect(&name), expected);
        assert!(history_entry_open(ctx, fresh, again.clone()).is_err(), "{name}");
        assert!(history_entry_open(next, present, again).is_err(), "{name}");
    }
}

#[test]
fn no_entry_is_made_of_a_key_under_anothers_name_or_of_zeros_for_a_list() {
    let cases = cases();
    let case = &each(&cases, "entries")[0];
    let (present, key) = (bytes(&case["presentKey"]), bytes(&case["opens"]["key"]));
    let seal = |key: &[u8], [list, upgrade, reserved]: [Option<Vec<u8>>; 3]| {
        let entry = HistoryEntry { key: SecretBytes::new(key.to_vec()), list, upgrade, reserved };
        history_entry_seal(context(&case["context"]), SecretBytes::new(present.clone()), entry)
    };
    assert!(seal(&key, [None, None, None]).is_ok());
    assert!(seal(&present, [None, None, None]).is_err());
    let zeros = Some(vec![0; 32]);
    assert!(seal(&key, [zeros.clone(), None, None]).is_err());
    assert!(seal(&key, [None, zeros.clone(), None]).is_err());
    assert!(seal(&key, [None, None, zeros]).is_err());
}
