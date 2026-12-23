use std::cell::Cell;

use super::*;

/// A box: its length, its name, its inside.
fn part(kind: &[u8; 4], inside: &[u8]) -> Vec<u8> {
    [&(inside.len() as u32 + 8).to_be_bytes(), kind.as_slice(), inside].concat()
}

/// The date of `mvhd`, counted from 1904: 30 November 2026, 15:20:05.
const DATE: u32 = 3_878_896_805;

fn mvhd(date: u32, scale: u32, length: u32) -> Vec<u8> {
    let fields = [0, date, date, scale, length].map(u32::to_be_bytes).concat();
    part(b"mvhd", &[fields, vec![0; 80]].concat())
}

fn long_mvhd(date: u64, scale: u32, length: u64) -> Vec<u8> {
    let inside =
        [&[1, 0, 0, 0], &date.to_be_bytes()[..], &[0; 8], &scale.to_be_bytes(), &length.to_be_bytes()];
    part(b"mvhd", &inside.concat())
}

/// Apple's list of names and their values, as a MOV has it.
fn apple(all: &[(&str, &str)]) -> Vec<u8> {
    let count = (all.len() as u32).to_be_bytes();
    let names: Vec<u8> = all.iter().flat_map(|(name, _)| part(b"mdta", name.as_bytes())).collect();
    let values: Vec<u8> = (1u32..)
        .zip(all)
        .flat_map(|(number, (_, text))| {
            let data = part(b"data", &[&[0, 0, 0, 1, 0, 0, 0, 0], text.as_bytes()].concat());
            part(&number.to_be_bytes(), &data)
        })
        .collect();
    let keys = part(b"keys", &[&[0; 4], &count[..], &names].concat());
    part(b"meta", &[part(b"hdlr", &[0; 25]), keys, part(b"ilst", &values)].concat())
}

fn android(place: &str) -> Vec<u8> {
    let length = (place.len() as u16).to_be_bytes();
    part(b"udta", &part(b"\xA9xyz", &[&length, &[0x15, 0xC7], place.as_bytes()].concat()))
}

/// A file whose header is `moov`, after its pictures as a phone writes it.
fn file(moov: &[Vec<u8>]) -> Vec<u8> {
    [
        part(b"ftyp", b"qt  \0\0\0\0"),
        part(b"wide", &[]),
        part(b"mdat", &[7; 5000]),
        part(b"moov", &moov.concat()),
    ]
    .concat()
}

/// What is said of `file`, and how much of it was read.
fn read(file: &[u8]) -> (VideoInfo, u64) {
    let spent = Cell::new(0);
    let by_range = |at: u64, length: u64| {
        spent.set(spent.get() + length);
        Ok(file[at as usize..(at + length) as usize].to_vec())
    };
    let said = video_info(&by_range, file.len() as u64).unwrap();
    (said, spent.get())
}

fn length(moov: &[Vec<u8>]) -> Option<u32> {
    read(&file(moov)).0.length_ms
}

#[test]
fn finds_the_header_before_the_pictures_or_after_them() {
    let moov = part(b"moov", &mvhd(DATE, 600, 5430));
    let first = [part(b"ftyp", b"isom"), moov.clone(), part(b"mdat", &[7; 5000])].concat();
    let last = file(&[mvhd(DATE, 600, 5430)]);
    // 64 bits of length, as a video over 4 GB has it.
    let large = [&[0, 0, 0, 1][..], b"mdat", &5016u64.to_be_bytes(), &[7; 5000], &moov].concat();
    // Its last box may leave its length out.
    let open = [part(b"ftyp", b"isom"), [&[0; 4], &moov[4..]].concat()].concat();
    for file in [&first, &last, &large, &open] {
        let said = read(file).0;
        assert_eq!((said.length_ms, said.made), (Some(9050), Some(1_796_052_005_000)));
    }
    // Pictures cut short say nothing against a header that is whole.
    assert_eq!(read(&first[..first.len() - 3000]).0.length_ms, Some(9050));
    assert_eq!(read(&last[..last.len() - 1]).0.length_ms, None);
}

