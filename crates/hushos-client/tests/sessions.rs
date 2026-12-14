//! What the shared scenarios can't state: a mirror that lost a row, a start
//! with no network, replies that aren't pages, and an app that answers wrongly.

mod common;

use common::{read_first, App, Disk, Opened, Server, WORKSPACE};
use hushos_client::{
    Failure, Feed, FeedAnswer, FeedError, FeedStep, MirrorState, OpenRow, RowKind, Standing,
};

fn drive(page: usize) -> Server {
    let mut server = Server::new(page);
    server.add("root", None, true);
    server.add("docs", Some("root"), true);
    server.add("letter", Some("docs"), false);
    server.add("notes", Some("root"), false);
    server
}

fn ids(app: &App) -> Vec<String> {
    app.live().into_iter().collect()
}

/// A new process's first session over a whole mirror: the device's rows, and nothing asked of the server.
fn read_device(app: &mut App, server: &mut Server, disk: &mut Disk) {
    let asked = server.asked.len();
    app.begin();
    while !app.act(server, disk, None) {}
    assert!(read_first(app.reports.last().unwrap()), "{:?}", app.reports);
    assert_eq!(server.asked.len(), asked, "asked the server before the device");
}

#[test]
fn a_mirror_that_lost_a_folder_is_filled_again_once() {
    let mut server = drive(2);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    disk.rows.remove("docs");

    let mut app = App::new();
    let asked = server.asked.len();
    app.sync(&mut server, &mut disk);
    assert_eq!(ids(&app), ["docs", "letter", "notes"]);
    assert_eq!(server.asked[asked..].iter().filter(|since| **since == 0).count(), 1);
}

#[test]
fn a_lost_folder_comes_back_after_a_start_with_no_network_too() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    disk.rows.remove("docs");

    let mut app = App::new();
    assert!(app.sync_cut_off(&mut server, &mut disk, 0).partial);
    assert_eq!(ids(&app), ["notes"]);
    // Nothing changed on the server, so no change brings it to light.
    app.sync(&mut server, &mut disk);
    assert_eq!(ids(&app), ["docs", "letter", "notes"]);
}

#[test]
fn a_device_that_first_started_offline_never_writes_over_a_mirror_that_fell_behind() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync_cut_off(&mut server, &mut disk, 0);
    App::new().sync(&mut server, &mut disk);
    // Deleted and forgotten by the server before either of them asks again.
    server.purge("notes");
    server.add("more", Some("docs"), false);
    server.expire();

    app.sync(&mut server, &mut disk);
    assert_eq!(ids(&app), ["docs", "letter", "more"]);
    assert!(!disk.rows.contains_key("notes"));
}

#[test]
fn a_row_older_on_disk_than_the_tree_is_not_taken_for_the_one_it_waits_for() {
    // `docs` gets a new key and then a new name. One process hears of the key, while the mirror
    // is moved past it by another that will only get the row with its name.
    let mut server = drive(1);
    let mut disk = Disk::default();
    let mut app = App::new();
    let mut other = App::new();
    app.sync(&mut server, &mut disk);
    other.sync(&mut server, &mut disk);

    server.rekey("docs");
    app.begin();
    while !matches!(app.step, Some(FeedStep::Commit { .. })) {
        app.act(&mut server, &mut disk, None);
    }
    server.add("more", Some("root"), false);
    server.rename("docs", "papers");
    other.sync_cut_off(&mut server, &mut disk, 1);
    while !app.act(&mut server, &mut disk, None) {}

    app.sync(&mut server, &mut disk);
    assert_eq!(app.open["letter"].under, Some(("docs".to_owned(), 2)));
}

#[test]
fn a_page_that_lost_to_another_process_is_asked_for_again() {
    // It has the letter moved out and its folder deleted. Then the letter is renamed, and another
    // process keeps the deletion and not yet the letter. Neither has the move.
    let mut server = drive(500);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    server.relocate("letter", "root");
    server.purge("docs");
    let mut app = App::new();
    read_device(&mut app, &mut server, &mut disk);
    app.begin();
    while !matches!(app.step, Some(FeedStep::Commit { .. })) {
        app.act(&mut server, &mut disk, None);
    }
    server.rename("letter", "my letter");
    server.page = 1;
    App::new().sync_cut_off(&mut server, &mut disk, 1);
    while !app.act(&mut server, &mut disk, None) {}

    assert!(app.reports[1].reached_head);
    assert_eq!(ids(&app), ["letter", "notes"]);
}

