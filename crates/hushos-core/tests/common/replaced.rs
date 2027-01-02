//! The shared cases of what a manager's device makes of what a key change's batch
//! replaced (`fixtures/replaced-cases.md`), as the core takes them, judged and
//! written down. The fuzz crate reads its inputs the same way.

#![allow(dead_code)]

use hushos_core::{
    base64url_decode, base64url_encode, judge_replaced_in, CoreResult, JudgedReplaced, KeptFamily,
    KeptWorkspaceKey, ListSigner, PastTrust, ReplacedAnswer, ReplacedAsk, ReplacedPartAsk, ReplacedVerdict,
    ReplacedWait,
};
use serde_json::{json, Value};

pub fn cases() -> Vec<Value> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/replaced-cases.json");
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("JSON");
    fixture["cases"].as_array().expect("cases").clone()
}

fn waits_for(reason: ReplacedWait) -> &'static str {
    match reason {
        ReplacedWait::Folder => "folder",
        ReplacedWait::Key => "key",
        ReplacedWait::Trash => "trash",
        ReplacedWait::Format => "format",
        ReplacedWait::Alone => "alone",
        ReplacedWait::Name => "name",
        ReplacedWait::Signature => "signature",
        ReplacedWait::Unchecked => "unchecked",
        ReplacedWait::File => "file",
        ReplacedWait::Fetch => "fetch",
        ReplacedWait::List => "list",
        ReplacedWait::Unnamed => "unnamed",
    }
}

pub fn verdict_written(verdict: &ReplacedVerdict) -> Value {
    let mut out = match &verdict.answer {
        ReplacedAnswer::Confirm => json!({ "do": "confirm" }),
        ReplacedAnswer::PutBack { key, name, versions, within, by } => json!({
            "do": "put-back", "key": key, "name": name, "versions": versions, "within": within, "by": by,
        }),
        ReplacedAnswer::Wait { reason } => json!({ "do": "wait", "for": waits_for(*reason) }),
    };
    if verdict.past {
        out["past"] = json!(true);
    }
    out["id"] = json!(verdict.id);
    out["changeSeq"] = json!(verdict.change_seq);
    out
}

pub fn ask_written(ask: &ReplacedAsk) -> Value {
    let part = |part: &ReplacedPartAsk| json!({ "opens": part.opens, "shut": part.shut, "by": part.by });
    let name = ask.name.as_ref().map(|name| {
        let mut out = part(&name.part);
        out["version"] = json!(name.version);
        out["current"] = json!(name.current);
        out
    });
    let versions: Vec<Value> = ask
        .versions
        .iter()
        .map(|version| {
            let mut out = part(&version.part);
            out["id"] = json!(version.id);
            out
        })
        .collect();
    let mut out = json!({
        "id": ask.id, "changeSeq": ask.change_seq, "key": ask.key, "name": name, "versions": versions,
        "unsettled": ask.unsettled.map(waits_for), "within": ask.within,
    });
    if let Some(by) = &ask.past {
        out["past"] = json!({ "by": by });
    }
    out
}

/* Who may close a key, as a case with past keys says it (`signers` in past-cases.md). */
fn signers(case: &Value) -> Option<Vec<(String, ListSigner)>> {
    if case["signers"].is_null() {
        return Some(vec![]);
    }
    let signer = |each: &Value| {
        let keys = || -> Option<Vec<Vec<u8>>> {
            let keys = each["keys"].as_array()?.iter();
            keys.map(|key| base64url_decode(key.as_str()?.to_owned()).ok().filter(|key| key.len() == 32))
                .collect()
        };
        let signer = if each["unchecked"] == true {
            ListSigner::Unchecked
        } else {
            ListSigner::Known { keys: keys()?, links_loaded: each["linksLoaded"].as_bool()? }
        };
        Some((each["userId"].as_str()?.to_owned(), signer))
    };
    case["signers"].as_array()?.iter().map(signer).collect()
}

fn whole(value: &Value) -> Option<u64> {
    value.as_u64().filter(|number| *number < 1 << 53)
}

/// A case's input judged, its page this one, or none when it isn't in the cases' shape at all.
pub fn judged(case: &Value, page: &str) -> Option<CoreResult<JudgedReplaced>> {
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
    let changing = match &case["changing"] {
        Value::Null => false,
        changing => changing.as_bool()?,
    };
    let workspace_id = case["workspaceId"].as_str()?;
    let signers = signers(case)?;
    let trust = PastTrust {
        signer: &|user_id| {
            let found = signers.iter().find(|(id, _)| id == user_id);
            found.map_or(ListSigner::Nobody, |(_, signer)| signer.clone())
        },
        here: &|user_id| {
            case["here"].as_array().is_some_and(|here| here.iter().any(|id| id.as_str() == Some(user_id)))
        },
    };
    Some(judge_replaced_in(
        workspace_id,
        &workspace_keys,
        family.as_ref(),
        page,
        changing,
        tries,
        Some(&trust),
    ))
}

/// The keys an asked item's kept records opened with, as `expected` has them.
pub fn keys_written(judged: &JudgedReplaced, id: &str) -> Value {
    let (key, name, versions) = judged.held[id].opened();
    let text = |key: Option<Vec<u8>>| key.map_or(Value::Null, |key| json!(base64url_encode(key)));
    let versions: serde_json::Map<String, Value> =
        versions.into_iter().map(|(id, key)| (id, text(Some(key)))).collect();
    json!({ "key": text(key), "name": text(name), "versions": versions })
}
