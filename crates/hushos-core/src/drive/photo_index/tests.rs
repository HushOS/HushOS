use super::*;
use crate::drive::photo::photo_seal;
use crate::drive::photo_timeline::{photo_timeline, PhotoMonth, PhotoSpace, PhotoZone};
use crate::primitives::bytes::{decode, encode};
use crate::tools::photo_said::photo_unread;
use serde_json::Value;
use sha2::{Digest, Sha256};

const OTHER: &str = "33333333-3333-4333-8333-333333333333";
const OBJECT: &str = "44444444-4444-4444-8444-444444444444";
const CHANGED: i64 = 1_734_000_000_000;
const KEY: [u8; 32] = [5; 32];

fn cases() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/photo-index-cases.json")).unwrap()
}
fn text(value: &Value) -> String {
    value.as_str().unwrap().to_owned()
}
fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
fn owner(cases: &Value) -> PhotoOwner {
    PhotoOwner {
        user_id: text(&cases["userId"]),
        account_key: SecretBytes::new(decode("root", cases["root"].as_str().unwrap(), None).unwrap()),
    }
}
fn space(cases: &Value) -> String {
    text(&cases["workspaceId"])
}
fn empty() -> Arc<PhotoIndex> {
    let cases = cases();
    photo_index(owner(&cases), space(&cases), None).unwrap()
}
fn photo_id(n: usize) -> String {
    format!("a0000000-0000-4000-8000-{n:012}")
}
fn number(id: &str) -> u64 {
    id[24..].parse().unwrap()
}

/* What a `photo` value says, as the cases put it. */
fn details(value: &Value) -> PhotoDetails {
    let at = || value["taken"]["at"].as_i64().unwrap();
    let small = |key: &str| value["place"][key].as_i64().unwrap() as i32;
    let id = || text(&value["pair"]["id"]);
    PhotoDetails {
        kind: PhotoKind::Unknown,
        edited: value["edited"].as_bool().unwrap_or(false),
        taken: match value["taken"]["state"].as_str().unwrap() {
            "unknown" => PhotoTaken::Unknown,
            "none" => PhotoTaken::None,
            "local" => PhotoTaken::Local {
                at: at(),
                offset_minutes: value["taken"]["offsetMinutes"].as_i64().unwrap() as i16,
            },
            "local-no-offset" => PhotoTaken::LocalNoOffset { at: at() },
            "utc" => PhotoTaken::Utc { at: at() },
            other => panic!("{other}"),
        },
        place: match value["place"]["state"].as_str().unwrap_or("unknown") {
            "unknown" => PhotoSpot::Unknown,
            "none" => PhotoSpot::None,
            _ => PhotoSpot::At { latitude_e6: small("latitudeE6"), longitude_e6: small("longitudeE6") },
        },
        length_ms: value["lengthMs"].as_u64().map(|length| length as u32),
        pair: match value["pair"]["state"].as_str().unwrap_or("unknown") {
            "unknown" => PhotoPair::Unknown,
            "none" => PhotoPair::None,
            "live-still" => PhotoPair::LiveStill { id: id() },
            "live-video" => PhotoPair::LiveVideo { id: id() },
            "raw" => PhotoPair::Raw { id: id() },
            "raw-jpeg" => PhotoPair::RawJpeg { id: id() },
            other => panic!("{other}"),
        },
        fingerprint: None,
    }
}

fn row(id: &str) -> PhotoRow {
    PhotoRow {
        id: id.into(),
        version_id: id.replacen('a', "b", 1),
        details_version: 1,
        name: "IMG_1.HEIC".into(),
        mime: None,
        folder_id: OTHER.into(),
        backed_up: false,
        album: false,
        changed_at: CHANGED,
        thumbnail: false,
        has_value: false,
    }
}
fn nth(n: usize) -> PhotoRow {
    row(&photo_id(n))
}