#[test]
fn a_tree_with_a_folder_missing_is_partial_until_it_is_put_right() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    disk.rows.remove("docs");
    let mut app = App::new();
    // The network goes after the end of the feed was reached, and before the mirror is filled.
    assert!(app.sync_cut_off(&mut server, &mut disk, 1).partial);
    assert!(!app.sync(&mut server, &mut disk).partial);
    assert_eq!(ids(&app), ["docs", "letter", "notes"]);
}

#[test]
fn a_folder_is_still_put_right_when_another_process_writes_first() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    let mut other = App::new();
    other.sync(&mut server, &mut disk);
    disk.rows.remove("docs");
    let mut app = App::new();
    read_device(&mut app, &mut server, &mut disk);
    assert!(app.reports[0].partial, "a folder is missing");
    app.begin();
    while !matches!(&app.step, Some(FeedStep::Commit { batch }) if batch.clear) {
        assert!(!app.act(&mut server, &mut disk, None));
    }
    server.rename("notes", "my notes");
    other.sync(&mut server, &mut disk);
    while !app.act(&mut server, &mut disk, None) {}
    assert_eq!(ids(&app), ["docs", "letter", "notes"]);
}

#[test]
fn a_folder_that_opens_at_last_tells_of_what_is_inside() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.begin();
    while !matches!(app.step, Some(FeedStep::Open { .. })) {
        app.act(&mut server, &mut disk, None);
    }
    let failed = vec!["docs".to_owned(), "letter".to_owned()];
    app.feed.answer(FeedAnswer::Opened { failed }).unwrap();
    app.open.insert("root".to_owned(), Opened { change_seq: 1, key_epoch: 1, under: None });
    app.heard = app.places();
    assert!(!app.feed.place("letter").unwrap().opened);

    // Its envelope is put right. The letter didn't change, and can be read for the first time.
    server.rename("docs", "docs");
    let folders = app.sync(&mut server, &mut disk).folders();
    assert!(folders.contains("docs"), "{folders:?}");
}

#[test]
fn half_a_sync_on_disk_is_shown_only_for_want_of_a_network() {
    let mut server = drive(1);
    let mut disk = Disk::default();
    App::new().sync_cut_off(&mut server, &mut disk, 2);
    let mut app = App::new();
    app.begin();
    app.act(&mut server, &mut disk, None);
    let step = app.feed.answer(FeedAnswer::Page("<!doctype html>".to_owned())).unwrap();
    assert_eq!(step, FeedStep::ReadRows);
    let answer = FeedAnswer::Rows { state: disk.state, rows: disk.shapes() };
    let FeedStep::Finished { report } = app.feed.answer(answer).unwrap() else {
        panic!("it goes on to open them");
    };
    assert!(report.partial && !report.built);
}

#[test]
fn a_workspace_id_in_capitals_is_the_same_workspace() {
    let mut feed = Feed::new(&WORKSPACE.to_uppercase());
    let mut server = drive(500);
    feed.begin().unwrap();
    feed.answer(FeedAnswer::State(MirrorState::default())).unwrap();
    let FeedStep::Commit { batch } = feed.answer(FeedAnswer::Page(server.changes(0, 500))).unwrap() else {
        panic!("nothing to keep");
    };
    assert_eq!(batch.puts.len(), 4);
}

#[test]
fn a_server_that_refuses_is_not_one_out_of_reach() {
    // Half a sync on disk, which out of reach would be shown: it is read only once the server was asked.
    let mut server = drive(1);
    let mut disk = Disk::default();
    App::new().sync_cut_off(&mut server, &mut disk, 2);
    let mut app = App::new();
    app.begin();
    app.act(&mut server, &mut disk, None);
    assert!(matches!(app.step, Some(FeedStep::Ask { .. })));
    assert!(app.act(&mut server, &mut disk, Some(Failure::Refused)));
    assert!(app.reports[0].partial && app.open.is_empty());

    // Nor is what a session before it was about to open.
    let mut server = drive(500);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    let mut app = App::new();
    app.begin();
    while !matches!(app.step, Some(FeedStep::Open { .. })) {
        app.act(&mut server, &mut disk, None);
    }
    app.cancel();
    app.begin();
    app.act(&mut server, &mut disk, None);
    assert!(app.act(&mut server, &mut disk, Some(Failure::Refused)));
    assert!(app.open.is_empty());
    // What it has to tell is still owed.
    assert!(app.sync(&mut server, &mut disk).built);
}

