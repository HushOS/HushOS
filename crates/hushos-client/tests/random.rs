//! A made-up server and up to three processes over one mirror, with every step
//! in any order: changes between two pages, requests and writes that fail,
//! sessions dropped halfway, a mirror cleared by someone else. At the end each
//! device has what the server has, and was told of every difference.
//!
//! A failure prints its seed: `SEED=… cargo test -p hushos-client --test random`.
//! `SEEDS=200000 cargo test --release …` runs that many, after a change to a rule.
//! Keep what it found as a scenario (`fixtures/feed-scenarios.json`).
//!
//! `TRACE=<file>` writes down all that happened, for `proofs/Replay.lean` to do again and compare.

mod common;

use std::collections::BTreeMap;
use std::io::Write;

use common::{trace, App, Disk, Server};
use hushos_client::{Failure, FeedStep, Place, RowKind, Standing};

/// SplitMix64: the same seed gives the same run on every machine.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn one_in(&mut self, n: usize) -> bool {
        self.below(n) == 0
    }
}

/// One thing the server would allow.
fn change(server: &mut Server, random: &mut Random) {
    let truth = server.truth();
    let here: Vec<String> = truth
        .iter()
        .filter(|(id, place)| place.standing != Standing::Gone && *id != "root")
        .map(|(id, _)| id.clone())
        .collect();
    let folders: Vec<String> = truth
        .iter()
        .filter(|(id, place)| place.standing != Standing::Gone && server.items[*id].folder)
        .map(|(id, _)| id.clone())
        .collect();
    let folder = folders[random.below(folders.len())].clone();
    if here.is_empty() || random.one_in(4) {
        let id = format!("n{}", server.seq);
        server.add(&id, Some(&folder), !random.one_in(2));
        return;
    }
    let id = here[random.below(here.len())].clone();
    match random.below(9) {
        0 | 1 => {
            // Never into itself or what is inside it.
            let mut at = Some(folder.clone());
            while let Some(above) = at {
                if above == id {
                    return;
                }
                at = server.items[&above].parent.clone();
            }
            server.relocate(&id, &folder);
        }
        2 => server.trash(&id),
        3 => server.restore(&id),
        4 => server.rename(&id, &format!("{id} again")),
        5 => server.rekey(&id),
        6 | 7 => server.purge(&id),
        _ if random.one_in(2) => server.sweep(),
        // At any time, a fill from nothing included: no rule of the feed asks how long one lasts.
        _ => server.expire(),
    }
}

/// A folder, or a few rows, the app shows: anything the server has or had, held here or not.
fn want(app: &mut App, server: &Server, random: &mut Random) {
    let ids: Vec<&String> = server.items.keys().collect();
    let folder = random.one_in(2);
    let mut pick = || ids[random.below(ids.len())].clone();
    if folder {
        app.feed.want(&pick());
    } else {
        let rows = (0..3).map(|_| pick()).collect();
        app.feed.want_rows(rows);
    }
}

