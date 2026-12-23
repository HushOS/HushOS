//! The sealed `backup` record, on the cases both twins are held to
//! (`fixtures/backup-record-cases.json`);
//! `packages/crypto/src/drive/backup-record.test.ts` holds the web to the same
//! file. An answer the twins give differently would have a phone send photos
//! where the web said nobody was asked, or ask forever.

use hushos_core::*;
use serde_json::{json, Value};

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_else(|| panic!("{key} of {value}")).to_owned()
}
fn texts(value: &Value) -> Vec<String> {
    value.as_array().expect("a list").iter().map(|item| item.as_str().expect("text").to_owned()).collect()
}
fn row(value: &Value) -> BackupRow {
    match value {
        Value::Null => BackupRow::Missing,
        Value::String(_) => BackupRow::NoAnswer,
        row => BackupRow::Served {
            version: row["version"].as_u64().expect("a version"),
            document: row["document"].as_str().map(str::to_owned),
            age: row["age"].as_u64(),
        },
    }
}
fn mark(value: &Value) -> Option<BackupMark> {
    (!value.is_null()).then(|| BackupMark {
        version: value["version"].as_u64().expect("a version"),
        id: value["id"].as_str().map(str::to_owned),
        agreed: value["agreed"].as_bool().expect("agreed"),
        past: texts(&value["past"]),
        unread: value["unread"].as_u64(),
    })
}
fn mark_out(mark: Option<BackupMark>) -> Value {
    mark.map_or(
        Value::Null,
        |mark| json!({ "version": mark.version, "id": mark.id, "agreed": mark.agreed, "past": mark.past, "unread": mark.unread }),
    )
}
fn state(state: BackupState) -> &'static str {
    match state {
        BackupState::Ready => "ready",
        BackupState::New => "new",
        BackupState::NoAnswer => "no-answer",
        BackupState::Again => "again",
        BackupState::Older => "older",
        BackupState::Broken => "broken",
        BackupState::Later => "later",
    }
}
fn place(value: &Value) -> BackupPlace {
    BackupPlace { space: text(value, "space"), folder: text(value, "folder") }
}
fn places(value: &Value) -> Vec<BackupPlace> {
    value.as_array().expect("places").iter().map(place).collect()
}
fn verdict(verdict: BackupVerdict) -> Value {
    match verdict {
        BackupVerdict::Go { audience, seen } => {
            let seen: Vec<Value> = seen
                .into_iter()
                .map(|change| match change {
                    BackupChange::Seen { place, who, shares } => json!({
                        "do": "seen", "space": place.space, "folder": place.folder, "who": who, "shares": shares,
                    }),
                    other => panic!("not one a check gives: {other:?}"),
                })
                .collect();
            json!({ "do": "go", "audience": audience, "seen": seen })
        }
        BackupVerdict::Ask { who, first, asked } => {
            let who: Vec<Value> =
                who.into_iter().map(|viewer| json!({ "who": viewer.who, "shares": viewer.shares })).collect();
            json!({ "do": "ask", "who": who, "first": first, "asked": { "record": asked.record, "undone": asked.undone } })
        }
        BackupVerdict::Wait { state: why } => json!({ "do": "wait", "why": state(why) }),
        BackupVerdict::WaitUnknown => json!({ "do": "wait", "why": "unknown" }),
    }
}
fn asked(value: &Value) -> BackupAsked {
    BackupAsked {
        record: value["record"].as_str().map(str::to_owned),
        undone: value["undone"].as_u64().expect("undone"),
    }
}
fn change(value: &Value) -> BackupChange {
    let shares = || texts(&value["shares"]);
    match value["do"].as_str().expect("do") {
        "start" => BackupChange::Start { id: text(value, "id") },
        "device" => BackupChange::Device { name: text(value, "name"), to: places(&value["to"]) },
        "drop-device" => BackupChange::DropDevice { id: text(value, "id") },
        "moved" => BackupChange::Moved { from: place(&value["from"]), to: place(&value["to"]) },
        "yes" => BackupChange::Yes {
            place: place(value),
            who: text(value, "who"),
            shares: shares(),
            asked: asked(&value["asked"]),
        },
        "agree" => BackupChange::Agree { asked: asked(&value["asked"]) },
        "take-back" => BackupChange::TakeBack { place: place(value), who: text(value, "who") },
        "seen" => BackupChange::Seen { place: place(value), who: text(value, "who"), shares: shares() },
        "told" => BackupChange::Told {
            family: text(value, "family"),
            add: texts(&value["add"]),
            gone: texts(&value["gone"]),
        },
        "old-key" => {
            let key = |name| SecretBytes::new(base64url_decode(text(value, name)).expect("a key"));
            BackupChange::OldKey { key: key("key"), now: key("now") }
        }
        "tidy" => {
            BackupChange::Tidy { devices: (!value["devices"].is_null()).then(|| texts(&value["devices"])) }
        }
        other => panic!("no change is called {other}"),
    }
}
fn fixture() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/backup-record-cases.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("JSON")
}
fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

