//! Bringing this device up to date with the change feed.
//!
//! A session begins with [`Feed::begin`], which gives the first step. The app
//! does it and calls [`Feed::answer`], which gives the next, until
//! [`FeedStep::Finished`].

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use crate::mirror::{MirrorBatch, MirrorRow, MirrorState, RowKind, RowShape};
use crate::page::{Entry, Page};
use crate::tree::{Edit, Place, Standing, Tree, Want};

/// How many changes to ask for at once, the most the server sends.
const PAGE: u32 = 500;

/// How often a session starts a step again because another process wrote the
/// mirror first. Each time, the other one got further, so this is only met by
/// something that keeps clearing it.
const CROWDED: u32 = 32;

/// The most rows an [`FeedStep::Open`] hands after what the app wants: a folder it wants next waits for one of
/// these at most.
const BATCH: usize = 2_000;

/// How many folders the app last wanted are kept ahead of the rest.
const WANTS: usize = 8;

/// What the app does next.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum FeedStep {
    /// Read where the mirror stands. Answer [`FeedAnswer::State`].
    ReadState,
    /// Ask the server what changed. Answer [`FeedAnswer::Page`] with the body
    /// as it came.
    Ask { since: u64, limit: u32 },
    /// Write this in one transaction. Answer [`FeedAnswer::Committed`], or
    /// [`FeedAnswer::Moved`] when the mirror isn't where the batch expects.
    Commit { batch: MirrorBatch },
    /// Read every row, and where they stand, in one transaction. Answer
    /// [`FeedAnswer::Rows`]. The first session of a [`Feed`] does this before it
    /// asks the server, when the mirror is whole.
    ReadRows,
    /// Open these from the mirror, in this order: each comes after the folder
    /// it is in. Only the version named: the mirror may hold a newer one, or
    /// an older one whose newer change is still to come. Answer
    /// [`FeedAnswer::Opened`].
    ///
    /// What the app wants ([`Feed::want`]) comes first, in a step of its own;
    /// the rest follows in steps of at most a few thousand, so a folder wanted
    /// meanwhile goes ahead of what is left.
    Open { rows: Vec<OpenRow> },
    /// The session is over.
    Finished { report: SyncReport },
}

/// A row to open, as it was at this change.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct OpenRow {
    pub id: String,
    pub change_seq: u64,
}

/// How a step went.
#[derive(Clone, Debug)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum FeedAnswer {
    State(MirrorState),
    Page(String),
    Committed,
    Moved,
    Rows {
        state: MirrorState,
        rows: Vec<RowShape>,
    },
    /// Every row was tried. These would not open, or weren't in the mirror at
    /// the change named: another process may have moved it on or cleared it.
    /// They come again with the sync that brings this one level.
    Opened {
        failed: Vec<String>,
    },
    /// The step could not be done. It is no answer to
    /// [`FeedStep::Open`], whose rows fail one by one.
    Failed(Failure),
}

/// Why a session stopped early.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum Failure {
    /// The server was not reached, or can't answer now.
    Unreachable,
    /// The server answered, and won't serve this account its changes. Nothing
    /// more is opened.
    Refused,
    /// This account is signed out. Nothing more is opened.
    SignedOut,
    /// The mirror could not be read or written.
    Storage,
    /// The server sent something that isn't a page of the feed.
    Malformed,
    /// The server is older than this app: its pages don't say where the feed
    /// stands. Nothing is kept until it is updated.
    Outdated,
    /// Other processes kept writing the mirror.
    Crowded,
}

/// The app answered something the step didn't ask, or began a session while
/// one was running. Both are faults in the app.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Error))]
pub enum FeedError {
    #[error("a session is already running")]
    Busy,
    #[error("no session is running")]
    Idle,
    #[error("that does not answer the step given")]
    Unexpected,
}

/// One item that isn't as the app last heard.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct Change {
    pub id: String,
    /// None for one the app had not heard of.
    pub was: Option<Place>,
    /// None for one that is gone for good.
    pub now: Option<Place>,
}

/// What a session came to.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SyncReport {
    /// The tree was built for the first time since this object was made. There
    /// was nothing to compare it with, so `changes` is empty: list it afresh,
    /// and let go of what it doesn't show. Rows opened in a session that ended
    /// without a report may be among them.
    pub built: bool,
    /// Everything that differs from the last report, of this session and any
    /// before it that ended without one.
    pub changes: Vec<Change>,
    /// The server was asked to the end of the feed. False with no failure: the
    /// tree was read from this device alone, and the next session asks the
    /// server.
    pub reached_head: bool,
    /// The tree may lack some of the workspace, or show it halfway through a
    /// sync: it was never built, or it was built with no network from a mirror
    /// whose last sync was cut off. What is missing from it isn't gone.
    pub partial: bool,
    pub failure: Option<Failure>,
}