/* The file with its value, sealed as whoever wrote it did: `None` for somebody else. */
fn valued(row: PhotoRow, said: &PhotoDetails, own: Option<PhotoOwner>) -> PhotoValue {
    let ctx = PhotoContext { workspace_id: space(&cases()), object_id: OBJECT.into() };
    PhotoValue {
        turn: 0,
        row: PhotoRow { has_value: true, ..row },
        object_id: OBJECT.into(),
        value: photo_seal(said.clone(), KEY.to_vec(), ctx, own).unwrap(),
        content_key: Some(SecretBytes::new(KEY.to_vec())),
    }
}
/* As a phone does it: the files, and then the value of each. */
fn read(index: &PhotoIndex, values: Vec<PhotoValue>) {
    index.rows(values.iter().map(|value| value.row.clone()).collect()).unwrap();
    index.opened(asked(index, values)).unwrap();
}
/* The values, to the rows that ask for them now. */
fn asked(index: &PhotoIndex, values: Vec<PhotoValue>) -> Vec<PhotoValue> {
    let due = index.due(u32::MAX);
    let turn = |id: &str| due.iter().find(|due| due.id == id).map_or(0, |due| due.turn);
    values.into_iter().map(|value| PhotoValue { turn: turn(&value.row.id), ..value }).collect()
}
fn due(index: &PhotoIndex) -> Vec<String> {
    index.due(9).into_iter().map(|due| due.id).collect()
}
fn dated(at: i64) -> PhotoDetails {
    details(&json!({"taken": {"state": "local-no-offset", "at": at}}))
}

