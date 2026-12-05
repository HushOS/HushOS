//! What the app keeps on disk: one row per item, as the server sent it, and
//! where those rows stand. The app owns the database; this is the contract.

/// Where a workspace's mirror stands. A mirror nobody has written yet is at
/// [`MirrorState::default`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MirrorState {
    /// Moves on with every clear, so a cursor from before one is known to
    /// describe rows the mirror no longer holds.
    pub generation: u64,
    /// The last change the rows include; 0 when there are none.
    pub cursor: u64,
    /// The rows are as they were at the end of the feed. Between two pages of a
    /// sync they aren't: a folder may be gone, and what was moved out of it
    /// still inside. False for a mirror that was never filled.
    pub whole: bool,
    /// Where the server was when a fill from nothing that isn't done began: the
    /// workspace's last change as its first page had it. What is missing from
    /// the rows then isn't gone, while the server has dropped no deletion past
    /// it. None before the fill's first page, and once it is done.
    pub filling_from: Option<u64>,
}

/// What a row is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum RowKind {
    Folder,
    File,
    /// Stands where something deleted for good was. The server names only the
    /// folder, and what was inside it minutes later, so those rows still have
    /// this above them until then.
    Gone,
}

/// The part of a row this crate reads. The store keeps it beside the body, so
/// a tree can be built without reading the bodies back.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RowShape {
    pub id: String,
    /// None for the workspace's top folder.
    pub parent: Option<String>,
    pub kind: RowKind,
    pub change_seq: u64,
    pub trashed: bool,
    /// Moves on when the item's own key is replaced.
    pub key_epoch: u64,
}

/// A row to keep. The body is the server's JSON for the item, byte for byte:
/// a field this version of the app doesn't know is there for one that does.
/// A [`RowKind::Gone`] row has none.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MirrorRow {
    pub shape: RowShape,
    pub body: Option<String>,
}

/// One transaction on the mirror. The store compares its state with `expect`
/// inside the transaction, and writes nothing when they differ.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MirrorBatch {
    pub expect: MirrorState,
    /// Drop every row first.
    pub clear: bool,
    /// Written over whatever has the same id.
    pub puts: Vec<MirrorRow>,
    pub deletes: Vec<String>,
    pub next: MirrorState,
}
