//! The device ledger's shared cases (`fixtures/device-ledger-cases.json`,
//! written by `packages/crypto/scripts/device-ledger-cases.ts`).
#![allow(dead_code)]

use super::common::groups::*;
use hushos_core::*;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

pub fn cases() -> Value {
    serde_json::from_str(include_str!("../../fixtures/device-ledger-cases.json")).unwrap()
}

/// The account's ledger as an unlock leaves it: nothing of any family is open.
pub fn launched(cases: &Value) -> Arc<AreaLedger> {
    let (account, ledger) = (&cases["account"], AreaLedger::new());
    ledger.open_account(s(account, "userId"), b(account, "signingPublicKey"), b(account, "root")).unwrap();
    ledger
}

pub fn guard_of(value: &Value) -> GroupPin {
    GroupPin {
        first_ed25519_public_key: s(value, "firstEd25519PublicKey"),
        first_ml_dsa_public_key_digest: s(value, "firstMlDsaPublicKeyDigest"),
        checked_at: s(value, "checkedAt"),
        key_version: n(value, "keyVersion"),
        group_key_digest: s(value, "groupKeyDigest"),
        roster_version: n(value, "rosterVersion"),
        roster_digest: s(value, "rosterDigest"),
        areas: value["areas"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(id, version)| (id.clone(), version.as_u64().unwrap()))
            .collect(),
    }
}

pub fn kept_of(value: &Value) -> KeptArea {
    KeptArea {
        workspace_id: s(value, "workspaceId"),
        key_version: n(value, "keyVersion"),
        envelope: s(value, "envelope"),
    }
}

/// An item's name read from the device, or why it didn't open.
pub fn read(ledger: &AreaLedger, cases: &Value, row: &str) -> CoreResult<String> {
    let row = &cases["rows"][row];
    let node = ServedNodeKey {
        node_id: s(row, "id"),
        parent_id: s(row, "parentId"),
        parent_key_epoch: n(row, "parentKeyEpoch"),
        key_epoch: n(row, "keyEpoch"),
        key_envelope: b(row, "keyEnvelope"),
        prev_key_envelope: None,
        prev_key_epoch: None,
        prev_parent_key_epoch: None,
    };
    let (group, folder) = (s(cases, "groupId"), s(row, "workspaceId"));
    ledger
        .read_device_node(group, folder, node, n(row, "metadataVersion"), b(row, "metadataEnvelope"))
        .map(|metadata| metadata.name)
}

/// The same rows read in one call, those of one folder: each one's name, or none.
pub fn read_batch(ledger: &AreaLedger, cases: &Value, folder: &str, rows: &[&str]) -> Vec<Option<String>> {
    let listed = rows
        .iter()
        .map(|row| {
            let row = &cases["rows"][row];
            AreaRow {
                node_id: s(row, "id"),
                parent_id: Some(s(row, "parentId")).filter(|parent| parent != folder),
                key_epoch: n(row, "keyEpoch"),
                parent_key_epoch: n(row, "parentKeyEpoch"),
                key_envelope: s(row, "keyEnvelope"),
                metadata_version: n(row, "metadataVersion"),
                metadata_envelope: s(row, "metadataEnvelope"),
                version: None,
                previous: None,
            }
        })
        .collect();
    let Ok(read) = ledger.read_device_batch(s(cases, "groupId"), folder.into(), listed, 0) else {
        return vec![None; rows.len()];
    };
    read.into_iter()
        .map(|row| match row {
            DeviceRowRead::Read { metadata, .. } => Some(metadata.name),
            DeviceRowRead::Failed { .. } => None,
        })
        .collect()
}

/// The family's first `list` lists as the server serves them, held to `guard`: the record it keeps.
pub fn serve(ledger: &AreaLedger, cases: &Value, list: usize, guard: &GroupPin) -> CoreResult<String> {
    let (served, group) = (&cases["served"], s(cases, "groupId"));
    let user = s(&cases["account"], "userId");
    ledger.use_settings_envelope(user.clone(), None, None).unwrap();
    let identities = served["me"]
        .as_array()
        .unwrap()
        .iter()
        .map(|keys| ServedKeys {
            key_version: n(keys, "keyVersion"),
            encryption_public_key: s(keys, "encryptionPublicKey"),
            signing_public_key: s(keys, "signingPublicKey"),
            ml_dsa_public_key: s(keys, "mlDsaPublicKey"),
            kem_public_key: s(keys, "kemPublicKey"),
        })
        .collect();
    let signed = |name: &str| -> Vec<_> { served[name].as_array().unwrap().iter().map(signed_of).collect() };
    let chain = ServedChain {
        after: 0,
        first_keys: GroupPublicKey {
            ed25519_public_key: s(&served["firstKeys"], "ed25519PublicKey"),
            ml_dsa_public_key: s(&served["firstKeys"], "mlDsaPublicKey"),
        },
        rosters: signed("rosters")[..list].to_vec(),
        successions: if list > 3 { signed("successions") } else { vec![] },
        signer_keys: serde_json::from_value::<HashMap<String, String>>(served["mlDsaKeys"].clone()).unwrap(),
    };
    let guard = FamilyGuard::Held { pin: guard.clone() };
    let me = OwnIdentities { user_id: user, identities };
    match ledger.accept_served(me, group, None, chain, guard, CHECKED.into())? {
        ServedAcceptance::Accepted { record, .. } => Ok(record),
        ServedAcceptance::Fork { .. } => Err(CoreError::Input("two histories".into())),
        other => panic!("accepted or refused: {other:?}"),
    }
}

/// The same accepted in a session of the account's that opened its folders from the server: the
/// session, and the record it keeps.
pub fn accepted(cases: &Value, list: usize) -> (Arc<AreaLedger>, String) {
    let (served, group) = (&cases["served"], s(cases, "groupId"));
    let ledger = launched(cases);
    let record = serve(&ledger, cases, list, &guard_of(&cases["guards"]["list 1"])).unwrap();
    for area in served["areas"].as_array().unwrap() {
        let keys = area["keys"].as_array().unwrap();
        let version = keys.len() as u64;
        let key = base64url_decode(keys.last().unwrap().as_str().unwrap().into()).unwrap();
        ledger
            .open_area(group.clone(), s(area, "workspaceId"), s(area, "idSeed"), version, key, version)
            .unwrap();
    }
    (ledger, record)
}

/// Every folder of the family as `ledger` keeps it beside `guard`.
pub fn keep_all(ledger: &AreaLedger, cases: &Value, guard: &GroupPin) -> CoreResult<Vec<KeptArea>> {
    let areas = cases["served"]["areas"].as_array().unwrap();
    areas
        .iter()
        .map(|area| {
            let guard = FamilyGuard::Held { pin: guard.clone() };
            ledger.keep_area(s(cases, "groupId"), s(area, "workspaceId"), s(cases, "family"), guard)
        })
        .collect()
}
