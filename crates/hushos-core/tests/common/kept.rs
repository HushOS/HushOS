//! The shared kept-key cases (`fixtures/kept-cases.json`), judged and written
//! down as the cases state them. The fuzz crate reads its inputs the same way.

use hushos_core::{
    base64url_decode, base64url_encode, judge_kept_in, CoreResult, KeptAnswer, KeptFamily, KeptKeys,
    KeptLoss, KeptWait, KeptWorkspaceKey,
};
use serde_json::{json, Value};

pub fn cases() -> Vec<Value> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/kept-cases.json");
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("JSON");
    fixture["cases"].as_array().expect("cases").clone()
}

fn whole(value: &Value) -> Option<u64> {
    value.as_u64().filter(|number| *number < 1 << 53)
}

/// A case's input judged, or none when it isn't in the cases' shape at all.
pub fn judged(case: &Value) -> Option<CoreResult<KeptKeys>> {
    let key = |value: &Value| {
        let key = base64url_decode(value.as_str()?.to_owned()).ok()?;
        (key.len() == 32).then(|| key.into())
    };
    let workspace_keys = case["workspaceKeys"]
        .as_array()?
        .iter()
        .map(|held| Some(KeptWorkspaceKey { version: whole(&held["version"])?, key: key(&held["key"])? }))
        .collect::<Option<Vec<_>>>()?;
    let family = match &case["family"] {
        Value::Null => None,
        family => Some(KeptFamily { version: whole(&family["version"])?, top_key: key(&family["topKey"])? }),
    };
    let tries = match &case["tries"] {
        Value::Null => None,
        tries => Some(u32::try_from(tries.as_u64()?).ok()?),
    };
    let workspace_id = case["workspaceId"].as_str()?.to_owned();
    Some(judge_kept_in(workspace_id, workspace_keys, family.as_ref(), &case["page"].to_string(), tries))
}

/// The verdicts as `expected` has them, each with every key the item had.
pub fn written(judged: &KeptKeys) -> Value {
    let verdicts = judged.verdicts().into_iter().map(|verdict| {
        let mut keys: Vec<String> = judged.keys_had(&verdict.id).into_iter().map(base64url_encode).collect();
        keys.sort();
        let mut out = match verdict.answer {
            KeptAnswer::Confirm => json!({ "do": "confirm" }),
            KeptAnswer::Repair { key, name, new_keys, by, .. } => json!({
                "do": "repair",
                "key": key.map(|key| json!({ "back": key.back, "from": key.from, "out": key.out })),
                "name": name, "newKeys": new_keys, "by": by,
            }),
            KeptAnswer::Wait { reason } => json!({ "do": "wait", "for": match reason {
                KeptWait::Folder => "folder",
                KeptWait::KeyChange => "key-change",
                KeptWait::Trash => "trash",
                KeptWait::Format => "format",
                KeptWait::Alone => "alone",
            } }),
            KeptAnswer::Stuck { what } => json!({ "do": "stuck", "what": match what {
                KeptLoss::Key => "key",
                KeptLoss::Name => "name",
            } }),
        };
        out["id"] = json!(verdict.id);
        out["changeSeq"] = json!(verdict.change_seq);
        out["keys"] = json!(keys);
        out
    });
    Value::Array(verdicts.collect())
}

pub fn outcome(case: &Value) -> Option<Value> {
    Some(written(&judged(case)?.ok()?))
}
