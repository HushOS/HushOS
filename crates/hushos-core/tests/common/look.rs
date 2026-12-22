//! The shared cases of a key change's look (`fixtures/look-cases.md`), as the
//! core takes them, judged and written down. The fuzz crate reads its inputs the same way.

#![allow(dead_code)]

use hushos_core::{
    base64url_decode, judge_look_known, CoreResult, KeptFamily, KeptLook, KeptWorkspaceKey, KnownFolder,
    LookAnswer, LookName, LookWait,
};
use serde_json::{json, Value};

pub fn cases() -> Vec<Value> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/look-cases.json");
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("JSON");
    fixture["cases"].as_array().expect("cases").clone()
}

pub fn key(value: &Value) -> Vec<u8> {
    hushos_core::base64url_decode(value.as_str().expect("a key").to_owned()).expect("base64url")
}

pub fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

/* The page as the server sends it, which has a node's origin in its re-keyed record. */
pub fn page(case: &Value) -> String {
    let mut page = case["page"].clone();
    // Anything else in their place goes to the judge as it is, which refuses it.
    for item in page.get_mut("items").and_then(Value::as_array_mut).into_iter().flatten() {
        let Some(node) = item.get_mut("node").and_then(Value::as_object_mut) else { continue };
        node.remove("metadataRekey");
        if let Some(origin) = node.remove("origin").filter(|origin| !origin.is_null()) {
            node.insert("metadataRekey".into(), json!({ "origin": { "envelope": origin } }));
        }
    }
    page.to_string()
}

pub fn workspace_keys(case: &Value) -> Vec<KeptWorkspaceKey> {
    list(&case["workspaceKeys"])
        .map(|held| KeptWorkspaceKey {
            version: held["version"].as_u64().expect("a version"),
            key: key(&held["key"]).into(),
        })
        .collect()
}

pub fn family(case: &Value) -> Option<KeptFamily> {
    (!case["family"].is_null()).then(|| KeptFamily {
        version: case["family"]["version"].as_u64().expect("a version"),
        top_key: key(&case["family"]["topKey"]).into(),
    })
}

fn whole(value: &Value) -> Option<u64> {
    value.as_u64().filter(|number| *number < 1 << 53)
}

/// The look, and each folder it leads to: at which epoch, whole or not, and how many keys.
pub type Judged = CoreResult<(KeptLook, Vec<(String, u64, bool, usize)>)>;

/// A case's input judged, or none when it isn't in the cases' shape at all.
pub fn judged(case: &Value) -> Option<Judged> {
    let key = |value: &Value| {
        base64url_decode(value.as_str()?.to_owned()).ok().filter(|key: &Vec<u8>| key.len() == 32)
    };
    let workspace_keys = case["workspaceKeys"]
        .as_array()?
        .iter()
        .map(|held| {
            Some(KeptWorkspaceKey { version: whole(&held["version"])?, key: key(&held["key"])?.into() })
        })
        .collect::<Option<Vec<_>>>()?;
    let family = match &case["family"] {
        Value::Null => None,
        family => {
            Some(KeptFamily { version: whole(&family["version"])?, top_key: key(&family["topKey"])?.into() })
        }
    };
    let tries = match &case["tries"] {
        Value::Null => None,
        tries => Some(u32::try_from(tries.as_u64()?).ok()?),
    };
    let known = match &case["known"] {
        Value::Null => vec![],
        known => known
            .as_array()?
            .iter()
            .map(|folder| {
                Some(KnownFolder {
                    node_id: folder["nodeId"].as_str()?.to_owned(),
                    key_epoch: whole(&folder["keyEpoch"])?,
                    keys: folder["keys"].as_array()?.iter().map(key).collect::<Option<Vec<_>>>()?,
                    whole: folder["whole"].as_bool()?,
                })
            })
            .collect::<Option<Vec<_>>>()?,
    };
    let workspace_id = case["workspaceId"].as_str()?.to_owned();
    Some(judge_look_known(workspace_id, workspace_keys, family.as_ref(), known, &page(case), tries))
}

/// The verdicts as `expected` has them.
pub fn written(look: &KeptLook) -> Value {
    let looks = look.looks().into_iter().map(|verdict| {
        let mut out = match verdict.answer {
            LookAnswer::Rekey { again, name, carried, partial } => json!({
                "do": "rekey",
                "again": again,
                "name": match name {
                    LookName::Own => json!("own"),
                    LookName::Carried => json!("carried"),
                    LookName::Kept { version } => json!(version),
                },
                "carried": carried,
                "partial": partial,
            }),
            LookAnswer::Freeze { sure } => json!({ "do": "freeze", "sure": sure }),
            LookAnswer::Wait { reason } => json!({ "do": "wait", "for": match reason {
                LookWait::Format => "format",
                LookWait::Key => "key",
                LookWait::Folder => "folder",
            } }),
        };
        out["id"] = json!(verdict.id);
        out["changeSeq"] = json!(verdict.change_seq);
        out
    });
    Value::Array(looks.collect())
}
