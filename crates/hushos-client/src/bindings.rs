//! [`Feed`](crate::Feed) as Swift and Kotlin hold it: one object behind a lock,
//! since theirs may be reached from any thread. Nothing is decided here.

use std::sync::{Mutex, MutexGuard};

use crate::{FeedAnswer, FeedError, FeedStep, Place, RowShape, Standing};

/// One workspace of one account on this device, as far as this process knows
/// it. Nothing is shared between two of these but the mirror on disk.
#[derive(Debug, uniffi::Object)]
pub struct Feed(Mutex<crate::Feed>);

impl Feed {
    fn held(&self) -> MutexGuard<'_, crate::Feed> {
        self.0.lock().expect("an earlier call on this feed panicked")
    }
}

#[uniffi::export]
impl Feed {
    #[uniffi::constructor]
    pub fn new(workspace_id: String) -> Feed {
        Feed(Mutex::new(crate::Feed::new(&workspace_id)))
    }

    /// Begins a session. Refused while one runs.
    pub fn begin(&self) -> Result<FeedStep, FeedError> {
        self.held().begin()
    }

    /// Takes the answer to the step last given, and gives the next.
    pub fn answer(&self, answer: FeedAnswer) -> Result<FeedStep, FeedError> {
        self.held().answer(answer)
    }

    /// Drops the session where it is. What was committed stays, and what the
    /// app was not told is in the next report.
    pub fn cancel(&self) {
        self.held().cancel();
    }

    /// Where an item is; None for one this device doesn't know.
    pub fn place(&self, id: String) -> Option<Place> {
        self.held().place(&id)
    }

    /// What is in a folder, without what is in the trash by itself. None when
    /// this device can't say: the folder isn't here, or is gone.
    pub fn children(&self, folder: String) -> Option<Vec<String>> {
        self.held().children(&folder)
    }

    /// Everything that stands this way, the top folder included.
    pub fn all(&self, standing: Standing) -> Vec<String> {
        self.held().all(standing)
    }

    /// The tree is built and holds the whole workspace as of where it stands. It may be behind the server.
    pub fn whole(&self) -> bool {
        self.held().whole()
    }

    /// A folder on screen: it, the folders above it and what is inside it open before the rest, from the next
    /// `Open` step on. May be called while a step is out.
    pub fn want(&self, folder: String) {
        self.held().want(&folder);
    }

    /// Rows on screen that aren't one folder's (Recent): each, with the folders above it, opens before the rest.
    pub fn want_rows(&self, ids: Vec<String>) {
        self.held().want_rows(ids);
    }

    /// Rows a write of this device's got back and the app opened: answered from at once. Returns the
    /// ids of the ones the feed has since deleted: the app lets go of them.
    pub fn note(&self, rows: Vec<RowShape>) -> Vec<String> {
        self.held().note(rows)
    }

    /// Items a write of this device's took out of view, until the feed says otherwise.
    pub fn hide(&self, ids: Vec<String>) {
        self.held().hide(ids);
    }

    /// Items a write of this device's put in the trash, until the feed says otherwise.
    pub fn trash(&self, ids: Vec<String>) {
        self.held().trash(ids);
    }

    /// Rows the app no longer holds opened: the next session opens them again.
    pub fn reopen(&self, ids: Vec<String>) {
        self.held().reopen(ids);
    }

    /// Takes back `hide` for these.
    pub fn unhide(&self, ids: Vec<String>) {
        self.held().unhide(ids);
    }
}
