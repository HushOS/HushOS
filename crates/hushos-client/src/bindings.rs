//! [`Feed`](crate::Feed) as Swift and Kotlin hold it: one object behind a lock,
//! since theirs may be reached from any thread. Nothing is decided here.

use std::sync::{Mutex, MutexGuard};

use crate::{FeedAnswer, FeedError, FeedStep, Place, Standing};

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

    /// Begins a session, at this time in milliseconds. Refused while one runs.
    pub fn begin(&self, now_ms: u64) -> Result<FeedStep, FeedError> {
        self.held().begin(now_ms)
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
}