#[test]
fn every_case_has_the_answer_stated_for_it() {
    let fixture = fixture();
    assert!(list(&fixture["cases"]).count() >= 60, "the cases are the web's, all of them");
    for case in list(&fixture["cases"]) {
        let name = text(case, "name");
        let me = case["me"].as_str().unwrap_or(PHONE).to_owned();
        let reading = backup_record_read(row(&case["row"]), mark(&case["mark"]), me);
        let read = json!({
            "state": state(reading.state()), "mark": mark_out(reading.mark()),
            "restarted": reading.restarted(), "startedBy": reading.started_by(),
        });
        assert_eq!(read, case["reading"], "{name}");
        for check in list(&case["checks"]) {
            let open = list(&check["open"])
                .map(|viewer| BackupViewer { who: text(viewer, "who"), shares: texts(&viewer["shares"]) })
                .collect();
            assert_eq!(verdict(reading.check(place(&check["place"]), open)), check["verdict"], "{name}");
        }
        for news in list(&case["news"]) {
            let told = reading.family_news(text(news, "family"), texts(&news["members"]));
            assert_eq!(json!(told), news["news"], "{name}");
        }
        if !case["keys"].is_null() {
            let keys: Vec<String> =
                reading.photo_keys().iter().map(|key| base64url_encode(key.to_vec())).collect();
            assert_eq!(json!(keys), case["keys"], "{name}");
        }
        if case["change"].is_null() {
            continue;
        }
        let changes: Vec<BackupChange> = list(&case["change"]["changes"]).map(change).collect();
        let write = reading.change(changes).unwrap_or_else(|error| panic!("{name}: {error}"));
        let document = write.document.map(|text| serde_json::from_str::<Value>(&text).expect("JSON"));
        let write = json!({
            "document": document, "over": write.over, "applied": write.applied, "full": write.full,
            "mark": mark_out(write.mark),
        });
        assert_eq!(write, case["change"]["write"], "{name}");
    }
}

#[test]
fn the_audience_s_digest_is_the_server_s() {
    let fixture = fixture();
    assert!(list(&fixture["digests"]).count() >= 2);
    for case in list(&fixture["digests"]) {
        let mut audience = texts(&case["audience"]);
        assert_eq!(upload_audience_digest(audience.clone()), case["digest"]);
        audience.reverse();
        assert_eq!(upload_audience_digest(audience), case["digest"]);
    }
}

const PHONE: &str = "11111111-0000-4000-8000-000000000001";
const SPACE: &str = "77777777-0000-4000-8000-000000000001";
const FOLDER: &str = "88888888-0000-4000-8000-000000000001";