impl SyncReport {
    /// Every folder whose listing may read differently: where changed items
    /// were, and where they are.
    pub fn folders(&self) -> BTreeSet<String> {
        self.changes
            .iter()
            .flat_map(|change| [&change.was, &change.now])
            .flatten()
            .filter_map(|place| place.parent.clone())
            .collect()
    }
}

/// Changes asked for and kept, waiting for the rest of them. The tree takes
/// them all at once at the end of the feed: halfway, a folder may be gone and
/// what was moved out of it still inside.
#[derive(Debug, Default)]
struct Pending {
    cursor: u64,
    edits: BTreeMap<String, Edit>,
}

/// A page on its way to disk, without the bodies, which the batch carries.
#[derive(Debug)]
struct Kept {
    edits: Vec<(String, Edit)>,
    next: u64,
    more: bool,
}

#[derive(Debug)]
enum At {
    State,
    Page,
    Commit(Kept, MirrorState),
    Clear(MirrorState),
    Rows,
    Prune(Vec<String>),
    Open(Vec<String>),
}

#[derive(Debug)]
struct Session {
    at: At,
    mirror: MirrorState,
    /// Where this pull has asked to.
    since: u64,
    /// The tree takes the changes as they come. Otherwise it is read from the
    /// mirror again once the mirror is up to date.
    follows: bool,
    /// The mirror is being filled from nothing. What is missing a folder at the
    /// end is missing it at the server too. And `resync`, which the server says
    /// of every page below the tombstones it has dropped, means nothing while
    /// none it dropped is past where the fill began: what those deleted was
    /// never here.
    filling: bool,
    /// Commits lost to other processes since this session last got further.
    moves: u32,
    /// The furthest cursor this session has written.
    furthest: u64,
    /// Times the mirror was found half done when it was to be read whole.
    rereads: u32,
    /// This session has cleared the mirror, so whatever is in it now was filled
    /// from nothing. What is still missing a folder is so at the server.
    refilled: bool,
    /// This session read the device's rows before asking the server. Once a session.
    early: bool,
    reached_head: bool,
    failure: Option<Failure>,
}

/// One workspace of one account on this device, as far as this process knows
/// it. Nothing is shared between two of these but the mirror on disk.
#[derive(Debug)]
pub struct Feed {
    workspace: String,
    tree: Tree,
    /// Where the tree stands: the mirror's generation, and the cursor. None
    /// until it is first built.
    stand: Option<(u64, u64)>,
    pending: Option<Pending>,
    /// What the app was last told of everything that may have changed since.
    owed: BTreeMap<String, Option<Place>>,
    built: bool,
    /// The tree came from a mirror that wasn't whole.
    partial: bool,
    /// Every row has to be checked for a missing folder at the end of the next pull.
    unjudged: bool,
    /// Rows the server itself has under a folder it doesn't name.
    vouched: BTreeSet<String>,
    /// What the app wants opened first, newest first.
    wanted: Vec<Want>,
    /// The most rows an `Open` step hands after the wanted ones.
    batch: usize,
    session: Option<Session>,
}

impl Feed {
    pub fn new(workspace_id: &str) -> Feed {
        Feed {
            workspace: workspace_id.to_owned(),
            tree: Tree::default(),
            stand: None,
            pending: None,
            owed: BTreeMap::new(),
            built: false,
            partial: false,
            unjudged: false,
            vouched: BTreeSet::new(),
            wanted: Vec::new(),
            batch: BATCH,
            session: None,
        }
    }

    /// Begins a session. Refused while one runs: a caller that forgot to take
    /// turns should hear of it.
    pub fn begin(&mut self) -> Result<FeedStep, FeedError> {
        if self.session.is_some() {
            return Err(FeedError::Busy);
        }
        self.session = Some(Session {
            at: At::State,
            mirror: MirrorState::default(),
            since: 0,
            follows: false,
            filling: false,
            moves: 0,
            furthest: 0,
            rereads: 0,
            refilled: false,
            early: false,
            reached_head: false,
            failure: None,
        });
        Ok(FeedStep::ReadState)
    }

    /// Drops the session where it is. What was committed stays, and what the
    /// app was not told is in the next report.
    pub fn cancel(&mut self) {
        self.session = None;
    }

