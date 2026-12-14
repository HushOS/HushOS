//! A server, a mirror on disk and an app, all in memory, for the tests that
//! run whole sessions.
#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet};

use hushos_client::{
    Change, Failure, Feed, FeedAnswer, FeedStep, MirrorBatch, MirrorRow, MirrorState, OpenRow, Place,
    RowShape, Standing, SyncReport,
};

pub const WORKSPACE: &str = "ws";

/// What happened, a line each, for `proofs/Replay.lean` to do again and compare. Only while
/// `tests/random.rs` writes it down.
pub mod trace {
    use std::cell::{Cell, RefCell};

    use hushos_client::{Failure, FeedAnswer, FeedStep, MirrorState, RowKind, RowShape};

    thread_local! {
        static LINES: RefCell<Option<Vec<String>>> = const { RefCell::new(None) };
        static APPS: Cell<usize> = const { Cell::new(0) };
    }

    pub fn start() {
        LINES.set(Some(Vec::new()));
        APPS.set(0);
    }
    pub fn take() -> Vec<String> {
        LINES.take().unwrap_or_default()
    }
    pub fn on() -> bool {
        LINES.with_borrow(Option::is_some)
    }
    pub fn line(text: impl FnOnce() -> String) {
        LINES.with_borrow_mut(|lines| {
            if let Some(lines) = lines {
                lines.push(text());
            }
        });
    }
    pub fn next_app() -> usize {
        APPS.replace(APPS.get() + 1)
    }

    /// `root` is 0, and `n7` is 7.
    pub fn id(id: &str) -> &str {
        id.strip_prefix('n').unwrap_or("0")
    }
    fn parent(parent: Option<&str>) -> &str {
        parent.map_or("-", id)
    }
    pub fn state(state: &MirrorState) -> String {
        let filling = state.filling_from.map_or("-".to_owned(), |at| at.to_string());
        format!("{} {} {} {filling}", state.generation, state.cursor, u8::from(state.whole))
    }
    /// One row, without spaces: id, folder, kind, change, trash, key.
    pub fn row(row: &RowShape) -> String {
        let kind = match row.kind {
            RowKind::Folder => 'd',
            RowKind::File => 'f',
            RowKind::Gone => 'g',
        };
        let (id, parent) = (id(&row.id), parent(row.parent.as_deref()));
        format!("{id},{parent},{kind},{},{},{}", row.change_seq, u8::from(row.trashed), row.key_epoch)
    }
    fn rows<'a>(of: impl Iterator<Item = &'a RowShape>) -> String {
        of.map(|shape| format!(" {}", row(shape))).collect()
    }
    fn failure(of: Failure) -> String {
        format!("{of:?}")
    }

    /// A page as the server sent it.
    fn page(body: &str) -> String {
        let body: serde_json::Value = serde_json::from_str(body).unwrap();
        let flag = |name: &str| u8::from(body[name].as_bool().unwrap());
        let mut text = format!(
            "{} {} {} {} {}",
            body["nextCursor"],
            flag("hasMore"),
            flag("resync"),
            body["head"],
            body["droppedThrough"],
        );
        for change in body["changes"].as_array().unwrap() {
            let seq = &change["changeSeq"];
            if change["kind"] == "tombstone" {
                text += &format!(" {},{seq}", id(change["nodeId"].as_str().unwrap()));
                continue;
            }
            let node = &change["node"];
            text += &format!(
                " {},{},{},{seq},{},{}",
                id(node["id"].as_str().unwrap()),
                parent(node["parentId"].as_str()),
                if node["kind"] == "folder" { 'd' } else { 'f' },
                u8::from(!node["trashedAt"].is_null()),
                node["keyEpoch"],
            );
        }
        text
    }

    pub fn answer(app: usize, step: &FeedStep, answer: &FeedAnswer) {
        line(|| match answer {
            FeedAnswer::State(at) => format!("state {app} {}", state(at)),
            FeedAnswer::Page(body) => {
                let FeedStep::Ask { since, .. } = step else { unreachable!() };
                format!("page {app} {since} {}", page(body))
            }
            FeedAnswer::Committed => format!("committed {app}"),
            FeedAnswer::Moved => format!("moved {app}"),
            FeedAnswer::Rows { state: at, rows: held } => {
                format!("rows {app} {}{}", state(at), rows(held.iter()))
            }
            FeedAnswer::Opened { .. } => format!("opened {app}"),
            FeedAnswer::Failed(why) => format!("failed {app} {}", failure(*why)),
        });
    }

    pub fn step(app: usize, step: &FeedStep) {
        line(|| match step {
            FeedStep::ReadState => format!("> {app} readState"),
            FeedStep::Ask { since, limit } => format!("> {app} ask {since} {limit}"),
            FeedStep::Commit { batch } => {
                let gone: String = batch.deletes.iter().map(|gone| format!(" {}", id(gone))).collect();
                format!(
                    "> {app} commit {} {} {}{}{gone}",
                    u8::from(batch.clear),
                    state(&batch.expect),
                    state(&batch.next),
                    rows(batch.puts.iter().map(|put| &put.shape)),
                )
            }
            FeedStep::ReadRows => format!("> {app} readRows"),
            FeedStep::Open { .. } => format!("> {app} open"),
            FeedStep::Finished { report } => format!(
                "> {app} finished {} {} {}",
                u8::from(report.reached_head),
                u8::from(report.partial),
                report.failure.map_or("-".to_owned(), failure),
            ),
        });
    }
}