#[test]
fn a_length_that_cannot_be_is_not_known_and_none_is_ever_zero() {
    assert_eq!(length(&[long_mvhd(u64::from(DATE), 90_000, 90_000 * 60 * 60 * 24)]), Some(86_400_000));
    assert_eq!(length(&[mvhd(DATE, 3000, 1)]), None);
    assert_eq!(length(&[mvhd(DATE, 1000, 1)]), Some(1));
    assert_eq!(length(&[mvhd(DATE, 600, 0)]), None);
    assert_eq!(length(&[mvhd(DATE, 0, 600)]), None);
    assert_eq!(length(&[mvhd(DATE, 1, u32::MAX)]), None);
    assert_eq!(length(&[long_mvhd(0, 1, u64::MAX)]), None);
    assert_eq!(length(&[long_mvhd(0, 1, u64::MAX - 1)]), None);
    assert_eq!(length(&[long_mvhd(0, 1000, u64::from(u32::MAX))]), Some(u32::MAX));
    assert_eq!(length(&[long_mvhd(0, 1000, u64::from(u32::MAX) + 1)]), None);
    assert_eq!(length(&[part(b"mvhd", &[0; 6])]), None);
}

/// Its header counts only what is in it, not the pieces that follow.
#[test]
fn a_recording_in_pieces_has_the_length_of_all_of_them_or_none() {
    let mehd = part(b"mehd", &[0u32.to_be_bytes(), 5400u32.to_be_bytes()].concat());
    let long = part(b"mehd", &[&[1, 0, 0, 0][..], &5400u64.to_be_bytes()].concat());
    for mehd in [mehd, long] {
        assert_eq!(length(&[mvhd(DATE, 600, 60), part(b"mvex", &mehd)]), Some(9000));
    }
    assert_eq!(length(&[mvhd(DATE, 600, 60), part(b"mvex", &part(b"trex", &[0; 24]))]), None);
    // The rest of the header can't be read, so it may be one in pieces.
    let broken = [&u32::MAX.to_be_bytes()[..], b"trak"].concat();
    assert_eq!(length(&[mvhd(DATE, 600, 60), broken]), None);
}

#[test]
fn a_date_of_zero_or_before_1970_is_not_known() {
    let made = |date: u64| read(&file(&[long_mvhd(date, 600, 600)])).0.made;
    for date in [0, 1, 2_082_844_800, TO_10000, u64::MAX] {
        assert_eq!(made(date), None, "{date}");
    }
    assert_eq!(made(2_082_844_801), Some(1000));
    assert_eq!(made(TO_10000 - 1), Some(253_402_300_799_000));
}

/// Photos gives a trimmed video its own header: no date of the camera's, and in the plain one when it was
/// trimmed. Of a file that no Apple device wrote, the plain date is the camera's.
#[test]
fn the_date_apple_wrote_the_file_on_is_not_when_it_was_filmed() {
    let track = |name: &[u8]| {
        let handler = part(b"hdlr", &[&[0; 24], name].concat());
        part(
            b"trak",
            &[part(b"tkhd", &[0; 84]), part(b"mdia", &[part(b"mdhd", &[0; 24]), handler].concat())].concat(),
        )
    };
    let made = |rest: &[Vec<u8>]| {
        let said = read(&file(&[&[mvhd(DATE, 600, 600)], rest].concat())).0;
        (said.made_there.is_some(), said.made.is_some(), said.length_ms)
    };
    let (mov, mp4) = (track(b"\x10Core Media Video"), track(b"Core Media Audio\0"));
    assert_eq!(made(std::slice::from_ref(&mov)), (false, false, Some(1000)));
    assert_eq!(made(&[mp4]), (false, false, Some(1000)));
    let own = apple(&[("com.apple.quicktime.creationdate", "2026-11-30T16:20:05+0100")]);
    assert_eq!(made(&[mov, own]), (true, false, Some(1000)));
    for other in [&b"VideoHandle\0"[..], b"\x0CVideoHandler", b"", b"Not by Core Media "] {
        assert_eq!(made(&[track(other)]), (false, true, Some(1000)));
    }
}

