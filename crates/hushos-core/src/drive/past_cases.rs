//! The shared cases of a file's past keys (`fixtures/past-cases.md`) as `ring.rs` and `past.rs` take them, and
//! their answers as the cases have them. For `tests/past_cases.rs` and the fuzz targets alone: what they reach is
//! no part of what an app calls.
//!
//! None for a value that isn't in the cases' shape at all.

use crate::drive::history::{history_entry_open, HistoryEntry, ListSigner, KEY_ID_BYTES};
use crate::drive::past::{
    judge_past, open_past, under_past_key, EarlierRow, PastKey, PastLook, PastPage, PastTrust,
};
use crate::drive::replaced::ReplacedWait;
use crate::drive::ring::{
    rekey_ring, ById, EndingKey, FileAt, HeldKey, NamedKey, PastKeyClosed, PastKeyEntry, PastRepair,
    RingChange, RingSigner, Secret,
};
use crate::groups::rotation_records::RotatingVersion;
use crate::primitives::bytes::{base64url_decode, base64url_encode, SecretBytes};
use crate::primitives::error::CoreResult;
use crate::primitives::signatures::NodeKind;
use serde_json::{json, Value};
use zeroize::Zeroizing;

fn bytes(value: &Value) -> Option<Vec<u8>> {
    match value.as_str()? {
        "" => Some(vec![]),
        text => base64url_decode(text.to_owned()).ok(),
    }
}

/* None and null, or what `read` makes of it. */
fn maybe<T>(value: &Value, read: impl FnOnce(&Value) -> Option<T>) -> Option<Option<T>> {
    if value.is_null() {
        Some(None)
    } else {
        read(value).map(Some)
    }
}

fn whole(value: &Value) -> Option<u64> {
    value.as_u64().filter(|number| *number < 1 << 53)
}

fn all<T>(value: &Value, read: impl Fn(&Value) -> Option<T>) -> Option<Vec<T>> {
    value.as_array()?.iter().map(read).collect()
}

fn by_name<T>(value: &Value, read: impl Fn(&Value) -> Option<T>) -> Option<ById<T>> {
    let mut out = ById::default();
    for (id, each) in value.as_object()? {
        let id = base64url_decode(id.clone()).ok().filter(|id| id.len() == KEY_ID_BYTES)?;
        out.set(id, read(each)?);
    }
    Some(out)
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn key(value: &Value) -> Option<Secret> {
    bytes(value).filter(|key| key.len() == 32).map(Zeroizing::new)
}

fn kind(value: &Value) -> Option<NodeKind> {
    match value.as_str()? {
        "file" => Some(NodeKind::File),
        "folder" => Some(NodeKind::Folder),
        _ => None,
    }
}

fn held(value: &Value) -> Option<HeldKey> {
    Some(HeldKey { key: key(&value["key"])?, epoch: whole(&value["epoch"])? })
}

fn named(value: &Value) -> Option<NamedKey> {
    Some(NamedKey { id: bytes(&value["id"])?, epoch: whole(&value["epoch"])? })
}

fn version(value: &Value) -> Option<RotatingVersion> {
    let row: EarlierRow = serde_json::from_value(value.clone()).ok()?;
    row.version(value["id"].as_str()?).ok()
}

fn at(case: &Value) -> Option<FileAt<'_>> {
    Some(FileAt { workspace_id: case["workspaceId"].as_str()?, node_id: case["nodeId"].as_str()? })
}

struct Signers(Vec<(String, ListSigner)>);

impl Signers {
    fn read(value: &Value) -> Option<Signers> {
        all(value, |each| {
            let signer = if each["unchecked"] == true {
                ListSigner::Unchecked
            } else {
                let keys = all(&each["keys"], |each| Some(key(each)?.to_vec()))?;
                ListSigner::Known { keys, links_loaded: each["linksLoaded"].as_bool()? }
            };
            Some((text(&each["userId"])?, signer))
        })
        .map(Signers)
    }

    fn of(&self, user_id: &str) -> ListSigner {
        let found = self.0.iter().find(|(id, _)| id == user_id);
        found.map_or(ListSigner::Nobody, |(_, signer)| signer.clone())
    }
}