#[derive(Clone, Debug)]
pub struct Item {
    pub parent: Option<String>,
    pub folder: bool,
    pub trashed: bool,
    pub purged: bool,
    pub key_epoch: u64,
    pub name: String,
    pub seq: u64,
}

/// The server's side of the feed, as `listChanges` serves it: each item once,
/// at its latest change.
#[derive(Clone, Debug)]
pub struct Server {
    pub items: BTreeMap<String, Item>,
    pub seq: u64,
    pub dropped: u64,
    /// The most changes it sends at once, whatever was asked for.
    pub page: usize,
    pub asked: Vec<u64>,
}

impl Server {
    pub fn new(page: usize) -> Server {
        Server { items: BTreeMap::new(), seq: 0, dropped: 0, page, asked: Vec::new() }
    }

    fn touch(&mut self, id: &str) -> &mut Item {
        self.seq += 1;
        let seq = self.seq;
        let item = self.items.get_mut(id).expect("no such item");
        item.seq = seq;
        item
    }

    /// The item as it is now, for the trace.
    fn noted(&self, id: &str) {
        let item = &self.items[id];
        trace::line(|| {
            let (folder, parent) = (if item.folder { 'd' } else { 'f' }, item.parent.as_deref());
            let (trashed, purged) = (u8::from(item.trashed), u8::from(item.purged));
            format!(
                "item {} {} {folder} {} {trashed} {} {purged}",
                trace::id(id),
                parent.map_or("-", trace::id),
                item.seq,
                item.key_epoch,
            )
        });
    }

    pub fn add(&mut self, id: &str, parent: Option<&str>, folder: bool) {
        self.seq += 1;
        let item = Item {
            parent: parent.map(str::to_owned),
            folder,
            trashed: false,
            purged: false,
            key_epoch: 1,
            name: id.to_owned(),
            seq: self.seq,
        };
        assert!(self.items.insert(id.to_owned(), item).is_none());
        self.noted(id);
    }