fn run(seed: u64) {
    let mut random = Random(seed);
    let mut server = Server::new(1 + random.below(4));
    server.add("root", None, true);
    let mut disk = Disk::default();
    let mut apps: Vec<App> = (0..1 + random.below(3)).map(|_| App::new()).collect();
    for app in &mut apps {
        app.feed.open_at_most(1 + random.below(4));
    }
    let alone = apps.len() == 1;
    // What the server held when an app was given the last page of a pull.
    let mut at_head: Vec<Option<BTreeMap<String, Place>>> = vec![None; apps.len()];
    // And when each app's session began.
    let mut at_begin = vec![BTreeMap::new(); apps.len()];

    for _ in 0..300 {
        if random.one_in(3) {
            change(&mut server, &mut random);
            continue;
        }
        if random.one_in(120) {
            disk.clear();
            continue;
        }
        let which = random.below(apps.len());
        let app = &mut apps[which];
        // What the app shows changes at any time, a step out or not: what is opened first never breaks the order.
        if random.one_in(8) {
            want(app, &server, &mut random);
        }
        if app.step.is_none() {
            if random.one_in(40) {
                *app = App::new();
                app.feed.open_at_most(1 + random.below(4));
            }
            app.begin();
            at_begin[which] = server.truth();
            continue;
        }
        if random.one_in(60) {
            app.cancel();
            continue;
        }
        let fail = random.one_in(25).then(|| match app.step.as_ref().unwrap() {
            FeedStep::Ask { .. } if random.one_in(4) => Failure::SignedOut,
            FeedStep::Ask { .. } => Failure::Unreachable,
            _ => Failure::Storage,
        });
        if matches!(app.step, Some(FeedStep::Ask { .. })) {
            at_head[which] = Some(server.truth());
        }
        if app.act(&mut server, &mut disk, fail) {
            let report = app.reports.last().unwrap();
            if report.failure != Some(Failure::SignedOut) {
                assert_eq!(app.heard, app.places(), "told something else than it holds");
            }
            if report.reached_head {
                // What is deleted stays deleted, so whatever other processes did meanwhile:
                let held = |places: &BTreeMap<String, Place>, id: &String| {
                    places.get(id).is_some_and(|place| place.standing.held())
                };
                let (places, now) = (app.places(), server.truth());
                for id in at_begin[which].keys().filter(|id| held(&now, id)) {
                    assert!(held(&places, id), "{id} was there all along and is said to be gone");
                }
                for id in places.keys().filter(|id| held(&places, id)) {
                    let was_gone = at_begin[which].contains_key(id) && !held(&at_begin[which], id);
                    assert!(!was_gone, "{id} was gone before this began and is said to be there");
                }
            }
            if alone && report.reached_head {
                // A row may have been cleared from disk before it was opened.
                let mut places = app.places();
                places.values_mut().for_each(|place| place.opened = place.standing.held());
                assert_eq!(Some(places), at_head[which], "not what the server had");
            }
        }
    }

    for app in &mut apps {
        app.cancel();
    }
    let truth = server.truth();
    for app in &mut apps {
        let report = app.sync(&mut server, &mut disk);
        assert!(report.reached_head && !report.partial, "{report:?}");
        assert_eq!(app.places(), truth);
        assert_eq!(app.heard, truth);
        for (id, place) in &truth {
            assert_eq!(app.open.contains_key(id), place.standing.held(), "{id}");
            let Some(open) = app.open.get(id) else {
                continue;
            };
            assert_eq!(open.change_seq, place.change_seq, "{id} is open as it was");
            // Its key is sealed under its folder's.
            let sealed_under = place.parent.as_ref().map(|id| (id.clone(), server.items[id].key_epoch));
            assert_eq!(open.under, sealed_under, "{id} is open under an old key");
        }
    }

    // The mirror holds what the server holds, and markers only where something is still under one.
    for (id, item) in server.items.iter().filter(|(_, item)| !item.purged) {
        let row = &disk.rows[id];
        assert_eq!(row.shape.change_seq, item.seq);
        assert!(row.body.as_ref().unwrap().contains(&item.name));
    }
    let mut fresh = App::new();
    let before = server.asked.len();
    let report = fresh.sync(&mut server, &mut disk);
    assert!(fresh.built() && report.reached_head);
    // It read this device before it asked the server anything.
    assert_eq!(fresh.reports.len(), 2, "{:?}", fresh.reports);
    assert_eq!(fresh.places(), truth);
    assert!(server.asked[before..].iter().all(|since| *since > 0), "a cold start asked for everything again");
    for (id, row) in &disk.rows {
        if row.shape.kind == RowKind::Gone {
            assert!(
                disk.rows.values().any(|other| other.shape.parent.as_ref() == Some(id)),
                "{id} marks nothing"
            );
        } else {
            assert!(truth.contains_key(id), "{id} is gone and still here");
        }
    }
}

#[test]
fn every_device_comes_to_what_the_server_has() {
    if let Ok(seed) = std::env::var("SEED") {
        return run(seed.parse().unwrap());
    }
    let seeds = std::env::var("SEEDS").map_or(1_000, |count| count.parse().unwrap());
    let mut file =
        std::env::var("TRACE").ok().map(|path| std::io::BufWriter::new(std::fs::File::create(path).unwrap()));
    for seed in 0..seeds {
        if let Some(file) = &mut file {
            trace::start();
            run(seed);
            writeln!(file, "run {seed}\n{}\nend", trace::take().join("\n")).unwrap();
            continue;
        }
        if let Err(panic) = std::panic::catch_unwind(|| run(seed)) {
            eprintln!("SEED={seed}");
            std::panic::resume_unwind(panic);
        }
    }
}