#[test]
fn what_names_a_file_as_its_folder_is_never_listed() {
    let mut server = drive(500);
    server.add("lost", Some("notes"), false);
    let mut app = App::new();
    app.sync(&mut server, &mut Disk::default());
    assert_eq!(app.feed.place("lost").unwrap().standing, Standing::Waiting);
    assert_eq!(ids(&app), ["docs", "letter", "notes"]);
}

#[test]
fn a_mirror_deleted_under_a_running_app_is_filled_again() {
    // Made anew, it starts at the first generation again, as this one did.
    let mut server = drive(500);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    disk = Disk::default();
    server.add("more", Some("docs"), false);
    app.sync(&mut server, &mut disk);
    assert_eq!(disk.rows.keys().collect::<Vec<_>>(), ["docs", "letter", "more", "notes", "root"]);
    assert_eq!(ids(&app), ["docs", "letter", "more", "notes"]);
}

#[test]
fn a_row_the_server_has_under_nothing_is_never_listed_and_never_asked_for_twice() {
    let mut server = drive(2);
    server.items.remove("docs");
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    assert_eq!(ids(&app), ["notes"]);
    assert_eq!(app.feed.place("letter").unwrap().standing, Standing::Waiting);
    assert!(!app.open.contains_key("letter"));

    let asked = server.asked.len();
    server.add("more", Some("root"), false);
    server.rename("letter", "letter again");
    app.sync(&mut server, &mut disk);
    assert_eq!(ids(&app), ["more", "notes"]);
    assert!(!server.asked[asked..].contains(&0));
}

#[test]
fn with_no_network_a_start_lists_what_is_on_disk() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    server.add("new", Some("docs"), false);

    let mut app = App::new();
    let report = app.sync_cut_off(&mut server, &mut disk, 0);
    assert!(app.built() && !report.reached_head && !report.partial);
    assert_eq!(report.failure, Some(Failure::Unreachable));
    assert_eq!(ids(&app), ["docs", "letter", "notes"]);
    assert!(app.open.contains_key("letter"));

    let report = app.sync(&mut server, &mut disk);
    let changed: Vec<&str> = report.changes.iter().map(|change| change.id.as_str()).collect();
    assert_eq!(changed, ["new"]);
}

#[test]
fn a_first_fill_cut_off_says_it_is_partial_until_it_is_whole() {
    let mut server = drive(1);
    let mut disk = Disk::default();
    let mut app = App::new();
    assert!(app.sync_cut_off(&mut server, &mut disk, 2).partial);
    assert_eq!(ids(&app), ["docs"]);
    // Another start on that disk is told the same.
    assert!(App::new().sync_cut_off(&mut server, &mut disk, 0).partial);

    let report = app.sync(&mut server, &mut disk);
    assert!(!report.partial && report.reached_head);
    assert_eq!(ids(&app), ["docs", "letter", "notes"]);
    assert_eq!(server.asked, [0, 1, 2, 3], "it carried on where it was cut off");
}

#[test]
fn a_device_that_was_never_filled_says_so() {
    let report = App::new().sync_cut_off(&mut drive(1), &mut Disk::default(), 0);
    assert!(report.built && report.partial);
}

#[test]
fn a_mirror_left_halfway_through_a_sync_says_so_to_whoever_reads_it_next() {
    // The deletion is on disk, and the move that saved what was inside isn't.
    let mut server = drive(1);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    server.add("keep", Some("docs"), true);
    server.relocate("letter", "keep");
    app.sync(&mut server, &mut disk);
    server.relocate("keep", "root");
    server.purge("docs");
    server.rename("keep", "kept");
    app.sync_cut_off(&mut server, &mut disk, 1);

    let mut other = App::new();
    assert!(other.sync_cut_off(&mut server, &mut disk, 0).partial);
    assert!(!other.sync(&mut server, &mut disk).partial);
    assert_eq!(ids(&other), ["keep", "letter", "notes"]);
    assert!(!App::new().sync_cut_off(&mut server, &mut disk, 0).partial);
}