    pub fn trash(&mut self, id: &str) {
        self.touch(id).trashed = true;
        self.noted(id);
    }
    pub fn restore(&mut self, id: &str) {
        self.touch(id).trashed = false;
        self.noted(id);
    }
    pub fn rename(&mut self, id: &str, name: &str) {
        self.touch(id).name = name.to_owned();
        self.noted(id);
    }
    pub fn rekey(&mut self, id: &str) {
        self.touch(id).key_epoch += 1;
        self.noted(id);
    }
    pub fn relocate(&mut self, id: &str, to: &str) {
        self.touch(id).parent = Some(to.to_owned());
        self.noted(id);
    }
    /// Delete forever: the item alone. What was inside waits for the job.
    pub fn purge(&mut self, id: &str) {
        self.touch(id).purged = true;
        self.noted(id);
    }
    /// The job: everything left in something deleted for good, deepest last.
    pub fn sweep(&mut self) {
        loop {
            let next = self.items.iter().find(|(_, item)| {
                !item.purged
                    && item
                        .parent
                        .as_ref()
                        .is_some_and(|parent| self.items.get(parent).is_none_or(|p| p.purged))
            });
            let Some(id) = next.map(|(id, _)| id.clone()) else {
                return;
            };
            self.purge(&id);
        }
    }
    /// Every tombstone nothing is under any more is dropped, as if all were
    /// old enough, and older cursors have to start over. No device keeps time:
    /// that a deletion stays a while matters to no rule of the feed.
    pub fn expire(&mut self) {
        let old: Vec<String> = self
            .items
            .iter()
            .filter(|(id, item)| {
                item.purged
                    && !self.items.values().any(|other| !other.purged && other.parent.as_ref() == Some(*id))
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in old {
            let item = self.items.remove(&id).unwrap();
            self.dropped = self.dropped.max(item.seq);
            trace::line(|| format!("expired {}", trace::id(&id)));
        }
    }

    /// What `GET changes` answers.
    pub fn changes(&mut self, since: u64, limit: u32) -> String {
        self.asked.push(since);
        let mut rows: Vec<(&String, &Item)> =
            self.items.iter().filter(|(_, item)| item.seq > since).collect();
        rows.sort_by_key(|(_, item)| item.seq);
        let size = self.page.min(limit as usize);
        let more = rows.len() > size;
        rows.truncate(size);
        // The last page ends at the newest change there ever was, also one no longer in the feed.
        let next = if more { rows[size - 1].1.seq } else { self.seq };
        let changes: Vec<serde_json::Value> = rows
            .iter()
            .map(|(id, item)| {
                if item.purged {
                    return serde_json::json!({
                        "kind": "tombstone", "changeSeq": item.seq, "nodeId": id, "parentId": item.parent,
                    });
                }
                serde_json::json!({ "kind": "node", "changeSeq": item.seq, "node": {
                    "id": id, "workspaceId": WORKSPACE, "parentId": item.parent,
                    "kind": if item.folder { "folder" } else { "file" },
                    "keyEpoch": item.key_epoch, "metadataEnvelope": item.name,
                    "trashedAt": item.trashed.then_some("2026-12-02T00:00:00.000Z"),
                    "changeSeq": item.seq,
                } })
            })
            .collect();
        serde_json::json!({
            "changes": changes, "nextCursor": next, "hasMore": more,
            "resync": since > 0 && since < self.dropped,
            "head": self.seq, "droppedThrough": self.dropped,
        })
        .to_string()
    }

    /// What every device should come to: where each item stands, and at which change.
    pub fn truth(&self) -> BTreeMap<String, Place> {
        let standing = |id: &String| {
            let mut at = id;
            let mut above = false;
            loop {
                let Some(item) = self.items.get(at) else {
                    return Standing::Waiting;
                };
                if item.purged {
                    return Standing::Gone;
                }
                above |= item.trashed && at != id;
                match &item.parent {
                    Some(parent) => at = parent,
                    None if self.items[id].trashed => return Standing::Trashed,
                    None if above => return Standing::InTrash,
                    None => return Standing::Live,
                }
            }
        };
        self.items
            .iter()
            .filter(|(_, item)| !item.purged)
            .map(|(id, item)| {
                let standing = standing(id);
                let (parent, opened) = (item.parent.clone(), standing.held());
                let place = Place { parent, change_seq: item.seq, standing, opened };
                (id.clone(), place)
            })
            .collect()
    }
}

/// The mirror, as each app has to keep it.
#[derive(Clone, Debug, Default)]
pub struct Disk {
    pub state: MirrorState,
    pub rows: BTreeMap<String, MirrorRow>,
}

impl Disk {
    pub fn commit(&mut self, batch: &MirrorBatch) -> FeedAnswer {
        if batch.expect != self.state {
            return FeedAnswer::Moved;
        }
        if batch.clear {
            self.rows.clear();
        }
        for id in &batch.deletes {
            self.rows.remove(id);
        }
        for row in &batch.puts {
            self.rows.insert(row.shape.id.clone(), row.clone());
        }
        self.state = batch.next;
        FeedAnswer::Committed
    }

    pub fn clear(&mut self) {
        self.rows.clear();
        self.state = MirrorState { generation: self.state.generation + 1, ..MirrorState::default() };
        trace::line(|| "clear".to_owned());
    }

    pub fn shapes(&self) -> Vec<RowShape> {
        self.rows.values().map(|row| row.shape.clone()).collect()
    }
}

/// A session that read this device's rows and asked the server nothing: the app begins another.
pub fn read_first(report: &SyncReport) -> bool {
    !report.reached_head && report.failure.is_none()
}

/// A row this process has open: its change, its own key's epoch, and the folder
/// key of this process it was opened with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Opened {
    pub change_seq: u64,
    pub key_epoch: u64,
    pub under: Option<(String, u64)>,
}

/// One process of the app: the tree, and what it has heard and opened.
pub struct App {
    pub feed: Feed,
    pub step: Option<FeedStep>,
    /// What the reports add up to. It must always equal what the tree answers.
    pub heard: BTreeMap<String, Place>,
    /// What each open row opened as.
    pub open: BTreeMap<String, Opened>,
    pub reports: Vec<SyncReport>,
    /// The session running may be filling the mirror from nothing.
    pub filling: bool,
    /// Tried, and would not open.
    shut: BTreeSet<String>,
    /// Its number in the trace.
    number: usize,
}

impl App {
    pub fn new() -> App {
        App {
            feed: Feed::new(WORKSPACE),
            step: None,
            heard: BTreeMap::new(),
            open: BTreeMap::new(),
            reports: Vec::new(),
            filling: false,
            shut: BTreeSet::new(),
            number: trace::next_app(),
        }
    }