    /// Takes the answer to the step last given, and gives the next.
    pub fn answer(&mut self, answer: FeedAnswer) -> Result<FeedStep, FeedError> {
        let mut session = self.session.take().ok_or(FeedError::Idle)?;
        let fits = matches!(
            (&session.at, &answer),
            (At::State, FeedAnswer::State(_) | FeedAnswer::Failed(_))
                | (At::Page, FeedAnswer::Page(_) | FeedAnswer::Failed(_))
                | (
                    At::Commit(..) | At::Clear(_) | At::Prune(_),
                    FeedAnswer::Committed | FeedAnswer::Moved | FeedAnswer::Failed(_)
                )
                | (At::Rows, FeedAnswer::Rows { .. } | FeedAnswer::Failed(_))
                | (At::Open(_), FeedAnswer::Opened { .. })
        );
        if !fits {
            self.session = Some(session);
            return Err(FeedError::Unexpected);
        }
        let at = std::mem::replace(&mut session.at, At::State);
        let step = match (at, answer) {
            // The markers stay for the next session to drop. What was synced stands.
            (At::Prune(_), FeedAnswer::Failed(failure)) if failure != Failure::SignedOut => {
                session.failure = Some(failure);
                self.open(&mut session)
            }
            (_, FeedAnswer::Failed(failure)) => self.failed(&mut session, failure),
            (At::State, FeedAnswer::State(state)) => self.start(&mut session, state),
            (At::Page, FeedAnswer::Page(body)) => self.page(&mut session, &body),
            (At::Commit(page, next), FeedAnswer::Committed) => {
                session.mirror = next;
                // The same pages again, after someone cleared them, are no way forward.
                if next.cursor > session.furthest {
                    (session.furthest, session.moves) = (next.cursor, 0);
                }
                self.kept(&mut session, page)
            }
            // Asked again, never written over what the other process kept: an item that has changed
            // since is neither on this page as it is now, nor on disk as this page has it.
            (At::Commit(..), _) => self.moved(&mut session),
            (At::Prune(markers), answer) => {
                if matches!(answer, FeedAnswer::Committed) {
                    self.tree.drop_markers(&markers);
                }
                self.open(&mut session)
            }
            (At::Clear(next), FeedAnswer::Committed) => {
                session.mirror = next;
                session.refilled = true;
                session.follows = false;
                session.filling = true;
                session.since = 0;
                self.pending = None;
                ask(&mut session)
            }
            (At::Clear(_), _) => self.moved(&mut session),
            (At::Rows, FeedAnswer::Rows { state, rows }) => self.rows(&mut session, state, rows),
            (At::Open(ids), FeedAnswer::Opened { failed }) => {
                self.tree.opened(&ids, &failed);
                self.open(&mut session)
            }
            // Every other pair was refused above.
            (_, _) => return Err(FeedError::Unexpected),
        };
        if !matches!(step, FeedStep::Finished { .. }) {
            self.session = Some(session);
        }
        Ok(step)
    }

    /// Where the tree, with the pages waiting for it, stands.
    fn own(&self) -> Option<(u64, u64)> {
        self.stand.map(|(generation, cursor)| {
            let cursor = self.pending.as_ref().map_or(cursor, |held| held.cursor);
            (generation, cursor)
        })
    }

    fn start(&mut self, session: &mut Session, state: MirrorState) -> FeedStep {
        session.mirror = state;
        // The device first: a process that has no tree yet reads the rows it keeps, opens what the app wants from them,
        // and reports, before anything is asked of the server. Only from a mirror that is whole: one cut off halfway
        // through a sync is shown only for want of a network.
        if self.stand.is_none() && !session.early && state.whole && state.cursor > 0 {
            session.early = true;
            session.reached_head = false;
            session.at = At::Rows;
            return FeedStep::ReadRows;
        }
        // From where this tree stands, not where the mirror does: another process may have
        // moved that past changes this tree never had. Only within the mirror the tree came from,
        // and never past where it stands: after a clear it is filled again first, and the tree is
        // read from it. Nor from nothing, where the server has no `resync` to say and the mirror may
        // need one, or from a part of the workspace: the mirror knows how it came by that.
        match self.own() {
            Some((generation, cursor))
                if generation == state.generation
                    && cursor > 0
                    && cursor <= state.cursor
                    && !self.partial =>
            {
                session.follows = true;
                session.since = cursor;
            }
            _ => {
                self.pending = None;
                session.follows = false;
                session.since = state.cursor;
            }
        }
        session.filling = !session.follows && (state.cursor == 0 || state.filling_from.is_some());
        ask(session)
    }

