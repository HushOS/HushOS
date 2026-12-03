//! A server, a mirror on disk and an app, all in memory, for the tests that
//! run whole sessions.
#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet};

use hushos_client::{
    Change, Failure, Feed, FeedAnswer, FeedStep, MirrorBatch, MirrorRow, MirrorState, OpenRow, Place,
    RowShape, Standing, SyncReport,
};

pub const WORKSPACE: &str = "ws";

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
    /// The time there and on every device, in milliseconds.
    pub now: u64,
    /// The most changes it sends at once, whatever was asked for.
    pub page: usize,
    pub asked: Vec<u64>,
}

impl Server {
    pub fn new(page: usize) -> Server {
        Server { items: BTreeMap::new(), seq: 0, dropped: 0, now: 1_000, page, asked: Vec::new() }
    }

    fn touch(&mut self, id: &str) -> &mut Item {
        self.seq += 1;
        let seq = self.seq;
        let item = self.items.get_mut(id).expect("no such item");
        item.seq = seq;
        item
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
    }

    pub fn trash(&mut self, id: &str) {
        self.touch(id).trashed = true;
    }
    pub fn restore(&mut self, id: &str) {
        self.touch(id).trashed = false;
    }
    pub fn rename(&mut self, id: &str, name: &str) {
        self.touch(id).name = name.to_owned();
    }
    pub fn rekey(&mut self, id: &str) {
        self.touch(id).key_epoch += 1;
    }
    pub fn relocate(&mut self, id: &str, to: &str) {
        self.touch(id).parent = Some(to.to_owned());
    }
    /// Delete forever: the item alone. What was inside waits for the job.
    pub fn purge(&mut self, id: &str) {
        self.touch(id).purged = true;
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
    /// Tombstones this old are dropped, and older cursors have to start over.
    pub fn expire(&mut self) {
        self.now += 91 * 24 * 60 * 60 * 1000;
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
    }

    pub fn shapes(&self) -> Vec<RowShape> {
        self.rows.values().map(|row| row.shape.clone()).collect()
    }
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
        }
    }

    pub fn begin(&mut self, server: &Server) {
        self.filling = false;
        self.step = Some(self.feed.begin(server.now).unwrap());
    }

    pub fn cancel(&mut self) {
        self.feed.cancel();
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
        match self.feed.answer(answer).unwrap() {
            FeedStep::Finished { report } => {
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

    /// A whole session, with nothing in its way.
    pub fn sync(&mut self, server: &mut Server, disk: &mut Disk) -> SyncReport {
        self.begin(server);
        for _ in 0..10_000 {
            if self.act(server, disk, None) {
                return self.reports.last().unwrap().clone();
            }
        }
        panic!("a session that never ends");
    }

    /// A session whose requests fail after `pages` of them were answered.
    pub fn sync_cut_off(&mut self, server: &mut Server, disk: &mut Disk, pages: usize) -> SyncReport {
        self.begin(server);
        let mut answered = 0;
        for _ in 0..10_000 {
            let asking = matches!(self.step, Some(FeedStep::Ask { .. }));
            let fail = (asking && answered == pages).then_some(Failure::Unreachable);
            answered += usize::from(asking && fail.is_none());
            if self.act(server, disk, fail) {
                return self.reports.last().unwrap().clone();
            }
        }
        panic!("a session that never ends");
    }

    /// What Recent and search answer from: everything live but the top folder.
    pub fn live(&self) -> BTreeSet<String> {
        self.feed.all(Standing::Live).into_iter().filter(|id| id != "root").collect()
    }
}