    pub fn begin(&mut self) {
        self.filling = false;
        self.step = Some(self.feed.begin().unwrap());
        trace::line(|| format!("begin {}", self.number));
    }

    pub fn cancel(&mut self) {
        self.feed.cancel();
        trace::line(|| format!("cancel {}", self.number));
        self.step = None;
        self.filling = false;
    }

    /// Every place this app's tree answers for.
    pub fn places(&self) -> BTreeMap<String, Place> {
        [Standing::Live, Standing::Trashed, Standing::InTrash, Standing::Gone, Standing::Waiting]
            .into_iter()
            .flat_map(|standing| self.feed.all(standing))
            .map(|id| (id.clone(), self.feed.place(&id).unwrap()))
            .collect()
    }

    /// Does the step this app was given. `fail` is how it goes instead.
    /// Returns whether the session is over.
    pub fn act(&mut self, server: &mut Server, disk: &mut Disk, fail: Option<Failure>) -> bool {
        let step = self.step.take().expect("no session");
        let answer = match (&step, fail) {
            (FeedStep::Open { rows }, _) => {
                let mut failed = rows.clone();
                failed.retain(|row| !self.open_row(disk, row));
                FeedAnswer::Opened { failed: failed.into_iter().map(|row| row.id).collect() }
            }
            (FeedStep::Commit { batch }, Some(failure)) => {
                // Written, and the app hears that it wasn't.
                if failure == Failure::Storage && batch.next.cursor % 2 == 1 && batch.expect == disk.state {
                    self.filling |= batch.clear;
                    disk.commit(batch);
                    trace::line(|| format!("unheard {}", self.number));
                }
                FeedAnswer::Failed(failure)
            }
            (_, Some(failure)) => FeedAnswer::Failed(failure),
            (FeedStep::ReadState, _) => {
                self.filling |= !disk.state.whole;
                FeedAnswer::State(disk.state)
            }
            (FeedStep::Ask { since, limit }, _) => FeedAnswer::Page(server.changes(*since, *limit)),
            (FeedStep::Commit { batch }, _) => {
                self.filling |= batch.clear;
                disk.commit(batch)
            }
            (FeedStep::ReadRows, _) => {
                self.filling |= !disk.state.whole;
                FeedAnswer::Rows { state: disk.state, rows: disk.shapes() }
            }
            (FeedStep::Finished { .. }, _) => unreachable!(),
        };
        trace::answer(self.number, &step, &answer);
        let next = self.feed.answer(answer).unwrap();
        trace::step(self.number, &next);
        match next {
            FeedStep::Finished { report } => {
                trace::line(|| {
                    let places = self.places();
                    let held = places.iter().map(|(id, place)| {
                        let parent = place.parent.as_deref().map_or("-", trace::id);
                        format!(" {},{parent},{},{:?}", trace::id(id), place.change_seq, place.standing)
                    });
                    format!("tree {}{}", self.number, held.collect::<String>())
                });
                self.filling = false;
                self.hear(&report);
                self.reports.push(report);
                true
            }
            step => {
                self.step = Some(step);
                false
            }
        }
    }