    fn page(&mut self, session: &mut Session, body: &str) -> FeedStep {
        let page = match Page::read(body, &self.workspace, session.since) {
            Ok(page) => page,
            Err(failure) => return self.failed(session, failure),
        };
        // A deletion made since the fill began has a higher number than where it began: while none
        // past that has been dropped, nothing this mirror holds was deleted unheard of.
        let intact = session.filling
            && (session.since == 0 || session.mirror.filling_from.is_some_and(|from| page.dropped <= from));
        if page.resync && !intact {
            // Deletions this pull never heard of have left the feed. The mirror may stand past
            // them, when another process kept it up to date.
            if session.follows && session.since < session.mirror.cursor {
                self.pending = None;
                session.follows = false;
                session.since = session.mirror.cursor;
                return ask(session);
            }
            return self.clear(session);
        }
        self.keep(session, page)
    }

    fn clear(&mut self, session: &mut Session) -> FeedStep {
        let batch = MirrorBatch {
            expect: session.mirror,
            clear: true,
            puts: Vec::new(),
            deletes: Vec::new(),
            next: MirrorState {
                generation: session.mirror.generation + 1,
                cursor: 0,
                whole: false,
                filling_from: None,
            },
        };
        session.at = At::Clear(batch.next);
        FeedStep::Commit { batch }
    }

    /// Commits what a page adds to the mirror, if anything.
    fn keep(&mut self, session: &mut Session, page: Page) -> FeedStep {
        let base = session.mirror;
        let mut puts = Vec::new();
        let mut deletes = Vec::new();
        // Another process may have kept some of it already. This page was asked for after the
        // mirror was read, so whatever is at or below its cursor is there as the page has it.
        let mut edits = Vec::new();
        for (id, entry) in page.entries {
            let fresh = entry.change_seq() > base.cursor;
            let edit = self.edit(&id, &entry);
            match (entry, &edit) {
                _ if !fresh => {}
                (Entry::Row(row), _) => puts.push(row),
                (_, Some(marker)) => puts.push(MirrorRow { shape: marker.clone(), body: None }),
                (_, None) => deletes.push(id.clone()),
            }
            edits.push((id, edit));
        }
        let kept = Kept { edits, next: page.next, more: page.more };
        let whole = match page.next.cmp(&base.cursor) {
            Ordering::Less => base.whole,
            Ordering::Equal => base.whole || !page.more,
            Ordering::Greater => !page.more,
        };
        // The first page of a fill says where the server was when the fill began.
        let filling_from =
            if whole { None } else { base.filling_from.or((base.cursor == 0).then_some(page.head)) };
        let next = MirrorState {
            generation: base.generation,
            cursor: base.cursor.max(page.next),
            whole,
            filling_from,
        };
        if next == base && puts.is_empty() && deletes.is_empty() {
            return self.kept(session, kept);
        }
        let batch = MirrorBatch { expect: base, clear: false, puts, deletes, next };
        session.at = At::Commit(kept, next);
        FeedStep::Commit { batch }
    }

    /// What an entry does to a row. Something deleted for good leaves a marker
    /// where it stood, unless it is known to be a file, which holds nothing.
    fn edit(&self, id: &str, entry: &Entry) -> Edit {
        match entry {
            Entry::Row(row) => Some(row.shape.clone()),
            Entry::Tombstone { change_seq } => {
                let waiting = self.pending.as_ref().and_then(|held| held.edits.get(id));
                let kind = match waiting {
                    Some(edit) => edit.as_ref().map(|shape| shape.kind),
                    None => self.tree.kind(id),
                };
                (kind != Some(RowKind::File)).then(|| RowShape {
                    id: id.to_owned(),
                    parent: None,
                    kind: RowKind::Gone,
                    change_seq: *change_seq,
                    trashed: false,
                    key_epoch: 0,
                })
            }
        }
    }