#[test]
fn a_first_fill_gets_there_however_often_it_is_cut_off() {
    // Phones suspend the app after seconds. Every page of it is below a dropped tombstone.
    let mut server = drive(1);
    for n in 0..10 {
        server.add(&format!("file-{n}"), Some("docs"), false);
    }
    server.add("gone", Some("docs"), false);
    server.purge("gone");
    server.add("last", Some("docs"), false);
    server.expire();
    // The app may be gone each time, or have been there all along.
    for same in [false, true] {
        let mut disk = Disk::default();
        let mut app = App::new();
        server.asked.clear();
        while !app.sync_cut_off(&mut server, &mut disk, 2).reached_head {
            assert!(server.asked.len() < 40, "it started over each time: {:?}", server.asked);
            if !same {
                app = App::new();
            }
        }
        assert_eq!(server.asked.iter().filter(|since| **since == 0).count(), 1);
    }
}

#[test]
fn a_first_fill_cut_off_starts_over_once_a_deletion_made_since_was_dropped() {
    // What it already had was deleted after the fill began, and the deletion forgotten, however
    // soon after by any clock: its tombstone will never come.
    let mut server = drive(1);
    let mut disk = Disk::default();
    App::new().sync_cut_off(&mut server, &mut disk, 3);
    server.purge("letter");
    server.add("more", Some("root"), false);
    server.expire();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    assert_eq!(ids(&app), ["docs", "more", "notes"]);
}

#[test]
fn signing_out_while_markers_are_dropped_opens_nothing_more() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    for (failure, opens) in [(Failure::SignedOut, false), (Failure::Storage, true)] {
        let id = format!("{failure:?}");
        server.add(&id, Some("root"), true);
        app.sync(&mut server, &mut disk);
        server.purge(&id);
        server.rename("notes", &id);
        app.begin();
        while !matches!(&app.step, Some(FeedStep::Commit { batch }) if !batch.deletes.is_empty()) {
            assert!(!app.act(&mut server, &mut disk, None));
        }
        let over = app.act(&mut server, &mut disk, Some(failure));
        assert_eq!(!over, opens);
        if opens {
            assert!(app.act(&mut server, &mut disk, None));
        }
        assert_eq!(app.reports.last().unwrap().failure, Some(failure));
        // Still there for the next one to drop.
        assert!(disk.rows.contains_key(&id));
        app.sync(&mut server, &mut disk);
        assert!(!disk.rows.contains_key(&id));
    }
}

#[test]
fn nothing_changes_until_the_end_of_the_feed() {
    // Finder deletes what it is told is gone. A folder moved out of a deleted one, with its move
    // on a later page, must not be reported gone in between.
    let mut server = drive(1);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    server.add("keep", Some("docs"), true);
    server.relocate("letter", "keep");
    app.sync(&mut server, &mut disk);

    server.relocate("keep", "root");
    server.purge("docs");
    server.rename("keep", "kept");
    let asked = server.asked.len();
    let report = app.sync_cut_off(&mut server, &mut disk, 1);
    assert_eq!(report.changes, []);
    assert_eq!(ids(&app), ["docs", "keep", "letter", "notes"]);

    let report = app.sync(&mut server, &mut disk);
    assert!(report.changes.iter().all(|change| change.id != "letter"));
    assert_eq!(ids(&app), ["keep", "letter", "notes"]);
    let asked = &server.asked[asked..];
    assert!(asked.windows(2).all(|pair| pair[0] < pair[1]), "a page was asked for twice: {asked:?}");
}

#[test]
fn a_first_fill_is_not_started_over_by_its_own_later_pages() {
    // Those below the tombstones the server has dropped say `resync`, every one.
    let mut server = drive(1);
    server.purge("letter");
    server.add("more", Some("docs"), false);
    server.expire();
    App::new().sync(&mut server, &mut Disk::default());
    assert_eq!(server.asked.iter().filter(|since| **since == 0).count(), 1);
}

