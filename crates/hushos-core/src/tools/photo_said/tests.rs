//! Against e2e/fixtures/images/said.json, written by hand, which the web's twin is held to too.

use std::path::Path;

use serde_json::{json, Value as Json};

use super::*;
use crate::tools::tools::FetchError;

struct Bytes(Vec<u8>);
impl LocalSource for Bytes {
    fn size(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, length: u64) -> Result<Vec<u8>, FetchError> {
        Ok(self.0[offset as usize..(offset + length) as usize].to_vec())
    }
}

fn image(name: &str) -> Vec<u8> {
    std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/images").join(name)).unwrap()
}

fn table(file: &str, key: &str) -> Vec<Json> {
    serde_json::from_slice::<Json>(&image(file)).unwrap()[key].as_array().unwrap().clone()
}

fn read(name: &str, bytes: Vec<u8>) -> CoreResult<PhotoDetails> {
    photo_read(name.into(), None, Arc::new(Bytes(bytes)), RunControl::new(30_000, None))
}

/// `said` as the table has it, all of it: nothing else is claimed of the file.
fn written(said: PhotoDetails) -> Json {
    let taken = match said.taken {
        PhotoTaken::Local { at, offset_minutes } => {
            json!({ "state": "local", "at": at, "offsetMinutes": offset_minutes })
        }
        PhotoTaken::LocalNoOffset { at } => json!({ "state": "local-no-offset", "at": at }),
        PhotoTaken::Unknown => json!({ "state": "unknown" }),
        other => json!(format!("{other:?}")),
    };
    let place = match said.place {
        PhotoSpot::At { latitude_e6, longitude_e6 } => {
            json!({ "state": "at", "latitudeE6": latitude_e6, "longitudeE6": longitude_e6 })
        }
        PhotoSpot::None => json!({ "state": "none" }),
        PhotoSpot::Unknown => json!({ "state": "unknown" }),
    };
    assert_eq!((said.edited, said.length_ms), (false, None));
    assert_eq!((said.pair, said.fingerprint), (PhotoPair::Unknown, None));
    json!({ "taken": taken, "place": place })
}

#[test]
fn knows_a_photo_and_a_video_by_name_or_type_and_does_not_guess() {
    for row in table("said.json", "kinds") {
        let text = |at: usize| row[at].as_str().unwrap().to_owned();
        let said = photo_unread(text(0), (!text(1).is_empty()).then(|| text(1)));
        assert_eq!(format!("{:?}", said.kind).to_lowercase(), text(2), "{row}");
    }
}

#[test]
fn says_when_and_where_as_the_picture_itself_does() {
    for row in table("said.json", "files") {
        let name = row["file"].as_str().unwrap();
        let said = written(read(name, image(name)).unwrap());
        assert_eq!(said, json!({ "taken": row["taken"], "place": row["place"] }), "{name}");
    }
    let blocks = table("info/info.json", "blocks");
    for row in table("said.json", "blocks") {
        let tiff =
            blocks.iter().find(|block| block["name"] == row["name"]).unwrap()["tiff"].as_str().unwrap();
        let tiff: Vec<u8> =
            (0..tiff.len()).step_by(2).map(|at| u8::from_str_radix(&tiff[at..at + 2], 16).unwrap()).collect();
        let length = u16::try_from(tiff.len() + 8).unwrap().to_be_bytes();
        let jpeg = [&[0xFF, 0xD8, 0xFF, 0xE1], length.as_slice(), b"Exif\0\0", &tiff, &[0xFF, 0xD9]].concat();
        let said = written(read("a.jpg", jpeg).unwrap());
        assert_eq!(said, json!({ "taken": row["taken"], "place": row["place"] }), "{}", row["name"]);
    }
}

#[test]
fn counts_the_days_as_a_calendar_does() {
    for (local, seconds) in [
        ("1970-01-01T00:00:00", 0),
        ("1969-12-31T23:59:59", -1),
        ("2000-02-29T12:00:00", 951_825_600),
        ("2000-03-01T00:00:00", 951_868_800),
        ("2100-03-01T00:00:00", 4_107_542_400),
        ("1904-01-01T00:00:00", -2_082_844_800),
    ] {
        assert_eq!(millis(local), Some(seconds * 1000), "{local}");
    }
}

#[test]
fn a_document_is_never_read_and_a_run_that_ended_says_nothing() {
    struct Shut;
    impl LocalSource for Shut {
        fn size(&self) -> u64 {
            10
        }
        fn read_at(&self, _: u64, _: u64) -> Result<Vec<u8>, FetchError> {
            Err(FetchError::Failed { reason: "Gone.".into() })
        }
    }
    let ask = |name: &str| photo_read(name.into(), None, Arc::new(Shut), RunControl::new(30_000, None));
    assert_eq!(ask("notes.pdf").unwrap().kind, PhotoKind::Unknown);
    // A picture that can't be read is an error here, never "it has no place".
    assert!(ask("a.jpg").is_err());
}

#[test]
fn a_copy_takes_from_the_original_only_what_its_own_bytes_were_not_read_for() {
    let original = PhotoDetails {
        kind: PhotoKind::Video,
        edited: true,
        taken: PhotoTaken::Utc { at: 5 },
        place: PhotoSpot::None,
        length_ms: Some(9_000),
        pair: PhotoPair::LiveVideo { id: "00".repeat(16) },
        fingerprint: Some("old".into()),
    };
    let copied = photo_copied(photo_unread("clip.mov".into(), None), original.clone());
    assert_eq!(
        (copied.taken, copied.length_ms, copied.edited),
        (PhotoTaken::Utc { at: 5 }, Some(9_000), true)
    );
    // "It has no place" is the original's word, not these bytes'.
    assert_eq!((copied.place, copied.pair), (PhotoSpot::Unknown, PhotoPair::Unknown));
    assert_eq!(copied.fingerprint, None);
    let read = PhotoDetails {
        fingerprint: Some("new".into()),
        ..read("a.jpg", image("edit/details/camera.jpg")).unwrap()
    };
    let copied = photo_copied(read.clone(), original);
    assert_eq!(copied, PhotoDetails { edited: true, length_ms: Some(9_000), ..read });
}