    /// A page is on disk, by this process or another.
    fn kept(&mut self, session: &mut Session, page: Kept) -> FeedStep {
        if session.follows {
            let pending = self.pending.get_or_insert_with(Pending::default);
            pending.edits.extend(page.edits);
            pending.cursor = page.next;
            session.since = page.next;
        } else {
            // Another process may have got further than this page.
            session.since = session.mirror.cursor;
        }
        if page.more {
            return ask(session);
        }
        session.reached_head = true;
        if !session.follows {
            session.at = At::Rows;
            return FeedStep::ReadRows;
        }
        let pending = self.pending.take().unwrap_or_default();
        let generation = session.mirror.generation;
        self.stand = Some((generation, pending.cursor));
        let was = self.tree.apply(pending.edits);
        let waiting = if self.unjudged {
            self.tree.waiting(None)
        } else {
            self.tree.waiting(Some(&was.keys().cloned().collect()))
        };
        self.owe(was);
        self.judge(session, waiting)
    }

    /// The app is told of these in the next report, against what it last heard.
    fn owe(&mut self, was: BTreeMap<String, Option<Place>>) {
        for (id, place) in was {
            self.owed.entry(id).or_insert(place);
        }
    }

    /// A row whose folder never came is a page this device missed. The mirror
    /// is filled again, once: what is still missing after that, the server
    /// has that way.
    fn judge(&mut self, session: &mut Session, waiting: BTreeSet<String>) -> FeedStep {
        if session.filling || session.refilled {
            self.vouched = waiting;
        } else if !waiting.is_subset(&self.vouched) {
            self.unjudged = true;
            self.partial = true;
            session.reached_head = false;
            return self.clear(session);
        }
        self.unjudged = false;
        self.settle(session)
    }

    fn moved(&mut self, session: &mut Session) -> FeedStep {
        session.moves += 1;
        if session.moves > CROWDED {
            return self.failed(session, Failure::Crowded);
        }
        session.at = At::State;
        FeedStep::ReadState
    }

    fn rows(&mut self, session: &mut Session, state: MirrorState, rows: Vec<RowShape>) -> FeedStep {
        // Read before the server was asked, and another process left the mirror halfway through a sync since: asked.
        if session.early && !session.reached_head && session.failure.is_none() && !state.whole {
            return self.start(session, state);
        }
        if session.reached_head && !state.whole {
            // Cleared since this session got to the end, or halfway through someone else's sync:
            // brought to the end again before it is believed.
            session.reached_head = false;
            session.rereads += 1;
            if session.rereads > CROWDED {
                return self.failed(session, Failure::Crowded);
            }
            return self.start(session, state);
        }
        // Halfway through a sync is better than nothing only when there is nothing better to be had.
        if !session.reached_head && !state.whole && session.failure != Some(Failure::Unreachable) {
            return self.finish(session);
        }
        session.mirror = state;
        let first = self.stand.is_none();
        self.stand = Some((state.generation, state.cursor));
        self.partial = !state.whole;
        self.pending = None;
        if first {
            self.tree = Tree::from_rows(rows);
            self.built = true;
        } else {
            let was = self.tree.replace(rows, state.cursor);
            self.owe(was);
        }
        if !session.reached_head {
            // Out of reach, or not asked yet, and nothing was built yet: what this device has is better than nothing.
            // Every row is judged at the end of the next pull.
            self.unjudged = true;
            self.partial |= !self.tree.waiting(None).is_empty();
            return self.open(session);
        }
        let waiting = self.tree.waiting(None);
        self.judge(session, waiting)
    }

    fn failed(&mut self, session: &mut Session, failure: Failure) -> FeedStep {
        let reading = session.failure.is_some();
        session.failure = Some(failure);
        session.reached_head = false;
        // Nothing more is opened, not even what an earlier session left to open.
        if matches!(failure, Failure::SignedOut | Failure::Refused) {
            return self.report(session, false, Vec::new());
        }
        // Out of reach, what this device has is better than nothing.
        if self.stand.is_none() && !reading && failure != Failure::Storage {
            session.at = At::Rows;
            return FeedStep::ReadRows;
        }
        self.open(session)
    }

    /// At the end of the feed: markers nothing is under any more are dropped.
    fn settle(&mut self, session: &mut Session) -> FeedStep {
        let empty = self.tree.empty_markers();
        if empty.is_empty() {
            return self.open(session);
        }
        session.at = At::Prune(empty.clone());
        FeedStep::Commit {
            batch: MirrorBatch {
                expect: session.mirror,
                clear: false,
                puts: Vec::new(),
                deletes: empty,
                next: session.mirror,
            },
        }
    }

    fn open(&mut self, session: &mut Session) -> FeedStep {
        let rows = self.tree.next_to_open(&self.wanted, self.batch);
        if rows.is_empty() {
            return self.finish(session);
        }
        session.at = At::Open(rows.iter().map(|row| row.id.clone()).collect());
        FeedStep::Open { rows }
    }