#[test]
fn a_first_fill_cut_off_carries_on_past_deletions_dropped_before_it_began() {
    // Dropped before the fill's first page: nothing it holds can have been one of them.
    let mut server = drive(1);
    server.purge("notes");
    server.expire();
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync_cut_off(&mut server, &mut disk, 2);
    assert!(disk.state.filling_from.is_some());
    App::new().sync(&mut server, &mut disk);
    assert_eq!(server.asked.iter().filter(|since| **since == 0).count(), 1);
    assert!(!disk.rows.contains_key("notes"));
    assert!(disk.state.whole && disk.state.filling_from.is_none());
}

#[test]
fn a_deleted_folder_tells_of_every_folder_below_it() {
    // Files and Finder may be showing one of them.
    let mut server = drive(500);
    server.add("inner", Some("docs"), true);
    server.add("deep", Some("inner"), false);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    assert_eq!(app.feed.children("inner"), Some(vec!["deep".to_owned()]));

    server.trash("inner");
    server.purge("docs");
    let folders = app.sync(&mut server, &mut disk).folders();
    assert_eq!(folders.into_iter().collect::<Vec<_>>(), ["docs", "inner", "root"]);
    assert_eq!(app.feed.children("inner"), None);
    assert_eq!(app.feed.children("docs"), None);
    assert_eq!(app.feed.all(Standing::Trashed), [""; 0]);
}

#[test]
fn a_row_is_kept_byte_for_byte() {
    let node = r#"{ "id":"root", "workspaceId":"ws","parentId":null,"kind":"folder", "keyEpoch":1,"changeSeq":1,"trashedAt":null,"later": {"b":1.50,"a":[ ]} }"#;
    let page = format!(
        r#"{{"changes":[{{"kind":"node","changeSeq":1,"node":{node}}}],"nextCursor":1,"hasMore":false,"resync":false,"head":1,"droppedThrough":0}}"#
    );
    let mut feed = Feed::new(WORKSPACE);
    feed.begin().unwrap();
    feed.answer(FeedAnswer::State(MirrorState::default())).unwrap();
    let FeedStep::Commit { batch } = feed.answer(FeedAnswer::Page(page)).unwrap() else {
        panic!("nothing to keep");
    };
    assert_eq!(batch.puts[0].body.as_deref(), Some(node));
}

/// The first page of a first sync, answered with this.
fn first_page(body: &str) -> FeedStep {
    let mut feed = Feed::new(WORKSPACE);
    feed.begin().unwrap();
    feed.answer(FeedAnswer::State(MirrorState::default())).unwrap();
    feed.answer(FeedAnswer::Page(body.to_owned())).unwrap()
}