fn entry(value: &Value) -> Option<PastKeyEntry> {
    Some(PastKeyEntry {
        key_id: bytes(&value["keyId"])?,
        key_envelope: maybe(&value["keyEnvelope"], bytes)?.filter(|envelope| !envelope.is_empty()),
        key_epoch: whole(&value["keyEpoch"])?,
        of_epoch: maybe(&value["ofEpoch"], whole)?,
        closed: maybe(&value["closed"], |closed| {
            Some(PastKeyClosed {
                listed: bytes(&closed["listed"])?,
                signer_id: text(&closed["signerId"])?,
                signer_key_version: whole(&closed["signerKeyVersion"])?,
                signature: bytes(&closed["signature"]).filter(|signature| !signature.is_empty())?,
            })
        })?,
    })
}

fn ending(value: &Value) -> Option<EndingKey> {
    Some(EndingKey {
        key_id: bytes(&value["keyId"])?,
        count: whole(&value["count"])?,
        digest: bytes(&value["digest"])?,
        listed: maybe(&value["listed"], bytes)?,
    })
}

fn holding(value: &Value) -> Option<HistoryEntry> {
    let part = |of: &Value| maybe(of, bytes).map(|part| part.filter(|part| !part.is_empty()));
    Some(HistoryEntry {
        key: SecretBytes::new(key(&value["key"])?.to_vec()),
        list: part(&value["list"])?,
        upgrade: part(&value["upgrade"])?,
        reserved: part(&value["reserved"])?,
    })
}

fn repair(value: &Value) -> Option<PastRepair> {
    let versions = all(&value["versions"], version)?;
    let names = value["names"].as_object()?.iter().map(|(id, key)| {
        let version = versions.iter().find(|version| version.version_id == *id)?;
        Some((version.clone(), maybe(key, named)?))
    });
    Some(PastRepair {
        keys: by_name(&value["keys"], held)?,
        entries: by_name(&value["entries"], holding)?,
        sign: by_name(&value["sign"], |sign| Some((whole(&sign["count"])?, bytes(&sign["digest"])?)))?,
        names: names.collect::<Option<_>>()?,
    })
}

fn holds(entry: &HistoryEntry) -> Value {
    let part = |part: &Option<Vec<u8>>| part.clone().map(base64url_encode);
    json!({
        "key": base64url_encode(entry.key.to_vec()), "list": part(&entry.list),
        "upgrade": part(&entry.upgrade), "reserved": part(&entry.reserved),
    })
}

fn key_named(key: &Option<NamedKey>) -> Value {
    key.as_ref()
        .map_or(Value::Null, |key| json!({ "id": base64url_encode(key.id.clone()), "epoch": key.epoch }))
}

/// One of `rings`: the past keys of a file in its key change.
pub fn ring_case(case: &Value) -> Option<CoreResult<Value>> {
    let at = at(case)?;
    let history = &case["history"];
    let none = json!([]);
    let of = |field: &str| if history.is_null() { &none } else { &history[field] };
    let (entries, open) = (all(of("entries"), entry)?, all(of("open"), ending)?);
    let (unnamed, leave) = (all(of("unnamed"), version)?, all(&case["leave"], version)?);
    let (back, signers) = (maybe(&case["back"], repair)?, Signers::read(&case["signers"])?);
    let (fresh, target_epoch) = (key(&case["fresh"])?, whole(&case["targetEpoch"])?);
    let (signer, seed) = (&case["signer"], key(&case["signer"]["signingSeed"])?);
    let made = rekey_ring(RingChange {
        at,
        kind: kind(&case["kind"])?,
        entries: &entries,
        open: &open,
        unnamed: &unnamed,
        keys: all(&case["keys"], held)?,
        key_epoch: whole(&case["keyEpoch"])?,
        fresh: &fresh,
        target_epoch,
        back: back.as_ref(),
        leave: &leave,
        signer: RingSigner {
            user_id: signer["userId"].as_str()?,
            key_version: whole(&signer["keyVersion"])?,
            signing_seed: &seed,
        },
        closer: &|user_id| signers.of(user_id),
        goes_back: case["goesBack"].as_bool()?,
    });
    Some(made.map(|ring| {
        let id = |id: &Vec<u8>| base64url_encode(id.clone());
        let opened = |entry: &crate::drive::ring::RingEntry| {
            let fresh = SecretBytes::new(fresh.to_vec());
            let sealed = entry.key_envelope.clone();
            let context = at.entry(&entry.key_id, target_epoch);
            sealed.map(|sealed| {
                holds(&history_entry_open(context, fresh, sealed).expect("what was just sealed opens"))
            })
        };
        json!({
            "keyId": id(&ring.key_id),
            "entries": ring.entries.iter()
                .map(|entry| json!({ "keyId": id(&entry.key_id), "holds": opened(entry) })).collect::<Vec<_>>(),
            "closes": ring.closes.iter()
                .map(|close| json!({ "keyId": id(&close.key_id), "signature": id(&close.signature) }))
                .collect::<Vec<_>>(),
            "named": ring.named.iter()
                .map(|named| json!({ "versionId": named.version_id, "key": key_named(&named.key) }))
                .collect::<Vec<_>>(),
        })
    }))
}