/// A device follows its entry here when another one moved the folder. One that
/// can't be gone by names nobody: a phone that took its folders from it would
/// follow a record that was replaced.
#[test]
fn the_devices_are_those_of_a_record_that_can_be_gone_by() {
    let to = vec![BackupPlace { space: SPACE.into(), folder: FOLDER.into() }];
    let start = BackupChange::Start { id: FOLDER.into() };
    let device = BackupChange::Device { name: "Maya’s phone".into(), to: to.clone() };
    let first = backup_record_read(BackupRow::Missing, None, PHONE.into());
    assert_eq!((first.devices(), first.asked().record), (vec![], None));
    let document = first.change(vec![start, device]).expect("a write").document;
    let served = BackupRow::Served { version: 1, document, age: None };
    let read = backup_record_read(served.clone(), None, SPACE.into());
    let entry = BackupDevice { id: PHONE.into(), name: "Maya’s phone".into(), to };
    assert_eq!((read.devices(), read.asked().record), (vec![entry], Some(FOLDER.into())));
    let seen = BackupMark { version: 9, id: Some(FOLDER.into()), agreed: true, past: vec![], unread: None };
    assert_eq!(backup_record_read(served, Some(seen), PHONE.into()).devices(), vec![]);
}

/// In bytes, not letters: an ä is two.
#[test]
fn a_record_of_exactly_the_document_s_limit_is_written_and_one_byte_more_is_not() {
    let named = |name: String| {
        backup_record_read(BackupRow::Missing, None, PHONE.into())
            .change(vec![BackupChange::Start { id: PHONE.into() }, BackupChange::Device { name, to: vec![] }])
            .expect("a write")
    };
    let empty = named(String::new()).document.expect("a record").len();
    let most = format!("ä{}", "a".repeat(1024 * 1024 - empty - 2));
    assert_eq!(named(most.clone()).document.expect("a record").len(), 1024 * 1024);
    let over = named(most + "a");
    assert_eq!((over.document, over.applied, over.full), (None, vec![false, false], true));
}

#[test]
fn a_change_that_names_nobody_is_a_mistake_of_the_app_s() {
    let summer = || BackupPlace { space: SPACE.into(), folder: FOLDER.into() };
    let sam = || format!("person:{PHONE}");
    let yes = |who: &str, shares: Vec<String>| BackupChange::Yes {
        place: summer(),
        who: who.into(),
        shares,
        asked: BackupAsked { record: None, undone: 0 },
    };
    for wrong in [
        yes("team:1", vec![]),
        yes("person:sam", vec![]),
        yes(&format!("link:{PHONE}"), vec![PHONE.into()]),
        yes(&sam(), vec!["share".into()]),
        BackupChange::TakeBack { place: BackupPlace { folder: "Summer".into(), ..summer() }, who: sam() },
        BackupChange::DropDevice { id: "phone".into() },
        BackupChange::OldKey { key: SecretBytes::new(vec![0; 31]), now: SecretBytes::new(vec![1; 32]) },
        BackupChange::OldKey { key: SecretBytes::new(vec![0; 32]), now: SecretBytes::new(vec![1; 31]) },
        // The one in use.
        BackupChange::OldKey { key: SecretBytes::new(vec![1; 32]), now: SecretBytes::new(vec![1; 32]) },
        BackupChange::Moved { from: summer(), to: BackupPlace { folder: "Summer".into(), ..summer() } },
        BackupChange::Moved { from: BackupPlace { space: String::new(), ..summer() }, to: summer() },
        BackupChange::Told { family: PHONE.into(), add: vec!["Nora".into()], gone: vec![] },
    ] {
        let start = BackupChange::Start { id: PHONE.into() };
        let device = BackupChange::Device { name: "a".into(), to: vec![summer()] };
        let reading = backup_record_read(BackupRow::Missing, None, PHONE.into());
        assert!(reading.change(vec![start, device, wrong.clone()]).is_err(), "{wrong:?}");
    }
}
