//! One page of the change feed, read from the server's JSON.
//!
//! A feed is state, not a log: an item changed since the cursor comes once, as
//! it is now, and one deleted for good comes as a tombstone.

use std::collections::BTreeMap;

use serde::de::IgnoredAny;
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;

use crate::mirror::{MirrorRow, RowKind, RowShape};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Entry {
    Row(MirrorRow),
    Tombstone { change_seq: u64 },
}

impl Entry {
    pub(crate) fn change_seq(&self) -> u64 {
        match self {
            Entry::Row(row) => row.shape.change_seq,
            Entry::Tombstone { change_seq } => *change_seq,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Page {
    /// By id. An item named twice keeps its newer change.
    pub(crate) entries: BTreeMap<String, Entry>,
    pub(crate) next: u64,
    pub(crate) more: bool,
    pub(crate) resync: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePage {
    changes: Vec<WireChange>,
    next_cursor: u64,
    has_more: bool,
    resync: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireChange {
    kind: String,
    change_seq: u64,
    node: Option<Box<RawValue>>,
    node_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireNode {
    id: String,
    workspace_id: String,
    #[serde(deserialize_with = "nullable")]
    parent_id: Option<String>,
    kind: String,
    #[serde(deserialize_with = "nullable")]
    trashed_at: Option<IgnoredAny>,
    change_seq: u64,
    key_epoch: u64,
}

/// Null, or a value, and never left out: a row without `parentId` would pass
/// for a top folder, and one without `trashedAt` for a live one.
fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(from: D) -> Result<Option<T>, D::Error> {
    Option::deserialize(from)
}

impl Page {
    /// Reads a page asked for from `since`; None for anything the feed can't
    /// have said, so a broken reply keeps nothing and moves no cursor.
    pub(crate) fn read(body: &str, workspace: &str, since: u64) -> Option<Page> {
        let wire: WirePage = serde_json::from_str(body).ok()?;
        // A page that says more is coming and moves nowhere would be asked for again for ever.
        if wire.next_cursor < since || (wire.has_more && wire.next_cursor == since) {
            return None;
        }
        // Nor one that goes on from past its last change, over changes it left out. The last page
        // may end further on: the newest changes of all can be deletions no longer in the feed.
        if wire.has_more
            && wire.changes.iter().map(|change| change.change_seq).max() != Some(wire.next_cursor)
        {
            return None;
        }
        let mut entries: BTreeMap<String, Entry> = BTreeMap::new();
        for change in wire.changes {
            // One outside the page's own range would be skipped, or asked for twice.
            if change.change_seq <= since || change.change_seq > wire.next_cursor {
                return None;
            }
            let (id, entry) = match change.kind.as_str() {
                "node" => {
                    let body = change.node?;
                    let node: WireNode = serde_json::from_str(body.get()).ok()?;
                    // Changed between the server's two reads: kept as the older one, the body
                    // would later be opened as a version it isn't.
                    if node.change_seq != change.change_seq {
                        return None;
                    }
                    // Another workspace's row must not replace one of this one's by its id.
                    if !node.workspace_id.eq_ignore_ascii_case(workspace) {
                        continue;
                    }
                    let shape = RowShape {
                        id: node.id.clone(),
                        parent: node.parent_id,
                        // Anything that isn't a folder holds nothing, whatever it is called later.
                        kind: if node.kind == "folder" { RowKind::Folder } else { RowKind::File },
                        change_seq: change.change_seq,
                        trashed: node.trashed_at.is_some(),
                        key_epoch: node.key_epoch,
                    };
                    let body = Some(body.get().to_owned());
                    (node.id, Entry::Row(MirrorRow { shape, body }))
                }
                "tombstone" => (change.node_id?, Entry::Tombstone { change_seq: change.change_seq }),
                // A share's moves across its boundary, or a kind of change made later.
                _ => continue,
            };
            let newer = entries.get(&id).is_none_or(|held| held.change_seq() < entry.change_seq());
            if newer {
                entries.insert(id, entry);
            }
        }
        Some(Page { entries, next: wire.next_cursor, more: wire.has_more, resync: wire.resync })
    }
}