/* An entry of the cases, whole: through a row and a value, as an app would, and the marks written over. */
fn entry(case: &Value) -> Entry {
    let row = PhotoRow {
        id: text(&case["id"]),
        version_id: text(&case["versionId"]),
        details_version: case["detailsVersion"].as_u64().unwrap() as u32,
        name: if case["kind"] == "video" { "a.mov" } else { "a.jpg" }.into(),
        changed_at: case["taken"]["at"].as_i64().unwrap(),
        ..nth(1)
    };
    let row = Row::of(&row, 0).unwrap().1.unwrap();
    let mut entry = entry_of(&row, row.details, Some((&details(case), false)));
    entry.0[MARKS] = case["marks"].as_u64().unwrap() as u8;
    entry
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/* The numbers of the photos drawn, newest first. */
fn drawn(index: &Arc<PhotoIndex>) -> Vec<u64> {
    let timeline = photo_timeline(vec![PhotoSpace { index: index.clone(), own_only: false }], vec![]);
    timeline.ids(0, u32::MAX).iter().map(|id| number(id)).collect()
}

#[test]
fn entries_are_the_bytes_of_the_cases() {
    for case in list(&cases()["entries"]) {
        assert_eq!(hex(&entry(&case["entry"]).0), text(&case["hex"]), "{}", case["name"]);
    }
}

#[test]
fn an_index_is_packed_sealed_and_read_as_the_cases_say() {
    let cases = cases();
    let place = Place::new(&owner(&cases), &space(&cases)).unwrap();
    let nonce = decode("nonce", cases["nonce"].as_str().unwrap(), None).unwrap();
    let digest = |bytes: &[u8]| hex(&Sha256::digest(bytes));
    for case in list(&cases["index"]) {
        let name = &case["name"];
        let entries: Vec<Entry> = match case["entries"].as_array() {
            Some(entries) => entries.iter().map(entry).collect(),
            None => (1..=case["count"].as_u64().unwrap() as usize)
                .map(|n| {
                    entry(&json!({
                        "id": photo_id(n), "versionId": photo_id(n).replacen('a', "b", 1), "detailsVersion": 1,
                        "marks": 1, "taken": {"state": "local-no-offset", "at": 1_718_390_520_000_i64},
                    }))
                })
                .collect(),
        };
        let earlier = case["earlierKeys"].as_u64().unwrap() as u8;
        let body = pack(&entries, earlier);
        assert_eq!(body.len() as u64, case["bytes"].as_u64().unwrap(), "{name}");
        assert_eq!(digest(&body), text(&case["bodySha256"]), "{name}");
        let sealed = place.seal(&body, &nonce).unwrap();
        assert_eq!(digest(&sealed), text(&case["sealedSha256"]), "{name}");
        let (read, keys) = place.open(&sealed).unwrap();
        assert!(read == entries && keys == earlier, "{name}");
    }
}

#[test]
fn a_file_s_entry_says_what_the_cases_say() {
    let cases = cases();
    for case in list(&cases["files"]) {
        let (file, name) = (&case["file"], &case["name"]);
        let index = empty();
        let row = PhotoRow {
            id: text(&file["id"]),
            version_id: text(&file["versionId"]),
            details_version: 3,
            // Not in the timeline by its format, so that mark stays out of what is compared.
            name: if file["kind"] == "video" { "a.mov" } else { "a.png" }.into(),
            changed_at: file["changedAt"].as_i64().unwrap(),
            thumbnail: file["thumbnail"].as_bool().unwrap(),
            ..nth(1)
        };
        let said = &file["said"];
        if said.is_null() {
            index.rows(vec![row]).unwrap();
        } else {
            let own = said["own"].as_bool().unwrap().then(|| owner(&cases));
            read(&index, vec![valued(row, &details(&said["details"]), own)]);
        }
        let mut made = index.inner().table[0];
        made.0[MARKS] &= !(SHOWN | YOURS);
        assert_eq!(hex(&made.0), hex(&entry(&case["entry"]).0), "{name}");
    }
}

#[test]
fn the_timeline_has_the_photos_the_cases_say() {
    for case in list(&cases()["shown"]) {
        let index = empty();
        let photos = list(&case["photos"]);
        for (n, photo) in photos.iter().enumerate() {
            let stands = &photo["standing"];
            let row = PhotoRow {
                name: text(&stands["name"]),
                mime: stands["mime"].as_str().map(str::to_owned),
                folder_id: text(&stands["folderId"]),
                backed_up: stands["backedUp"].as_bool().unwrap(),
                album: stands["album"].as_bool().unwrap(),
                ..nth(n)
            };
            read(&index, vec![valued(row, &details(&photo["entry"]), None)]);
            if let Some(later) = photo["laterTime"].as_u64() {
                let mut inner = index.inner();
                let slot = inner.table.len() - 1;
                Arc::make_mut(&mut inner.table)[slot].0[TIME_STATE] = later as u8;
            }
        }
        let shown = drawn(&index);
        for (n, photo) in photos.iter().enumerate() {
            let is = shown.contains(&(n as u64));
            assert_eq!(
                is,
                photo["shown"].as_bool().unwrap(),
                "{}: {}",
                case["name"],
                photo["standing"]["name"]
            );
        }
    }
}

#[test]
fn of_a_familys_photos_ones_own_are_in_yours_but_for_those_put_into_an_album() {
    let cases = cases();
    for case in list(&cases["yours"]) {
        let flag = |key: &str| case[key].as_bool().unwrap();
        let row = PhotoRow { backed_up: flag("backedUp"), album: flag("album"), ..nth(1) };
        let index = empty();
        let own = flag("own").then(|| owner(&cases));
        read(&index, vec![valued(row, &details(&json!({ "taken": { "state": "none" } })), own)]);
        let yours = photo_timeline(vec![PhotoSpace { index, own_only: true }], vec![]);
        assert_eq!(yours.count() == 1, flag("yours"), "{}", case["name"]);
    }
}

#[test]
fn the_order_and_the_months_are_the_cases() {
    let cases = cases();
    for case in list(&cases["timeline"]) {
        let spaces = list(&case["indexes"]).iter().map(|given| {
            let index = empty();
            let entries = list(&given["photos"]).iter().map(|photo| {
                let mut photo = photo.clone();
                photo["versionId"] = photo["id"].clone();
                photo["detailsVersion"] = json!(1);
                entry(&photo)
            });
            // As a phone kept them: nothing is worked out again without a tree.
            index.inner().table = Arc::new(entries.collect());
            PhotoSpace { index, own_only: given["wanted"] == 17 }
        });
        let zone = list(&case["zone"]).iter().map(|part| PhotoZone {
            from: part[0].as_i64(),
            offset_minutes: part[1].as_i64().unwrap() as i32,
        });
        let made = photo_timeline(spaces.collect(), zone.collect());
        let order: Vec<u64> = made.ids(0, 100).iter().map(|id| number(id)).collect();
        assert_eq!(json!(order), case["order"], "{}", case["name"]);
        let months: Vec<Value> = made
            .months()
            .iter()
            .map(|PhotoMonth { year, month, first, count }| {
                json!({"year": year, "month": month, "first": first, "count": count})
            })
            .collect();
        assert_eq!(json!(months), case["months"], "{}", case["name"]);
    }
}

#[test]
fn what_goes_along_with_a_photo_is_what_the_cases_say() {
    let cases = cases();
    for case in list(&cases["halves"]) {
        let files: Vec<(PhotoRow, PhotoDetails, &Value)> = list(&case["files"])
            .iter()
            .map(|file| {
                let row = PhotoRow {
                    name: text(&file["name"]),
                    folder_id: text(&file["folderId"]),
                    has_value: true,
                    ..row(&text(&file["id"]))
                };
                let row = if file["pair"]["state"] == "live-video" {
                    PhotoRow { mime: Some("video/quicktime".into()), ..row }
                } else {
                    PhotoRow { mime: Some("image/heic".into()), ..row }
                };
                (row, details(&json!({"taken": {"state": "none"}, "pair": file["pair"]})), file)
            })
            .collect();
        let before = empty();
        read(&before, files.iter().map(|(row, said, _)| valued(row.clone(), said, None)).collect());
        // The next start, whose tree lacks what the case says isn't known here.
        let index = photo_index(owner(&cases), space(&cases), Some(before.seal().unwrap().bytes)).unwrap();
        let known =
            files.iter().filter(|(_, _, file)| file["unknown"] != true).map(|(row, _, _)| row.clone());
        index.rows(known.collect()).unwrap();
        index.inner().whole = true;
        for (row, _, file) in &files {
            let now = match file["now"].as_str() {
                Some("version") => PhotoRow { version_id: OTHER.into(), ..row.clone() },
                Some(_) => PhotoRow { details_version: 2, ..row.clone() },
                None => continue,
            };
            index.rows(vec![now]).unwrap();
        }
        let along = || -> Value {
            let all = files.iter().map(|(row, _, _)| row.id.clone()).collect();
            index.halves(all).unwrap().iter().map(|two| json!([two.photo.id, two.behind.id])).collect()
        };
        if case["reading"] == true {
            // Not all is read before the tree was gone through, nor while it is once more, nor while one photo
            // is still to be.
            index.walk_begins();
            assert_eq!(along(), case["along"], "{}", case["name"]);
            index.inner().whole = true;
            index.rows(vec![PhotoRow { has_value: true, ..nth(99) }]).unwrap();
        }
        assert_eq!(along(), case["along"], "{}", case["name"]);
    }
}

#[test]
fn an_index_the_cases_refuse_is_an_empty_one() {
    let cases = cases();
    let place = Place::new(&owner(&cases), &space(&cases)).unwrap();
    for case in list(&cases["refused"]) {
        let entries: Vec<Entry> = list(&case["entries"]).iter().map(entry).collect();
        let sealed = place.seal(&pack(&entries, 0), &[7; NONCE_BYTES]).unwrap();
        let index = photo_index(owner(&cases), space(&cases), Some(sealed)).unwrap();
        assert!(index.inner().table.is_empty(), "{}", case["name"]);
    }
}

#[test]
fn what_must_not_open_is_an_empty_index() {
    let cases = cases();
    let index = empty();
    index.rows(vec![nth(1)]).unwrap();
    let kept = index.seal().unwrap().bytes;
    assert_ne!(kept, index.seal().unwrap().bytes, "sealed twice it is never the same bytes");
    let count = |owner: PhotoOwner, space: String, sealed: &[u8]| {
        photo_index(owner, space, Some(sealed.to_vec())).unwrap().inner().table.len()
    };
    let mine = || owner(&cases);
    assert_eq!(count(mine(), space(&cases), &kept), 1);
    let new_key = PhotoOwner { account_key: SecretBytes::new(vec![9; 32]), ..mine() };
    assert_eq!(count(new_key, space(&cases), &kept), 0, "the account's keys were replaced");
    let theirs = PhotoOwner { user_id: OTHER.into(), ..mine() };
    assert_eq!(count(theirs, space(&cases), &kept), 0, "another account's");
    assert_eq!(count(mine(), OTHER.into(), &kept), 0, "another space's");
    for length in [0, 1, 24, 25, 40, 41, STEP, kept.len() - 1] {
        assert_eq!(count(mine(), space(&cases), &kept[..length]), 0, "cut at {length}");
    }
    for at in [0, 1, 24, 25, 200, kept.len() - 1] {
        let mut changed = kept.clone();
        changed[at] ^= 1;
        assert_eq!(count(mine(), space(&cases), &changed), 0, "changed at {at}");
    }
    // Sealed by this very account, and not what an index here is.
    let place = Place::new(&mine(), &space(&cases)).unwrap();
    let entry = index.inner().table[0];
    let whole = pack(&[entry], 0);
    let later = [&[2], &whole[1..]].concat();
    let longer = [&whole[..], &[0; STEP]].concat();
    let more = [&whole[..4], &u32::MAX.to_be_bytes(), &whole[8..]].concat();
    for (body, what) in [
        (&later[..], "another layout"),
        (&longer[..], "longer than its photos make"),
        (&more[..], "more photos than it holds"),
        (&whole[..15], "no whole head"),
        (&pack(&[entry], 1)[..], "made with an earlier key"),
    ] {
        let sealed = place.seal(body, &[7; NONCE_BYTES]).unwrap();
        assert_eq!(count(mine(), space(&cases), &sealed), 0, "{what}");
    }
}

#[test]
fn a_photo_is_read_once_for_each_version_and_details() {
    let index = empty();
    let has = |details_version, version: &str| PhotoRow {
        details_version,
        version_id: version.into(),
        has_value: true,
        ..nth(1)
    };
    let (first, second) = (photo_id(11), photo_id(12));
    let due = || index.due(10).len();
    index.rows(vec![has(1, &first)]).unwrap();
    assert_eq!((due(), drawn(&index)), (1, vec![]), "one never seen is drawn once it was read");
    index.opened(asked(&index, vec![valued(has(1, &first), &dated(1), None)])).unwrap();
    index.rows(vec![has(1, &first)]).unwrap();
    assert_eq!((due(), drawn(&index)), (0, vec![1]));
    for changed in [has(2, &first), has(2, &second)] {
        index.rows(vec![changed.clone()]).unwrap();
        assert_eq!((due(), drawn(&index)), (1, vec![1]), "and one that is stays while it's read again");
        index.opened(asked(&index, vec![valued(changed, &dated(1), None)])).unwrap();
        assert_eq!(due(), 0);
    }
    // Without its key it isn't asked for again in this run; after the next start it is.
    let shut = PhotoValue { content_key: None, ..valued(has(3, &second), &dated(1), None) };
    index.rows(vec![has(3, &second)]).unwrap();
    index.opened(asked(&index, vec![shut])).unwrap();
    index.rows(vec![has(3, &second)]).unwrap();
    assert_eq!((due(), drawn(&index)), (0, vec![1]));
    index.rows(vec![has(4, &second)]).unwrap();
    assert_eq!(due(), 1, "with other details it is");
    let shut = PhotoValue { content_key: None, ..valued(has(4, &second), &dated(1), None) };
    index.opened(asked(&index, vec![shut])).unwrap();
    let cases = cases();
    let kept = index.seal().unwrap().bytes;
    let next = photo_index(owner(&cases), space(&cases), Some(kept)).unwrap();
    next.rows(vec![has(4, &second)]).unwrap();
    assert_eq!(self::due(&next), [photo_id(1)]);
}

#[test]
fn the_newest_are_read_first_and_one_whose_day_changed_waits_once() {
    let index = empty();
    let has = |n, changed_at| PhotoRow { changed_at, has_value: true, ..nth(n) };
    index.rows(vec![has(1, 10), has(2, 30), has(3, 20)]).unwrap();
    assert_eq!(due(&index)[..2], [photo_id(2), photo_id(3)]);
    assert_eq!(index.due(1).len(), 1);
    index.rows(vec![has(1, 40)]).unwrap();
    assert_eq!(due(&index), [photo_id(1), photo_id(2), photo_id(3)]);
    index.gone(vec![photo_id(1), photo_id(2)]).unwrap();
    assert_eq!(due(&index), [photo_id(3)]);
    assert_eq!(index.progress().to_read, 1);
}

#[test]
fn a_value_that_says_nothing_here_leaves_the_photo_at_the_day_it_was_changed() {
    let index = empty();
    let wrong = valued(nth(1), &dated(1), None);
    let elsewhere = PhotoValue { object_id: OTHER.into(), ..wrong.clone() };
    let later = PhotoValue { value: "2.abc".into(), ..valued(nth(2), &dated(1), None) };
    read(&index, vec![elsewhere, later]);
    assert!(index.due(9).is_empty());
    let made = photo_timeline(vec![PhotoSpace { index, own_only: false }], vec![]);
    let said: Vec<(i64, bool)> = made.photos(0, 9).iter().map(|photo| (photo.clock, photo.dated)).collect();
    assert_eq!(said, [(CHANGED, false); 2]);
}

#[test]
fn a_whole_walk_takes_out_what_the_tree_no_longer_has() {
    let cases = cases();
    let before = empty();
    before.rows((1..=5).map(nth).collect()).unwrap();
    let kept = before.seal().unwrap().bytes;
    let index = photo_index(owner(&cases), space(&cases), Some(kept)).unwrap();
    assert_eq!(drawn(&index), [1, 2, 3, 4, 5], "drawn before the tree is open");
    index.rows(vec![nth(4)]).unwrap();
    assert_eq!(drawn(&index).len(), 5, "a part of the tree takes nothing out");
    assert!(!index.progress().settled);
    index.walk_begins();
    index.rows(vec![nth(5), nth(2)]).unwrap();
    // Renamed to something that is no picture; and one that is new, and still to be read.
    index.rows(vec![PhotoRow { name: "1.txt".into(), ..nth(1) }]).unwrap();
    index.rows(vec![PhotoRow { has_value: true, ..nth(6) }]).unwrap();
    index.walk_ends();
    assert_eq!(drawn(&index), [2, 5]);
    assert_eq!(index.progress(), PhotoProgress { settled: true, to_read: 1, ..index.progress() });
    // Every one that is left is still found where it stands.
    index.rows(vec![PhotoRow { version_id: OTHER.into(), ..nth(5) }]).unwrap();
    index.gone(vec![photo_id(2)]).unwrap();
    let made = photo_timeline(vec![PhotoSpace { index: index.clone(), own_only: false }], vec![]);
    let left = made.photos(0, 9);
    assert_eq!((left.len(), &left[0].version_id[..]), (1, OTHER));
}

#[test]
fn a_photo_that_changed_isn_t_settled_until_it_was_read_again() {
    let index = empty();
    index.walk_begins();
    index.rows(vec![nth(1)]).unwrap();
    index.walk_ends();
    assert!(index.progress().settled);
    let changed = PhotoRow { details_version: 2, has_value: true, ..nth(1) };
    index.rows(vec![changed.clone()]).unwrap();
    assert!(!index.progress().settled);
    index.opened(asked(&index, vec![valued(changed, &dated(1), None)])).unwrap();
    assert!(index.progress().settled);
    // Nor while the tree is gone through once more, also where that is broken off.
    index.walk_begins();
    index.rows(vec![nth(2)]).unwrap();
    assert!(!index.progress().settled);
    index.rows(vec![PhotoRow { details_version: 2, has_value: true, ..nth(1) }]).unwrap();
    index.walk_ends();
    assert!(index.progress().settled);
}

/* A photo that was read, and changes: what is drawn meanwhile, and what becomes of a value that comes too late. */
#[test]
fn a_photo_that_changes_is_drawn_and_read_again_as_the_cases_say() {
    let cases = cases();
    for case in list(&cases["rereads"]) {
        let name = &case["name"];
        let file = |given: &Value, details_version| {
            let row = PhotoRow {
                name: text(&given["name"]),
                backed_up: given["backedUp"].as_bool().unwrap(),
                details_version,
                ..nth(1)
            };
            let taken = given["taken"]
                .as_i64()
                .map_or(json!({"state": "none"}), |at| json!({"state": "utc", "at": at}));
            valued(row, &details(&json!({ "taken": taken })), None)
        };
        let index = empty();
        index.walk_begins();
        read(&index, vec![file(&case["was"], 1)]);
        index.walk_ends();
        let stands = || {
            let made = photo_timeline(vec![PhotoSpace { index: index.clone(), own_only: false }], vec![]);
            made.photos(0, 1).first().map(|photo| photo.clock)
        };
        let before = stands();
        let mut now = file(&case["now"], 2);
        index.rows(vec![now.row.clone()]).unwrap();
        assert_eq!(stands(), before, "{name}: before it's read");
        assert_eq!(before.is_some(), case["waits"].as_bool().unwrap(), "{name}");
        let on_its_way = asked(&index, vec![now.clone()]);
        match case["meanwhile"].as_str() {
            Some("gone") => index.gone(vec![photo_id(1)]).unwrap(),
            Some("again") => {
                now = file(&case["last"], 3);
                index.rows(vec![now.row.clone()]).unwrap();
                assert_eq!(stands(), before, "{name}: before that is read");
            }
            _ => {}
        }
        let left = stands();
        index.opened(on_its_way).unwrap();
        if !case["meanwhile"].is_null() {
            assert_eq!(stands(), left, "{name}: what comes too late");
        }
        index.opened(asked(&index, vec![now])).unwrap();
        assert_eq!(json!(stands()), case["ends"], "{name}");
        assert!(index.progress().settled && index.due(1).is_empty(), "{name}");
    }
}

/* Asked for before the walk, read during it, and gone from the tree by then: the walk is what says so. */
#[test]
fn a_value_doesn_t_say_that_the_tree_has_the_file() {
    let index = empty();
    let there = PhotoRow { has_value: true, ..nth(1) };
    index.rows(vec![there.clone()]).unwrap();
    let value = asked(&index, vec![valued(there, &dated(1), None)]);
    index.walk_begins();
    index.opened(value).unwrap();
    index.walk_ends();
    assert!(drawn(&index).is_empty());
}

/* An older version put back keeps the details' number: only the version tells it. And the row that is handed over with a value may be a newer one than the index knew. */
#[test]
fn a_value_counts_for_the_row_that_asked_for_it() {
    let index = empty();
    let has = |version: usize, folder: &str| PhotoRow {
        version_id: photo_id(version),
        folder_id: folder.into(),
        has_value: true,
        ..nth(1)
    };
    index.rows(vec![has(11, OTHER)]).unwrap();
    let late = asked(&index, vec![valued(has(11, OTHER), &dated(1), None)]);
    index.rows(vec![has(12, OTHER)]).unwrap();
    index.opened(late).unwrap();
    assert_eq!((drawn(&index), due(&index)), (vec![], vec![photo_id(1)]));
    // Moved: the late one's row still says the folder it was in.
    let late = asked(&index, vec![valued(has(12, OTHER), &dated(1), None)]);
    index.rows(vec![has(12, &photo_id(99))]).unwrap();
    index.opened(late).unwrap();
    assert_eq!((drawn(&index), due(&index)), (vec![], vec![photo_id(1)]));
    let newer = asked(&index, vec![valued(has(13, OTHER), &dated(2), None)]);
    index.opened(newer.clone()).unwrap();
    index.opened(newer).unwrap();
    assert_eq!((drawn(&index), due(&index)), (vec![1], vec![]));
    index.rows(vec![has(13, OTHER)]).unwrap();
    assert!(due(&index).is_empty(), "read already, before its news came");
}

#[test]
fn the_revision_grows_with_what_is_drawn_and_with_nothing_else() {
    let index = empty();
    index.rows(vec![nth(1)]).unwrap();
    let first = index.progress().revision;
    index.rows(vec![nth(1)]).unwrap();
    assert_eq!(index.progress().revision, first, "handed over again, nothing changed");
    assert_eq!(index.seal().unwrap().revision, first);
    // Its folder is backed up no more, or its name says it's no camera's: shown or not hangs on the tree.
    index.rows(vec![PhotoRow { name: "drawing.png".into(), ..nth(1) }]).unwrap();
    assert!(index.progress().revision > first);
    assert!(drawn(&index).is_empty());
    index.rows(vec![PhotoRow { name: "drawing.png".into(), backed_up: true, ..nth(1) }]).unwrap();
    assert_eq!(drawn(&index), [1]);
}

/* Fails if someone is told a photo isn't in Photos though it is, or not told though it isn't. */
#[test]
fn what_an_upload_is_told_of_is_what_the_timeline_leaves_out() {
    let none = PhotoDetails { taken: PhotoTaken::None, ..dated(1) };
    let unknown = PhotoDetails { taken: PhotoTaken::Unknown, ..dated(1) };
    for (name, mime) in [
        ("a.png", "image/png"),
        ("a.PNG", ""),
        ("a.HEIC", ""),
        ("a", "image/JPEG"),
        ("a.webp", "image/webp"),
        ("a.mov", "video/quicktime"),
    ] {
        for said in [&none, &unknown, &dated(1)] {
            let index = empty();
            let row = PhotoRow { name: name.into(), mime: Some(mime.into()), has_value: true, ..nth(1) };
            let kind = photo_unread(name.into(), Some(mime.into())).kind;
            let said = PhotoDetails { kind, ..said.clone() };
            read(&index, vec![valued(row, &said, None)]);
            let told = photo_left_out(name.into(), Some(mime.into()), said.clone());
            assert_eq!(told, drawn(&index).is_empty(), "{name} {mime} {:?}", said.taken);
        }
    }
    assert_eq!(photos_left_out(0), None, "a notice about nothing");
}

#[test]
fn a_page_stays_as_it_was_made_while_its_index_goes_on() {
    let index = empty();
    index.rows((1..=3).map(nth).collect()).unwrap();
    let page = photo_timeline(vec![PhotoSpace { index: index.clone(), own_only: false }], vec![]);
    index.gone(vec![photo_id(1)]).unwrap();
    index.rows(vec![PhotoRow { version_id: OTHER.into(), ..nth(2) }]).unwrap();
    assert_eq!(page.ids(0, 9), [photo_id(1), photo_id(2), photo_id(3)]);
    assert_eq!(page.photos(1, 1)[0].version_id, nth(2).version_id);
}

#[test]
fn a_page_is_asked_for_in_parts_and_by_id() {
    let index = empty();
    index.rows((1..=3).map(nth).collect()).unwrap();
    // Kept, and not in the timeline.
    index.rows(vec![PhotoRow { name: "drawing.png".into(), ..nth(4) }]).unwrap();
    let page = photo_timeline(vec![PhotoSpace { index, own_only: false }], vec![]);
    assert_eq!(page.count(), 3);
    assert_eq!(page.ids(1, 9), [photo_id(2), photo_id(3)]);
    assert!(page.ids(3, 1).is_empty() && page.ids(9, u32::MAX).is_empty());
    assert_eq!(page.index_of(photo_id(3).to_uppercase()), Some(2));
    assert_eq!((page.index_of(photo_id(4)), page.index_of("nobody".into())), (None, None));
}

#[test]
fn nothing_of_its_keys_is_printed() {
    let index = empty();
    let printed = format!("{index:?}");
    let place = &index.place.key;
    assert!(
        !printed.contains(&encode(place.as_ref())) && !printed.contains(&format!("{:?}", place.as_ref()))
    );
}