    fn finish(&mut self, session: &mut Session) -> FeedStep {
        let owed = std::mem::take(&mut self.owed);
        let built = std::mem::take(&mut self.built);
        if built {
            return self.report(session, true, Vec::new());
        }
        let mut now = self.tree.places(owed.keys());
        let changes = owed
            .into_iter()
            .filter_map(|(id, was)| {
                let now = now.remove(&id).flatten();
                (was != now).then_some(Change { id, was, now })
            })
            .collect();
        self.report(session, false, changes)
    }

    fn report(&self, session: &Session, built: bool, changes: Vec<Change>) -> FeedStep {
        FeedStep::Finished {
            report: SyncReport {
                built,
                changes,
                reached_head: session.reached_head,
                partial: self.partial || self.stand.is_none(),
                failure: session.failure,
            },
        }
    }

    /// Where an item is; None for one this device doesn't hold.
    pub fn place(&self, id: &str) -> Option<Place> {
        self.tree.place_of(id)
    }

    /// What is in a folder, without what is in the trash by itself. None when
    /// this device can't say: the folder isn't here, or is gone.
    pub fn children(&self, folder: &str) -> Option<Vec<String>> {
        self.tree.children(folder)
    }

    /// Everything that stands this way, the top folder included.
    pub fn all(&self, standing: Standing) -> Vec<String> {
        self.tree.all(standing)
    }

    /// The tree is built, and holds the whole workspace as of where it stands:
    /// a folder may be listed from it. It may still be behind the server.
    pub fn whole(&self) -> bool {
        self.stand.is_some() && !self.partial
    }

    /// A folder the app shows: the folders above it, it, and what is inside it
    /// are opened before the rest, ahead of any folder wanted before it. Kept
    /// for later sessions too, with the few wanted last.
    pub fn want(&mut self, folder: &str) {
        let want = Want::Folder(folder.to_owned());
        self.wanted.retain(|held| *held != want);
        self.wanted.insert(0, want);
        self.wanted.truncate(WANTS);
    }

    /// Rows the app shows that aren't one folder's (Recent): each, with the
    /// folders above it, opened before the rest. In place of the rows wanted
    /// this way before.
    pub fn want_rows(&mut self, ids: Vec<String>) {
        self.wanted.retain(|held| !matches!(held, Want::Rows(_)));
        self.wanted.insert(0, Want::Rows(ids));
        self.wanted.truncate(WANTS);
    }

    /// How many rows an `Open` step hands at most, after what the app wants.
    /// A test sets a small number; at least one.
    pub fn open_at_most(&mut self, rows: usize) {
        self.batch = rows.max(1);
    }

    /// Rows a write of this device's got back and the app opened: answered from at once, never
    /// replaced by an older row of them the feed brings meanwhile. Not told in a report: the app
    /// made them.
    ///
    /// Returns the ids refused: the tree has that change or a later one, or the feed has passed it and
    /// the item is gone since. The app lets go of what it opened of those.
    pub fn note(&mut self, rows: Vec<RowShape>) -> Vec<String> {
        let cursor = self.stand.map_or(0, |(_, cursor)| cursor);
        let mut refused = Vec::new();
        for shape in rows {
            let id = shape.id.clone();
            if !self.tree.note(shape, cursor) && self.tree.place_of(&id).is_none() {
                refused.push(id);
            }
        }
        refused
    }

    /// Items a write of this device's took out of view (trashed, deleted for good, moved to another
    /// workspace): gone, with what is below them, until the feed brings a later change of them or
    /// their deletion.
    pub fn hide(&mut self, ids: Vec<String>) {
        for id in ids {
            self.tree.hide(&id, false);
        }
    }

    /// Items a write of this device's put in the trash: in it, with what is below them (a file
    /// trashed by itself in one stays in the trash by itself), until the feed brings a later change
    /// of them.
    pub fn trash(&mut self, ids: Vec<String>) {
        for id in ids {
            self.tree.hide(&id, true);
        }
    }

    /// Rows the app no longer holds opened (a key change dropped them): the next session opens them again.
    pub fn reopen(&mut self, ids: Vec<String>) {
        self.tree.reopen(&ids);
    }

    /// Takes back `hide` for these: what took them out of view was undone here first.
    pub fn unhide(&mut self, ids: Vec<String>) {
        for id in ids {
            self.tree.unhide(&id);
        }
    }
}

fn ask(session: &mut Session) -> FeedStep {
    session.at = At::Page;
    FeedStep::Ask { since: session.since, limit: PAGE }
}