#[test]
fn reads_apples_date_and_place_and_no_name_like_them() {
    let all = [
        ("com.apple.quicktime.make", "Apple"),
        ("com.apple.quicktime.location.ISO6709", "+51.5074-000.1275+011.000/"),
        ("com.apple.quicktime.creationdate.old", "2001-01-01T00:00:00+0100"),
        ("com.apple.quicktime.creationdate", "2026-11-30T16:20:05+0100"),
        ("com.apple.quicktime.creationdate", "2002-01-01T00:00:00+0100"),
    ];
    let mov = apple(&all);
    // In an MP4 the box has a version first.
    let mp4 = part(b"meta", &[&[0; 4], &mov[8..]].concat());
    for meta in [mov, mp4] {
        // Android's own is another place: Apple's goes first.
        let said = read(&file(&[mvhd(0, 600, 600), meta, android("+10.0000+010.0000/")])).0;
        assert_eq!(said.made_there.as_deref(), Some(b"2026-11-30T16:20:05+0100".as_slice()));
        assert_eq!(said.place, Some((51_507_400, -127_500)));
    }
    // One of another type, and one longer than any date.
    let mut other = apple(&[("com.apple.quicktime.creationdate", "2026-11-30T16:20:05+0100")]);
    let at = other.windows(4).position(|part| part == b"data").unwrap() + 7;
    other[at] = 2;
    let long = apple(&[("com.apple.quicktime.creationdate", &"2".repeat(5000))]);
    for meta in [other, long] {
        assert_eq!(read(&file(&[mvhd(0, 600, 600), meta])).0.made_there, None);
    }
}

#[test]
fn reads_a_place_in_degrees_and_guesses_no_other() {
    let place = |text: &str| read(&file(&[mvhd(DATE, 600, 600), android(text)])).0.place;
    for (text, at) in [
        ("+51.5074-000.1275/", Some((51_507_400, -127_500))),
        ("-33.8568+151.2153+012.5CRSWGS_84/", Some((-33_856_800, 151_215_300))),
        ("+37.4219-122.0840", Some((37_421_900, -122_084_000))),
        ("+90.0000-180.0000/", Some((90_000_000, -180_000_000))),
        ("+01.23456749+001.23456750/", Some((1_234_567, 1_234_568))),
        ("+5+010/", Some((5_000_000, 10_000_000))),
        ("+00.0000+000.0000/", None),
        ("+90.0001+000.0000/", None),
        ("+10.0000+180.0001/", None),
        // Degrees and minutes together.
        ("+5130.4440-00007.6500/", None),
        ("+51.5074-000.1275CRSOther/", None),
        ("+51.5074/", None),
        ("51.5074-000.1275/", None),
        ("+51.5074-000.1275x", None),
        ("", None),
    ] {
        assert_eq!(place(text), at, "{text}");
    }
    // It says it is longer than its box.
    let mut long = android("+51.5074-000.1275/");
    let at = long.windows(4).position(|part| part == b"\xA9xyz").unwrap() + 4;
    long[at] = 0xFF;
    assert_eq!(read(&file(&[mvhd(DATE, 600, 600), long])).0.place, None);
}

/// Neither a claimed length nor a great many boxes make it read more than a few MB, or for long.
#[test]
fn a_header_made_to_be_read_for_ever_is_not() {
    let many = part(b"free", &[]).repeat(BOXES_MAX + 1);
    assert_eq!(read(&[many.clone(), part(b"moov", &mvhd(DATE, 600, 600))].concat()).0, VideoInfo::default());
    assert_eq!(length(&[mvhd(DATE, 600, 600), many]), None);
    let names = "com.apple.quicktime.creationdate";
    let keys = apple(&vec![("a", "b"); BOXES_MAX].into_iter().chain([(names, "x")]).collect::<Vec<_>>());
    assert_eq!(read(&file(&[mvhd(DATE, 600, 600), keys])).0.made_there, None);
    // Each of them far from the next, so each is a read of its own.
    let far = part(b"mdat", &[7; 300 * 1024]).repeat(60);
    let (said, spent) = read(&[far, part(b"moov", &mvhd(DATE, 600, 600))].concat());
    assert_eq!(said, VideoInfo::default());
    assert!(spent <= READ_MAX, "{spent}");
    for length in [0u32, 1, 7, 9, u32::MAX] {
        let odd = [&length.to_be_bytes()[..], b"moov", &[0xFF; 20]].concat();
        assert_eq!(read(&odd).0, VideoInfo::default(), "{length}");
    }
}

#[test]
fn a_file_that_is_no_such_video_says_nothing() {
    let webm =
        std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../e2e/fixtures/media/clip.webm")).unwrap();
    let whole = file(&[mvhd(DATE, 600, 600), android("+51.5074-000.1275/")]);
    for bytes in [&webm[..], b"", b"\0", b"moov", &whole[..whole.len() - 1]] {
        assert_eq!(read(bytes).0, VideoInfo::default());
    }
}