#[test]
fn a_reply_that_is_no_page_keeps_nothing() {
    let node = |seq: u64| {
        format!(
            r#"{{"kind":"node","changeSeq":{seq},"node":{{"id":"x","workspaceId":"ws","parentId":"root","kind":"file","keyEpoch":1,"trashedAt":null,"changeSeq":{seq}}}}}"#
        )
    };
    // As the server sends it: the last page ends where the server is.
    let marked = |changes: &str, next: u64, more: bool, resync: bool, head: u64, dropped: u64| {
        format!(
            r#"{{"changes":[{changes}],"nextCursor":{next},"hasMore":{more},"resync":{resync},"head":{head},"droppedThrough":{dropped}}}"#
        )
    };
    let page = |changes: &str, next: u64, more: bool| {
        marked(changes, next, more, false, if more { 9 } else { next }, 0)
    };
    assert!(matches!(first_page(&page(&node(1), 1, false)), FeedStep::Commit { .. }));
    for body in [
        // A sign-in page, half a reply, and one that isn't a feed's.
        "<!doctype html>".to_owned(),
        page(&node(1), 1, false)[..60].to_owned(),
        "{}".to_owned(),
        // More to come, and nowhere to go on from: asked for again for ever.
        page("", 0, true),
        // A change the cursor would skip, and one that belongs to an earlier page.
        page(&node(9), 3, false),
        page(&node(0), 3, false),
        // Changes left out between the last one here and where the next page starts.
        page(&node(1), 3, true),
        // A body from after the change it came for.
        page(&node(1).replace(r#""changeSeq":1}}"#, r#""changeSeq":2}}"#), 2, false),
        // A row that leaves out where it is, or whether it is in the trash.
        page(&node(1).replace(r#""parentId":"root","#, ""), 1, false),
        page(&node(1).replace(r#","trashedAt":null"#, ""), 1, false),
        // A change that names nothing.
        page(r#"{"kind":"node","changeSeq":1}"#, 1, false),
        page(r#"{"kind":"tombstone","changeSeq":1}"#, 1, false),
        // The last page, ending short of where the server says it is: the mirror would be called
        // whole without what comes after.
        marked(&node(1), 1, false, false, 9, 0),
        // Past where the server is, or deletions dropped that it hasn't made.
        marked(&node(1), 1, true, false, 0, 0),
        marked(&node(1), 1, false, false, 1, 2),
        // More to come, after the last change there is.
        marked(&node(1), 1, true, false, 1, 0),
        // Half of where the feed stands: no older server's reply.
        page(&node(1), 1, false).replace(r#","droppedThrough":0"#, ""),
        // `resync` against how far deletions were dropped: from 0 it is never said.
        marked(&node(1), 1, false, true, 1, 0),
    ] {
        assert_eq!(first_page(&body), FeedStep::ReadRows, "{body}");
    }
}

#[test]
fn a_server_from_before_pages_said_where_the_feed_stands_is_told_apart() {
    // Not a broken reply: the app can say the server needs updating. Nothing is kept meanwhile.
    let mut feed = Feed::new(WORKSPACE);
    feed.begin().unwrap();
    feed.answer(FeedAnswer::State(MirrorState::default())).unwrap();
    let old = r#"{"changes":[],"nextCursor":0,"hasMore":false,"resync":false}"#;
    assert_eq!(feed.answer(FeedAnswer::Page(old.to_owned())).unwrap(), FeedStep::ReadRows);
    let rows = FeedAnswer::Rows { state: MirrorState::default(), rows: Vec::new() };
    let FeedStep::Finished { report } = feed.answer(rows).unwrap() else {
        panic!("nothing to open");
    };
    assert_eq!(report.failure, Some(Failure::Outdated));
}

#[test]
fn another_workspaces_row_never_replaces_one_of_this_ones() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    app.begin();
    app.act(&mut server, &mut disk, None);
    let page = r#"{"changes":[{"kind":"node","changeSeq":9,"node":{"id":"letter","workspaceId":"theirs","parentId":"theirs-root","kind":"file","keyEpoch":1,"trashedAt":null,"changeSeq":9}}],"nextCursor":9,"hasMore":false,"resync":false,"head":9,"droppedThrough":0}"#;
    let FeedStep::Commit { batch } = app.feed.answer(FeedAnswer::Page(page.to_owned())).unwrap() else {
        panic!("the cursor moves on");
    };
    assert_eq!(batch.puts, []);
    assert_eq!(batch.deletes, [""; 0]);
    app.feed.answer(disk.commit(&batch)).unwrap();
    assert_eq!(app.feed.place("letter").unwrap().parent.as_deref(), Some("docs"));
}

#[test]
fn signing_out_opens_nothing_more() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    let mut app = App::new();
    app.begin();
    assert!(!app.act(&mut server, &mut disk, None));
    assert!(app.act(&mut server, &mut disk, Some(Failure::SignedOut)));
    assert_eq!(app.reports[0].failure, Some(Failure::SignedOut));
    assert!(app.open.is_empty());
}

#[test]
fn a_mirror_someone_keeps_clearing_ends_the_session() {
    until_crowded(|step| matches!(step, FeedStep::Commit { .. }));
    until_crowded(|step| matches!(step, FeedStep::ReadRows));
    until_crowded(|step| matches!(step, FeedStep::Commit { batch } if batch.expect.cursor > 0));
}

fn until_crowded(clears: impl Fn(&FeedStep) -> bool) {
    let mut server = drive(1);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.begin();
    for _ in 0..1_000 {
        if clears(app.step.as_ref().unwrap()) {
            disk.clear();
        }
        if app.act(&mut server, &mut disk, None) {
            assert_eq!(app.reports[0].failure, Some(Failure::Crowded));
            return;
        }
    }
    panic!("a session that never ends");
}

#[test]
fn a_caller_that_takes_no_turns_is_told() {
    let mut feed = Feed::new(WORKSPACE);
    assert_eq!(feed.answer(FeedAnswer::Committed), Err(FeedError::Idle));
    feed.begin().unwrap();
    assert_eq!(feed.begin(), Err(FeedError::Busy));
    // The step given still stands after an answer to another.
    assert_eq!(feed.answer(FeedAnswer::Committed), Err(FeedError::Unexpected));
    assert!(matches!(
        feed.answer(FeedAnswer::State(MirrorState::default())),
        Ok(FeedStep::Ask { since: 0, .. })
    ));
}

#[test]
fn deleting_files_leaves_nothing_behind_on_disk() {
    let mut server = drive(500);
    let mut disk = Disk::default();
    let mut app = App::new();
    app.sync(&mut server, &mut disk);
    server.purge("docs");
    app.sync(&mut server, &mut disk);
    assert_eq!(disk.rows["docs"].shape.kind, RowKind::Gone);
    server.sweep();
    server.purge("notes");
    app.sync(&mut server, &mut disk);
    assert_eq!(disk.rows.keys().collect::<Vec<_>>(), ["root"]);
}

/// Every step of one session, with what each Open step handed.
fn steps(app: &mut App, server: &mut Server, disk: &mut Disk) -> (Vec<&'static str>, Vec<Vec<String>>) {
    let mut names = Vec::new();
    let mut opens = Vec::new();
    app.begin();
    loop {
        let step = app.step.as_ref().unwrap();
        names.push(match step {
            FeedStep::ReadState => "state",
            FeedStep::Ask { .. } => "ask",
            FeedStep::Commit { .. } => "commit",
            FeedStep::ReadRows => "rows",
            FeedStep::Open { rows } => {
                opens.push(rows.iter().map(|row: &OpenRow| row.id.clone()).collect());
                "open"
            }
            FeedStep::Finished { .. } => unreachable!(),
        });
        if app.act(server, disk, None) {
            return (names, opens);
        }
    }
}

#[test]
fn a_new_process_lists_what_is_on_disk_before_it_asks_the_server() {
    // What changed on the server meanwhile comes with the next session, against what was shown.
    let mut server = drive(500);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    server.add("new", Some("docs"), false);
    server.purge("notes");

    let mut app = App::new();
    let asked = server.asked.len();
    let (names, _) = steps(&mut app, &mut server, &mut disk);
    assert_eq!(names, ["state", "rows", "open"]);
    assert_eq!(server.asked.len(), asked);
    let report = &app.reports[0];
    assert!(report.built && !report.reached_head && !report.partial && report.failure.is_none());
    assert!(app.feed.whole());
    assert_eq!(ids(&app), ["docs", "letter", "notes"]);
    assert!(app.open.contains_key("letter"));

    // The server is asked from where the disk stands, and the item deleted there goes.
    let report = app.sync(&mut server, &mut disk);
    assert!(report.reached_head && !report.built);
    assert_eq!(server.asked[asked..], [4]);
    let changed: Vec<&str> = report.changes.iter().map(|change| change.id.as_str()).collect();
    assert_eq!(changed, ["new", "notes"]);
    assert_eq!(ids(&app), ["docs", "letter", "new"]);
}

#[test]
fn a_mirror_left_halfway_while_it_was_read_is_brought_to_the_end_first() {
    // Read whole, and another process is cut off mid-sync before the rows are: those are never shown as the tree.
    let mut server = drive(1);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    server.add("new", Some("docs"), false);
    server.rename("notes", "my notes");
    let mut app = App::new();
    app.begin();
    app.act(&mut server, &mut disk, None);
    assert_eq!(app.step, Some(FeedStep::ReadRows));
    App::new().sync_cut_off(&mut server, &mut disk, 1);
    assert!(!disk.state.whole);
    app.act(&mut server, &mut disk, None);
    assert!(matches!(app.step, Some(FeedStep::Ask { .. })), "{:?}", app.step);
    while !app.act(&mut server, &mut disk, None) {}
    let report = &app.reports[0];
    assert!(report.built && report.reached_head && !report.partial);
    assert_eq!(ids(&app), ["docs", "letter", "new", "notes"]);
}

#[test]
fn a_device_never_filled_asks_the_server_first() {
    let mut server = drive(500);
    let mut app = App::new();
    let (names, _) = steps(&mut app, &mut server, &mut Disk::default());
    assert_eq!(names, ["state", "ask", "commit", "rows", "open"]);
    assert!(app.reports[0].reached_head);
}

/// root ─ docs ─ letter, inner ─ deep; root ─ photos ─ beach; root ─ notes
fn deeper() -> (Server, Disk) {
    let mut server = drive(500);
    server.add("inner", Some("docs"), true);
    server.add("deep", Some("inner"), false);
    server.add("photos", Some("root"), true);
    server.add("beach", Some("photos"), false);
    let mut disk = Disk::default();
    App::new().sync(&mut server, &mut disk);
    (server, disk)
}

#[test]
fn the_folder_on_screen_opens_first_and_the_rest_level_by_level() {
    let (mut server, mut disk) = deeper();
    let mut app = App::new();
    app.feed.open_at_most(2);
    app.feed.want("inner");
    let (_, opens) = steps(&mut app, &mut server, &mut disk);
    // The folders above it, it, and what it holds, alone.
    assert_eq!(opens[0], ["root", "docs", "inner", "deep"]);
    // Then the rest, a level at a time, at most two at once.
    assert_eq!(opens[1..], [vec!["notes", "photos"], vec!["beach", "letter"]]);
    assert_eq!(app.open.len(), 8);
}

#[test]
fn a_folder_wanted_while_rows_open_goes_ahead_of_what_is_left() {
    let (mut server, mut disk) = deeper();
    let mut app = App::new();
    app.feed.open_at_most(1);
    app.begin();
    while !matches!(app.step, Some(FeedStep::Open { .. })) {
        app.act(&mut server, &mut disk, None);
    }
    // Nothing wanted: the top, alone, as the batch allows.
    assert_eq!(
        app.step,
        Some(FeedStep::Open { rows: vec![OpenRow { id: "root".to_owned(), change_seq: 1 }] })
    );
    app.act(&mut server, &mut disk, None);
    app.feed.want("photos");
    let Some(FeedStep::Open { rows }) = &app.step else { panic!("{:?}", app.step) };
    // Already handed: the next step is the one asked for after the want.
    assert_eq!(rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), ["docs"]);
    app.act(&mut server, &mut disk, None);
    let Some(FeedStep::Open { rows }) = &app.step else { panic!("{:?}", app.step) };
    assert_eq!(rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), ["photos", "beach"]);
    while !app.act(&mut server, &mut disk, None) {}
    assert_eq!(app.open.len(), 8);
}

#[test]
fn recent_rows_open_with_the_folders_above_them_and_nothing_else_first() {
    let (mut server, mut disk) = deeper();
    let mut app = App::new();
    app.feed.want("photos");
    // Newer than the folder wanted before: first. Gone or unknown ids are passed over.
    app.feed.want_rows(vec!["deep".to_owned(), "notes".to_owned(), "nowhere".to_owned()]);
    let (_, opens) = steps(&mut app, &mut server, &mut disk);
    assert_eq!(opens[0], ["root", "docs", "inner", "deep", "notes", "photos", "beach"]);
    assert_eq!(opens[1..], [vec!["letter"]]);
}

#[test]
fn a_folder_wanted_whose_folder_did_not_open_is_tried_and_fails_with_it() {
    // A key that doesn't open above it: what is under it is handed after it, and doesn't open either.
    let (mut server, mut disk) = deeper();
    disk.rows.get_mut("docs").unwrap().body = None;
    let mut app = App::new();
    app.feed.want("inner");
    let (_, opens) = steps(&mut app, &mut server, &mut disk);
    assert_eq!(opens[0], ["root", "docs", "inner", "deep"]);
    assert!(!app.open.contains_key("deep") && !app.feed.place("inner").unwrap().opened);
    assert!(app.open.contains_key("beach"));
}