    /// As the core does: a row opens only under a folder already open. Returns
    /// whether it did.
    fn open_row(&mut self, disk: &Disk, OpenRow { id, change_seq }: &OpenRow) -> bool {
        let place = self.feed.place(id).expect("not held, and to be opened");
        assert!(place.standing.held(), "{id} is gone and was to be opened");
        if let Some(folder) = &place.parent {
            assert!(
                self.open.contains_key(folder) || self.shut.contains(folder),
                "{id} was to be opened before its folder"
            );
        }
        // Another process may have moved the mirror on since the tree was read.
        let row = disk.rows.get(id).filter(|row| {
            let folder = row.shape.parent.as_ref();
            row.body.is_some()
                && row.shape.change_seq == *change_seq
                && folder.is_none_or(|id| self.open.contains_key(id))
        });
        match row {
            Some(row) => {
                self.shut.remove(id);
                let under = row.shape.parent.as_ref().map(|id| (id.clone(), self.open[id].key_epoch));
                let (change_seq, key_epoch) = (row.shape.change_seq, row.shape.key_epoch);
                self.open.insert(id.to_owned(), Opened { change_seq, key_epoch, under });
                true
            }
            None => {
                self.open.remove(id);
                self.shut.insert(id.to_owned());
                false
            }
        }
    }

    fn hear(&mut self, report: &SyncReport) {
        if report.built {
            assert!(report.changes.is_empty());
            self.heard = self.places();
            // Listed afresh: what it opened in a session that ended without a report, and isn't shown now, it lets go of.
            let heard = &self.heard;
            self.open.retain(|id, _| heard.get(id).is_some_and(|place| place.standing.held()));
            return;
        }
        for Change { id, was, now } in &report.changes {
            assert_ne!(was, now, "{id} was reported and didn't change");
            assert_eq!(was.as_ref(), self.heard.get(id), "{id} wasn't where it is said to have been");
            match now {
                Some(place) => self.heard.insert(id.clone(), place.clone()),
                None => self.heard.remove(id),
            };
            // What the app may not have, it lets go of.
            if !now.as_ref().is_some_and(|place| place.standing.held()) {
                self.open.remove(id);
            }
        }
    }

    /// A whole sync, with nothing in its way: a session, and another after one that read this device alone, as the
    /// app does. The last report.
    pub fn sync(&mut self, server: &mut Server, disk: &mut Disk) -> SyncReport {
        self.sync_cut_off(server, disk, usize::MAX)
    }

    /// The same, with every request failing after `pages` of them were answered.
    pub fn sync_cut_off(&mut self, server: &mut Server, disk: &mut Disk, pages: usize) -> SyncReport {
        let mut answered = 0;
        for _ in 0..2 {
            self.begin();
            let report = self.session(server, disk, pages, &mut answered);
            if !read_first(&report) {
                return report;
            }
        }
        panic!("read this device alone twice");
    }

    /// One session whose requests fail once `pages` were answered.
    fn session(
        &mut self,
        server: &mut Server,
        disk: &mut Disk,
        pages: usize,
        answered: &mut usize,
    ) -> SyncReport {
        for _ in 0..10_000 {
            let asking = matches!(self.step, Some(FeedStep::Ask { .. }));
            let fail = (asking && *answered == pages).then_some(Failure::Unreachable);
            *answered += usize::from(asking && fail.is_none());
            if self.act(server, disk, fail) {
                return self.reports.last().unwrap().clone();
            }
        }
        panic!("a session that never ends");
    }

    /// Whether a report of this app's was ever of a tree built afresh.
    pub fn built(&self) -> bool {
        self.reports.iter().any(|report| report.built)
    }

    /// What Recent and search answer from: everything live but the top folder.
    pub fn live(&self) -> BTreeSet<String> {
        self.feed.all(Standing::Live).into_iter().filter(|id| id != "root").collect()
    }
}