/// One of `judged`: a manager's device, after somebody else's key change.
pub fn judged_case(case: &Value) -> Option<CoreResult<Value>> {
    let page: PastPage = serde_json::from_value(case["past"].clone()).ok()?;
    // As the cases have them: with their rows, which the server has beside the page.
    let row = |version: &Value| serde_json::from_value::<EarlierRow>(version.clone()).ok();
    let rows = all(&case["past"]["versions"], row)?;
    let signers = Signers::read(&case["signers"])?;
    let here = all(&case["here"], text)?;
    let (present, had) = (all(&case["present"], key)?, all(&case["had"], held)?);
    let (at, missing) = (at(case)?, case["missing"].as_bool()?);
    let judge = || {
        let past = page.read(|at, _| rows.get(at))?;
        let look = PastLook { at, past: &past, present: &present, had: &had, missing };
        let trust = PastTrust {
            signer: &|user_id| signers.of(user_id),
            here: &|user_id| here.iter().any(|id| id == user_id),
        };
        judge_past(&look, &open_past(&look)?, Some(&trust))
    };
    Some(judge().map(|verdict| {
        let repair = verdict.repair.map(|repair| {
            json!({
                "keys": repair.keys.iter().map(|(id, own)| {
                    let key = base64url_encode(own.key.to_vec());
                    (base64url_encode(id.clone()), json!({ "key": key, "epoch": own.epoch }))
                }).collect::<serde_json::Map<_, _>>(),
                "entries": repair.entries.iter()
                    .map(|(id, entry)| (base64url_encode(id.clone()), holds(entry)))
                    .collect::<serde_json::Map<_, _>>(),
                "sign": repair.sign.iter().map(|(id, (count, digest))| {
                    let digest = base64url_encode(digest.clone());
                    (base64url_encode(id.clone()), json!({ "count": count, "digest": digest }))
                }).collect::<serde_json::Map<_, _>>(),
                "names": repair.names.iter()
                    .map(|(version, key)| (version.version_id.clone(), key_named(key)))
                    .collect::<serde_json::Map<_, _>>(),
            })
        });
        let wait = verdict.wait.map(|wait| match wait {
            ReplacedWait::Key => "key",
            ReplacedWait::List => "list",
            ReplacedWait::Unnamed => "unnamed",
            other => unreachable!("a file's past never waits for {other:?}"),
        });
        json!({ "repair": repair, "wait": wait })
    }))
}

/// One of `versions`: a reader of an earlier version.
pub fn version_case(case: &Value) -> Option<CoreResult<Value>> {
    let signers = Signers::read(&case["signers"])?;
    let served = &case["version"]["pastKey"];
    let past = PastKey {
        key_id: bytes(&served["keyId"])?,
        key_envelope: maybe(&served["keyEnvelope"], bytes)?.filter(|envelope| !envelope.is_empty()),
        key_epoch: whole(&served["keyEpoch"])?,
        of_epoch: maybe(&served["ofEpoch"], whole)?,
        listed: bytes(&served["listed"])?,
        signer_id: text(&served["signerId"])?,
        signer_key_version: whole(&served["signerKeyVersion"])?,
        signature: bytes(&served["signature"])?,
    };
    let present = maybe(&case["presentKey"], key)?;
    let version = version(&case["version"])?;
    let found = under_past_key(at(case)?, present.as_ref(), &version, &past, &|user_id| signers.of(user_id));
    Some(found.map(|found| {
        found.map_or(Value::Null, |found| {
            let listed = match found.listed {
                crate::drive::past::Listed::Listed => "listed",
                crate::drive::past::Listed::Unlisted => "unlisted",
                crate::drive::past::Listed::Unchecked => "unchecked",
            };
            let key = found.key.map(|key| base64url_encode(key.to_vec()));
            json!({ "key": key, "epoch": found.epoch, "listed": listed })
        })
    }))
}
