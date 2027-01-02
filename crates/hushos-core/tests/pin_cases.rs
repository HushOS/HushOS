//! The shared pin cases (`fixtures/pin-cases.json`, written by
//! `packages/crypto/scripts/pin-cases.ts` with every outcome stated by hand),
//! as this core decides them; `packages/drive/src/pin-cases.test.ts` holds the
//! web to the same. A case the twins decide otherwise is a pin the web and the
//! phones would trust differently.

use hushos_core::*;
use serde_json::Value;

fn fixture(name: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures").join(name);
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("JSON")
}

fn cases() -> Value {
    fixture("pin-cases.json")
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/* A list as the apps read one out of the settings, which may hold anything: its strings. */
fn texts(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
}

fn guard_entry(entry: &Value) -> GuardEntry {
    GuardEntry {
        revision: entry["revision"].as_u64().unwrap(),
        key_version: entry["keyVersion"].as_u64(),
        encryption_public_key: text(entry, "encryptionPublicKey").unwrap(),
        signing_public_key: text(entry, "signingPublicKey").unwrap(),
        ml_dsa_public_key_hash: text(entry, "mlDsaPublicKeyHash").unwrap(),
        kem_public_key_hash: text(entry, "kemPublicKeyHash").unwrap(),
        previous_signing_keys: vec![],
        verified: entry["verified"].as_bool().unwrap(),
        only_version2: texts(&entry["onlyVersion2"]),
    }
}

/* A pin's key fields as the settings document holds them; a pin without a fingerprint string is not one here. */
fn pin_keys(pin: &Value) -> PinKeys {
    PinKeys {
        key_version: pin.get("keyVersion").and_then(Value::as_u64),
        encryption_public_key: text(pin, "encryptionPublicKey").unwrap(),
        signing_public_key: text(pin, "signingPublicKey").unwrap(),
        ml_dsa_public_key_hash: text(pin, "mlDsaPublicKeyHash"),
        kem_public_key_hash: text(pin, "kemPublicKeyHash"),
        fingerprint: text(pin, "fingerprint").unwrap(),
        only_version2: texts(&pin["onlyVersion2"]),
    }
}

fn pin_json(pin: &PinKeys) -> Value {
    serde_json::json!({
        "encryptionPublicKey": pin.encryption_public_key,
        "signingPublicKey": pin.signing_public_key,
        "mlDsaPublicKeyHash": pin.ml_dsa_public_key_hash,
        "kemPublicKeyHash": pin.kem_public_key_hash,
        "keyVersion": pin.key_version,
        "fingerprint": pin.fingerprint,
    })
}

#[test]
fn trust_and_key_commitment_are_the_shared_ones() {
    for case in cases()["trust"].as_array().unwrap() {
        let pin = pin_keys(&case["pin"]);
        let trust = match pin_trust(pin.clone()) {
            PinTrust::Verified => "verified",
            PinTrust::Seen => "seen",
            PinTrust::Legacy => "legacy",
            PinTrust::Invalid => "invalid",
        };
        assert_eq!(trust, case["trust"].as_str().unwrap(), "{}", case["name"]);
        assert_eq!(key_commitment(pin), text(case, "commitment"), "{}", case["name"]);
    }
}

#[test]
fn comparisons_are_the_shared_ones() {
    for case in cases()["comparisons"].as_array().unwrap() {
        let served = &case["served"];
        let served = ServedContactKeys {
            key_version: served["keyVersion"].as_u64().unwrap(),
            encryption_public_key: text(served, "encryptionPublicKey").unwrap(),
            signing_public_key: text(served, "signingPublicKey").unwrap(),
            ml_dsa_public_key: text(served, "mlDsaPublicKey"),
            kem_public_key: text(served, "kemPublicKey"),
        };
        let comparison = match compare_pin(pin_keys(&case["pin"]), served) {
            PinComparison::Same => "same",
            PinComparison::Recheck => "recheck",
            PinComparison::Succession => "succession",
            PinComparison::Changed => "changed",
        };
        assert_eq!(comparison, case["expected"].as_str().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn pins_of_served_keys_are_the_shared_ones() {
    for case in cases()["servedPins"].as_array().unwrap() {
        let served = &case["served"];
        let served = ServedKeys {
            key_version: served["keyVersion"].as_u64().unwrap(),
            encryption_public_key: text(served, "encryptionPublicKey").unwrap(),
            signing_public_key: text(served, "signingPublicKey").unwrap(),
            ml_dsa_public_key: text(served, "mlDsaPublicKey").unwrap(),
            kem_public_key: text(served, "kemPublicKey").unwrap(),
        };
        let made = pin_of_served(served, case["form"] == "verified");
        match &case["expected"] {
            Value::Null => assert!(made.is_err(), "{}", case["name"]),
            expected => assert_eq!(&pin_json(&made.unwrap()), expected, "{}", case["name"]),
        }
    }
}

#[test]
fn guards_are_the_shared_ones() {
    for case in cases()["guards"].as_array().unwrap() {
        let guard = match &case["guard"] {
            Value::Null => GuardState::Absent,
            Value::String(state) if state == "unreadable" => GuardState::Unreadable,
            entry => GuardState::Held { entry: guard_entry(entry) },
        };
        let pin = (!case["pin"].is_null()).then(|| pin_keys(&case["pin"]));
        let verdict = match guard_agrees("user".into(), guard, pin, None, vec![]) {
            GuardVerdict::FirstUse => "first-use",
            GuardVerdict::Agrees => "agrees",
            GuardVerdict::Follows => "follows",
            GuardVerdict::Changed => "changed",
            GuardVerdict::Unchecked => "unchecked",
        };
        assert_eq!(verdict, case["expected"].as_str().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn which_keys_never_signed_version_1_is_the_shared_answer() {
    for case in cases()["onlyVersion2"].as_array().unwrap() {
        let identities = case["identities"].as_array().unwrap().iter().map(|one| SigningIdentity {
            key_version: one["keyVersion"].as_u64().unwrap(),
            signing_public_key: text(one, "signingPublicKey").unwrap(),
            ml_dsa_public_key: text(one, "mlDsaPublicKey"),
        });
        let found = only_version2_keys(&identities.collect::<Vec<_>>());
        assert_eq!(found, texts(&case["expected"]), "{}", case["name"]);
    }
}

#[test]
fn notes_are_joined_as_the_shared_cases_say() {
    let doc = cases();
    for case in doc["notes"].as_array().unwrap() {
        let found = only_version2_with(texts(&case["held"]), texts(&case["more"]));
        assert_eq!(found, texts(&case["expected"]), "{}", case["name"]);
    }
    for case in doc["guardNotes"].as_array().unwrap() {
        let previous = (!case["previous"].is_null()).then(|| guard_entry(&case["previous"]));
        let next = guard_entry_next(previous, pin_keys(&case["pin"])).unwrap();
        assert_eq!(next.only_version2, texts(&case["expected"]), "{}", case["name"]);
    }
}

#[test]
fn a_version_1_name_under_a_noted_key_is_the_shared_answer() {
    let doc = cases();
    let (at, bytes) = (&doc["versionOne"], |text: &Value| base64url_decode(text.as_str().unwrap().into()));
    let keys = |list: &Value| texts(list).into_iter().map(|key| base64url_decode(key).unwrap()).collect();
    for case in at["cases"].as_array().unwrap() {
        let statement = MetadataStatement {
            workspace_id: text(&at["statement"], "workspaceId").unwrap(),
            node_id: text(&at["statement"], "nodeId").unwrap(),
            kind: NodeKind::File,
            metadata_version: at["statement"]["metadataVersion"].as_u64().unwrap(),
        };
        let trusted = TrustedKeys {
            current: bytes(&case["current"]).unwrap(),
            retired: keys(&case["retired"]),
            seen: false,
            only_version2: only_version2_noted(vec![texts(&case["onlyVersion2"])]),
        };
        let (envelope, signature) = (bytes(&at["envelope"]).unwrap(), bytes(&at["signature"]).unwrap());
        let said = match metadata_integrity(Some(trusted), statement, envelope, Some(signature)) {
            Integrity::Verified => "verified",
            Integrity::RetiredKey => "retired-key",
            Integrity::BadSignature => "bad-signature",
            other => panic!("{other:?}"),
        };
        assert_eq!(said, case["expected"].as_str().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn whose_keys_a_version_was_is_the_shared_answer() {
    for case in cases()["versions"].as_array().unwrap() {
        let replaced = case["pin"]["replacedKeys"].as_array().unwrap().iter().map(|one| ReplacedKeys {
            key_version: one["keyVersion"].as_u64().unwrap(),
            signing_public_key: text(one, "signingPublicKey").unwrap(),
            ml_dsa_public_key_hash: text(one, "mlDsaPublicKeyHash").unwrap(),
        });
        let found =
            contact_keys_at(pin_keys(&case["pin"]), replaced.collect(), case["keyVersion"].as_u64().unwrap());
        let expected = (!case["expected"].is_null()).then(|| KeysAt {
            signing_public_key: text(&case["expected"], "signingPublicKey").unwrap(),
            ml_dsa_public_key_digest: text(&case["expected"], "mlDsaPublicKeyDigest").unwrap(),
        });
        assert_eq!(found, expected, "{}", case["name"]);
    }
}

#[test]
fn kept_admissions_are_sent_as_the_shared_cases_say() {
    let doc = cases();
    let group_id = doc["groupId"].as_str().unwrap();
    for case in doc["admissions"].as_array().unwrap() {
        let pin = (!case["pin"].is_null())
            .then(|| (text(&case["pin"], "userId").unwrap(), text(&case["pin"], "keys").unwrap()));
        let read = outbox_entry_read(
            &case["entry"],
            group_id,
            None,
            pin.as_ref().map(|(user, keys)| (user.as_str(), keys.as_str())),
            None,
        );
        let outcome = match read {
            Some(OutboxCall::Send { .. }) => "send",
            Some(OutboxCall::Hold { reason: OutboxHold::OtherKeys, .. }) => "hold",
            other => panic!("{}: {other:?}", case["name"]),
        };
        assert_eq!(outcome, case["expected"].as_str().unwrap(), "{}", case["name"]);
    }
}

/* Whether a value has the type a 0.10.0 reader decodes it as. */
fn type_holds(kind: &str, value: &Value) -> bool {
    match kind {
        "string" => value.is_string(),
        "bool" => value.is_boolean(),
        "u64" => value.as_u64().is_some(),
        "string[]" => value.as_array().is_some_and(|all| all.iter().all(Value::is_string)),
        "present" => true,
        other => panic!("{other}"),
    }
}

fn decodes(shape: &Value, pin: &Value) -> bool {
    let fields = |key: &str| shape[key].as_object().unwrap().clone();
    fields("required").iter().all(|(key, kind)| {
        let kind = kind.as_str().unwrap();
        pin.get(key).is_some_and(|value| (kind == "present" || !value.is_null()) && type_holds(kind, value))
    }) && fields("optional").iter().all(|(key, kind)| match pin.get(key) {
        None | Some(Value::Null) => true,
        Some(value) => type_holds(kind.as_str().unwrap(), value),
    })
}

#[test]
fn the_0_10_0_apps_decode_a_first_seen_pin_and_read_it_unverified() {
    let doc = cases();
    let readers = &doc["readers"];
    let optional = |pin: &Value, key: &str| text(pin, key).filter(|value| !value.is_empty());
    for case in readers["cases"].as_array().unwrap() {
        let pin = &case["pin"];
        let ios = decodes(&readers["shapes"]["ios-0.10.0"], pin);
        assert_eq!(ios, case["ios"]["decodes"].as_bool().unwrap(), "{}", case["name"]);
        if ios {
            let verified = pin_verified(
                text(pin, "encryptionPublicKey").unwrap(),
                text(pin, "signingPublicKey").unwrap(),
                text(pin, "mlDsaPublicKeyHash"),
                text(pin, "kemPublicKeyHash"),
                text(pin, "fingerprint").unwrap(),
            );
            assert_eq!(verified, case["ios"]["verified"].as_bool().unwrap(), "{}", case["name"]);
        }
        let android = decodes(&readers["shapes"]["android-0.10.0"], pin);
        assert_eq!(android, case["android"]["decodes"].as_bool().unwrap(), "{}", case["name"]);
        let verified = pin_verified(
            text(pin, "encryptionPublicKey").unwrap(),
            text(pin, "signingPublicKey").unwrap_or_default(),
            optional(pin, "mlDsaPublicKeyHash"),
            optional(pin, "kemPublicKeyHash"),
            text(pin, "fingerprint").unwrap_or_default(),
        );
        assert_eq!(verified, case["android"]["verified"].as_bool().unwrap(), "{}", case["name"]);
    }
}

/* One of the identities of web-identity-v3.json. */
fn person(people: &Value, name: &str) -> PublicIdentity {
    let one = &people["identities"][name];
    PublicIdentity {
        key_version: one["keyVersion"].as_u64().unwrap(),
        encryption_public_key: text(one, "encryptionPublicKey").unwrap(),
        signing_public_key: text(one, "signingPublicKey").unwrap(),
        ml_dsa_public_key: text(one, "mlDsaPublicKey").unwrap(),
        kem_public_key: text(one, "kemPublicKey").unwrap(),
        keys_signature: text(one, "keysSignature").unwrap(),
    }
}

#[test]
fn one_link_that_cant_be_read_refuses_them_all() {
    let people = fixture("web-identity-v3.json");
    let third = person(&people, "third");
    let served = ServedKeys {
        key_version: third.key_version,
        encryption_public_key: third.encryption_public_key,
        signing_public_key: third.signing_public_key,
        ml_dsa_public_key: third.ml_dsa_public_key,
        kem_public_key: third.kem_public_key,
    };
    for case in cases()["links"].as_array().unwrap() {
        let held = person(&people, case["pinned"].as_str().unwrap_or("second"));
        let pinned = PinnedKeys {
            key_version: Some(held.key_version),
            encryption_public_key: held.encryption_public_key,
            signing_public_key: held.signing_public_key,
            ml_dsa_public_key_hash: key_digest(base64url_decode(held.ml_dsa_public_key).unwrap()),
        };
        let mut first = people["links"]["succession"].as_object().unwrap().clone();
        first.extend(case["set"].as_object().cloned().unwrap_or_default());
        for field in case["drop"].as_array().into_iter().flatten() {
            first.remove(field.as_str().unwrap());
        }
        let reply = Value::from(vec![Value::from(first), people["links"]["upgrade"].clone()]);
        let followed = identity_links_read(reply.to_string()).ok().and_then(|links| {
            follow_identity_links(text(&people, "userId").unwrap(), pinned, served.clone(), links)
        });
        let replaced = followed.map(|chain| chain.replaced);
        assert_eq!(replaced, case["followed"]["replaced"].as_bool(), "{}", case["name"]);
    }
}

#[test]
fn served_identities_hold_as_the_server_says_they_are() {
    let people = fixture("web-identity-v3.json");
    for case in cases()["servedIdentities"].as_array().unwrap() {
        let mut identity = person(&people, case["identity"].as_str().unwrap());
        if let Some(other) = case["keysSignatureOf"].as_str() {
            identity.keys_signature = person(&people, other).keys_signature;
        }
        let user = text(&people, "userId").unwrap();
        let holds = served_identity_verify(user, identity, case["identityVersion"].as_i64());
        assert_eq!(holds, case["holds"].as_bool().unwrap(), "{}", case["name"]);
    }
}
