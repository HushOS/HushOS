//! Opening many rows in one call (docs/fast-open-design.md, rule 6): a batch of
//! a drive's rows, each opened exactly as the per-row functions open it
//! ([`node_open`], [`metadata_open`], [`version_open`]), siblings across the
//! device's cores and each row after the row it is under.
//!
//! The batch only opens. What a row's parent key is, which rows the app holds
//! already and what it keeps afterwards stay the app's: it names each row's
//! parent (the workspace, an earlier row of the batch, or a key it holds) and
//! files what comes back itself, in one pass. The answers are the ones the app
//! would get opening the rows one at a time, in the batch's order, filing each
//! as it opens: a row whose parent didn't open in the batch opens under the
//! parent's key the app held before.

use crate::drive::drive::{
    metadata_open, node_open, version_open, MetadataContext, NodeKeyContext, NodeMetadata, VersionContext,
};
use crate::primitives::bytes::{decode, SecretBytes};
use crate::primitives::error::{input, CoreResult};
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};

/* Fewer rows than this to a thread and starting it costs more than it saves: a row opens in a few microseconds. */
const ROWS_PER_THREAD: usize = 64;

/// Where a row's parent key comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum BatchParent {
    /// The workspace key: the row is the drive's top folder.
    Workspace,
    /// An earlier row of the batch, by its place in `rows`. Opened, its key
    /// (and what it keeps of a key change) is the parent's; not opened, what
    /// the app held for it before is (its own `held`).
    Row { index: u32 },
    /// What the app holds for the parent, by its place in `held`.
    Held { index: u32 },
}

/// A version's envelope, opened for the file's true size.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BatchVersion {
    pub version_id: String,
    pub object_id: String,
    pub suite: u32,
    /// base64url, as served.
    pub envelope: String,
    /// The size on the row, which suite 1 needs ([`version_open`]).
    pub row_size: Option<u64>,
}

/// A node's key envelope from before a key change that hasn't reached what it
/// holds, as the server serves it beside the current one.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BatchPrevious {
    /// base64url, as served.
    pub envelope: String,
    pub key_epoch: u64,
    pub parent_key_epoch: u64,
}

/// A row to open: the fields the per-row path hands the core, envelopes as
/// the server serves them (base64url).
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BatchRow {
    pub workspace_id: String,
    pub node_id: String,
    /// As served: none for the top folder, whose key is wrapped under the workspace's.
    pub parent_id: Option<String>,
    pub folder: bool,
    pub key_epoch: u64,
    pub parent_key_epoch: u64,
    pub key_envelope: String,
    pub metadata_version: u64,
    pub metadata_envelope: String,
    /// The current version, when its size is to be read from its envelope.
    pub version: Option<BatchVersion>,
    /// The key from before a key change, when the row carries one.
    pub previous: Option<BatchPrevious>,
    pub parent: BatchParent,
    /// What the app holds for this row itself, by its place in `held`: what
    /// the rows under it open under when it doesn't open, and (iPhone) the
    /// rotation it keeps.
    pub held: Option<u32>,
}

/// A rotation this device runs (the iPhone and the Mac's `rotatedKeys`): the
/// folder was re-keyed to `epoch`, and what it holds that the rotation hasn't
/// reached is still under `key`, the key at `previous_epoch`.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct HeldRotation {
    pub epoch: u64,
    pub previous_epoch: u64,
    pub key: SecretBytes,
}

/// A node's key from before a key change, at `epoch` (Android's `NodeCache.previous`).
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct HeldPrevious {
    pub epoch: u64,
    pub key: SecretBytes,
}

/// What the app holds for one node before the batch. Any of it may be missing.
#[derive(Clone, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct HeldKeys {
    pub key: Option<SecretBytes>,
    pub rotation: Option<HeldRotation>,
    pub previous: Option<HeldPrevious>,
}

/// How the app keeps a node's key from before a key change, which decides
/// what the rows under it open under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PreviousKeys {
    /// The iPhone and the Mac (`Vault.keepPreviousKey`): a folder's, kept as a
    /// rotation at the folder's epoch. With `confirmed` (the server has
    /// answered for the workspace), a rotation the app holds at that epoch
    /// stays as it is; otherwise it is dropped first. One that doesn't open,
    /// or opens to the current key, changes nothing more.
    Rotation { confirmed: bool },
    /// Android (`Vault.open`, `NodeCache.keepPrevious`): any row's whose
    /// previous epoch isn't its current one, replacing what was kept, or
    /// dropping it when there is none that opens.
    Kept,
}

/// A batch of rows and what the app holds to open them.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct OpenBatch {
    /// What the top folder opens under; none when the workspace isn't open.
    pub workspace_key: Option<SecretBytes>,
    pub held: Vec<HeldKeys>,
    /// Each after the row it is under, when that row is in the batch.
    pub rows: Vec<BatchRow>,
    pub previous_keys: PreviousKeys,
    /// The most threads to open them on, the caller's own included: 0 for every
    /// core this device has. The batch is opened on one thread when it is small.
    pub parallelism: u32,
}

/// What became of a row's key from before a key change, to keep with its key.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PreviousAfter {
    /// Keep what is held.
    Unchanged,
    /// Drop what is held (`rotatedKeys`, or the previous key kept).
    Cleared,
    /// Keep this: the row's key at `previous_epoch`, while its key is at `epoch`.
    Set { epoch: u64, previous_epoch: u64, key: SecretBytes },
}

/// One row of the batch, opened or not, in the batch's order.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum BatchOutcome {
    Opened {
        key: SecretBytes,
        metadata: NodeMetadata,
        /// The current version's size from its envelope; none when it had no
        /// version to open, or that didn't open.
        content_size: Option<u64>,
        /// Whether that version carries a small picture.
        thumbnail: bool,
        previous: PreviousAfter,
    },
    /// Why it didn't: the key, the metadata or an envelope's encoding. The
    /// app holds what it held for it before.
    Failed { reason: String },
}

/* What a node opens its children under: the key, and what it keeps of a key change. */
#[derive(Clone, Default)]
struct Keys {
    key: Option<SecretBytes>,
    rotation: Option<HeldRotation>,
    previous: Option<HeldPrevious>,
}

impl From<&HeldKeys> for Keys {
    fn from(held: &HeldKeys) -> Self {
        Keys { key: held.key.clone(), rotation: held.rotation.clone(), previous: held.previous.clone() }
    }
}

/* A row done: its outcome, and what the rows under it open under (none: what was held). */
struct Done {
    outcome: BatchOutcome,
    keys: Option<Keys>,
}

/// Opens a batch of rows across the device's cores; see the module's notes.
/// Refused whole only when the batch names a parent or a held entry that
/// isn't there, or a row under a later one: each row's own failure is its
/// [`BatchOutcome::Failed`], and the rest go on.
///
/// ```
/// use hushos_core::*;
/// let ws = "11111111-1111-4111-8111-111111111111".to_string();
/// let (root, file) = ("22222222-2222-4222-8222-222222222222".to_string(), "33333333-3333-4333-8333-333333333333".to_string());
/// let (workspace_key, root_key, file_key) = (random_bytes(32)?, random_bytes(32)?, random_bytes(32)?);
/// let row = |id: &String, parent: Option<&String>, parent_key: &Vec<u8>, key: &Vec<u8>, name: &str, at: BatchParent| -> Result<BatchRow, CoreError> {
///     let ctx = NodeKeyContext { workspace_id: ws.clone(), node_id: id.clone(), parent_id: parent.unwrap_or(&ws).clone(), parent_key_epoch: 1, key_epoch: 1 };
///     let metadata = NodeMetadata { name: name.into(), mime: None, size: None, modified: None, attributes: Default::default() };
///     Ok(BatchRow {
///         workspace_id: ws.clone(), node_id: id.clone(), parent_id: parent.cloned(), folder: parent.is_none(), key_epoch: 1, parent_key_epoch: 1,
///         key_envelope: base64url_encode(node_wrap(ctx, parent_key.clone(), key.clone())?), metadata_version: 1,
///         metadata_envelope: base64url_encode(metadata_seal(MetadataContext { workspace_id: ws.clone(), node_id: id.clone(), metadata_version: 1 }, key.clone(), metadata)?),
///         version: None, previous: None, parent: at, held: None,
///     })
/// };
/// let rows = vec![
///     row(&root, None, &workspace_key, &root_key, "Files", BatchParent::Workspace)?,
///     row(&file, Some(&root), &root_key, &file_key, "notes.md", BatchParent::Row { index: 0 })?,
/// ];
/// let batch = OpenBatch { workspace_key: Some(workspace_key.into()), held: vec![], rows, previous_keys: PreviousKeys::Kept, parallelism: 0 };
/// let opened = open_batch(batch)?;
/// assert!(matches!(&opened[1], BatchOutcome::Opened { key, metadata, .. } if *key == file_key && metadata.name == "notes.md"));
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn open_batch(batch: OpenBatch) -> CoreResult<Vec<BatchOutcome>> {
    for (index, row) in batch.rows.iter().enumerate() {
        let held_in_range = |at: u32| (at as usize) < batch.held.len();
        match row.parent {
            BatchParent::Row { index: parent } if parent as usize >= index => {
                return Err(input("A row comes before the row it is under."));
            }
            BatchParent::Held { index: held } if !held_in_range(held) => {
                return Err(input("A row names a held key that isn't there."));
            }
            _ => {}
        }
        if row.held.is_some_and(|held| !held_in_range(held)) {
            return Err(input("A row names a held key that isn't there."));
        }
    }
    let rows = batch.rows.len();
    let most = match batch.parallelism {
        0 => std::thread::available_parallelism().map_or(1, NonZeroUsize::get),
        limit => limit as usize,
    };
    let threads = most.min(rows.div_ceil(ROWS_PER_THREAD)).max(1);
    let done: Vec<OnceLock<Done>> = (0..rows).map(|_| OnceLock::new()).collect();
    let next = AtomicUsize::new(0);
    let landed = (Mutex::new(()), Condvar::new());
    let work = || loop {
        let at = next.fetch_add(1, Ordering::Relaxed);
        if at >= rows {
            break;
        }
        // A panic here would leave the rows under this one waiting for ever: it is this row's failure instead.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            open_one(&batch, at, |row| wait_for(&done, &landed, row))
        }))
        .unwrap_or_else(|_| Done {
            outcome: BatchOutcome::Failed { reason: "This item could not be opened.".into() },
            keys: None,
        });
        // `set` before the lock, so a thread that looked under the lock and found it missing is woken.
        let _ = done[at].set(result);
        let _guard = landed.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        landed.1.notify_all();
    };
    std::thread::scope(|scope| {
        // A thread the system won't start leaves its rows to the others: the caller's own works through all of them.
        for _ in 1..threads {
            if std::thread::Builder::new().spawn_scoped(scope, work).is_err() {
                break;
            }
        }
        work();
    });
    Ok(done.into_iter().map(|cell| cell.into_inner().expect("every row is opened").outcome).collect())
}

/* A row of the batch once it is done: claimed in order, so it is opened or being opened by another thread. */
fn wait_for<'a>(done: &'a [OnceLock<Done>], landed: &(Mutex<()>, Condvar), row: usize) -> &'a Done {
    if let Some(found) = done[row].get() {
        return found;
    }
    let mut guard = landed.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    loop {
        if let Some(found) = done[row].get() {
            return found;
        }
        guard = landed.1.wait(guard).unwrap_or_else(|poisoned| poisoned.into_inner());
    }
}

/* What a row of the batch opens its children under once it is done: its own, or what was held for it. */
fn keys_of(batch: &OpenBatch, row: usize, done: &Done) -> Keys {
    done.keys.clone().unwrap_or_else(|| {
        batch.rows[row].held.map(|at| Keys::from(&batch.held[at as usize])).unwrap_or_default()
    })
}

/* The key a row is wrapped under at `epoch`, as `Vault.parentKey` and `parentKeyFor` find it. */
fn parent_key(batch: &OpenBatch, parent: &Keys, row: &BatchRow, epoch: u64) -> CoreResult<Vec<u8>> {
    if row.parent == BatchParent::Workspace {
        return batch
            .workspace_key
            .as_ref()
            .map(|key| key.to_vec())
            .ok_or_else(|| input("Workspace not opened"));
    }
    // A rotation here re-keyed the parent and hasn't reached this row: still wrapped under the key before.
    if let Some(rotation) = &parent.rotation {
        if rotation.epoch != epoch && rotation.previous_epoch == epoch {
            return Ok(rotation.key.to_vec());
        }
    }
    // Someone else's key change reached the parent and not this row yet: the parent's key from before.
    if let Some(previous) = &parent.previous {
        if previous.epoch == epoch {
            return Ok(previous.key.to_vec());
        }
    }
    parent.key.as_ref().map(|key| key.to_vec()).ok_or_else(|| input("Open the containing folder first."))
}

fn open_one<'a>(batch: &'a OpenBatch, at: usize, wait: impl Fn(usize) -> &'a Done) -> Done {
    let row = &batch.rows[at];
    let parent = match row.parent {
        BatchParent::Workspace => Keys::default(),
        BatchParent::Row { index } => keys_of(batch, index as usize, wait(index as usize)),
        BatchParent::Held { index } => Keys::from(&batch.held[index as usize]),
    };
    match open_row(batch, row, &parent) {
        Ok((outcome, keys)) => Done { outcome, keys: Some(keys) },
        Err(error) => Done { outcome: BatchOutcome::Failed { reason: error.to_string() }, keys: None },
    }
}

/* One row, through the per-row functions, and what the rows under it then open under. */
fn open_row(batch: &OpenBatch, row: &BatchRow, parent: &Keys) -> CoreResult<(BatchOutcome, Keys)> {
    let parent_id = row.parent_id.clone().unwrap_or_else(|| row.workspace_id.clone());
    let ctx = |parent_key_epoch: u64, key_epoch: u64| NodeKeyContext {
        workspace_id: row.workspace_id.clone(),
        node_id: row.node_id.clone(),
        parent_id: parent_id.clone(),
        parent_key_epoch,
        key_epoch,
    };
    let under = parent_key(batch, parent, row, row.parent_key_epoch)?;
    let key = SecretBytes::new(node_open(
        ctx(row.parent_key_epoch, row.key_epoch),
        under,
        decode("value", &row.key_envelope, None)?,
    )?);
    let metadata = metadata_open(
        MetadataContext {
            workspace_id: row.workspace_id.clone(),
            node_id: row.node_id.clone(),
            metadata_version: row.metadata_version,
        },
        key.to_vec(),
        decode("value", &row.metadata_envelope, None)?,
    )?;
    let version = row.version.as_ref().and_then(|version| {
        let envelope = decode("value", &version.envelope, None).ok()?;
        let ctx = VersionContext {
            workspace_id: row.workspace_id.clone(),
            node_id: row.node_id.clone(),
            version_id: version.version_id.clone(),
            object_id: version.object_id.clone(),
        };
        version_open(ctx, version.suite, key.to_vec(), envelope, version.row_size).ok()
    });
    let content_size = version.as_ref().map(|opened| opened.plaintext_size);
    let thumbnail = version.is_some_and(|opened| opened.thumbnail_bytes > 0);
    // The key from before a key change, when it opens: under the parent's key at its own parent epoch.
    let before = |previous: &BatchPrevious| -> Option<SecretBytes> {
        let under = parent_key(batch, parent, row, previous.parent_key_epoch).ok()?;
        let envelope = decode("value", &previous.envelope, None).ok()?;
        node_open(ctx(previous.parent_key_epoch, previous.key_epoch), under, envelope)
            .ok()
            .map(SecretBytes::new)
    };
    let own = row.held.map(|at| Keys::from(&batch.held[at as usize])).unwrap_or_default();
    let previous = match batch.previous_keys {
        PreviousKeys::Rotation { confirmed } => {
            let held_at_epoch = own.rotation.as_ref().is_some_and(|rotation| rotation.epoch == row.key_epoch);
            if !row.folder || (confirmed && held_at_epoch) {
                PreviousAfter::Unchanged
            } else {
                let opened = row
                    .previous
                    .as_ref()
                    .filter(|_| row.parent_id.is_some())
                    .and_then(|previous| before(previous).map(|key| (previous.key_epoch, key)))
                    .filter(|(_, previous)| previous[..] != key[..]);
                match opened {
                    Some((previous_epoch, previous)) => {
                        PreviousAfter::Set { epoch: row.key_epoch, previous_epoch, key: previous }
                    }
                    None if confirmed => PreviousAfter::Unchanged,
                    None => PreviousAfter::Cleared,
                }
            }
        }
        PreviousKeys::Kept => {
            let opened = row
                .previous
                .as_ref()
                .filter(|previous| previous.key_epoch != row.key_epoch)
                .and_then(|previous| before(previous).map(|key| (previous.key_epoch, key)));
            match opened {
                Some((previous_epoch, previous)) => {
                    PreviousAfter::Set { epoch: row.key_epoch, previous_epoch, key: previous }
                }
                None => PreviousAfter::Cleared,
            }
        }
    };
    let mut keys = Keys { key: Some(key.clone()), rotation: own.rotation, previous: own.previous };
    match (&previous, batch.previous_keys) {
        (PreviousAfter::Unchanged, _) => {}
        (PreviousAfter::Cleared, PreviousKeys::Rotation { .. }) => keys.rotation = None,
        (PreviousAfter::Cleared, PreviousKeys::Kept) => keys.previous = None,
        (PreviousAfter::Set { epoch, previous_epoch, key }, PreviousKeys::Rotation { .. }) => {
            keys.rotation =
                Some(HeldRotation { epoch: *epoch, previous_epoch: *previous_epoch, key: key.clone() })
        }
        (PreviousAfter::Set { previous_epoch, key, .. }, PreviousKeys::Kept) => {
            keys.previous = Some(HeldPrevious { epoch: *previous_epoch, key: key.clone() })
        }
    }
    Ok((BatchOutcome::Opened { key, metadata, content_size, thumbnail, previous }, keys))
}

impl std::fmt::Debug for BatchOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BatchOutcome::Opened { metadata, content_size, .. } => f
                .debug_struct("Opened")
                .field("metadata", metadata)
                .field("content_size", content_size)
                .finish_non_exhaustive(),
            BatchOutcome::Failed { reason } => f.debug_struct("Failed").field("reason", reason).finish(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::drive::{metadata_seal, node_wrap, version_reseal, version_seal, ContentKey};
    use crate::primitives::bytes::{base64url_decode, encode, random};
    use crate::primitives::error::CoreError;
    use rand::rngs::StdRng;
    use rand::{Rng, SeedableRng};

    const WS: &str = "11111111-1111-4111-8111-111111111111";

    fn id(n: usize) -> String {
        format!("{:08x}-0000-4000-8000-{:012x}", n, n)
    }

    fn named(name: &str) -> NodeMetadata {
        NodeMetadata {
            name: name.into(),
            mime: None,
            size: Some(7),
            modified: None,
            attributes: Default::default(),
        }
    }

    /* A byte of the sealed bytes flipped: still canonical base64url, never opens. */
    fn damaged(envelope: &[u8]) -> String {
        let mut bytes = envelope.to_vec();
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
        encode(&bytes)
    }

    /* A node as a test builds it: its key and epoch, and the key it had before when it was re-keyed. */
    #[derive(Clone)]
    struct Node {
        key: Vec<u8>,
        epoch: u64,
        before: Option<(u64, Vec<u8>)>,
    }

    struct Built {
        row: BatchRow,
    }

    /* A row sealed as a writer seals it: under `parent` at `parent_epoch`, its metadata under its own key. */
    #[allow(clippy::too_many_arguments)]
    fn seal_row(
        n: usize,
        parent: Option<(usize, &Node)>,
        workspace_key: &[u8],
        parent_epoch: u64,
        node: &Node,
        folder: bool,
        at: BatchParent,
        held: Option<u32>,
    ) -> Built {
        let parent_id = parent.map(|(p, _)| id(p));
        let wrap_under = match parent {
            None => workspace_key.to_vec(),
            Some((_, p)) if p.epoch == parent_epoch => p.key.clone(),
            Some((_, p)) => {
                p.before.as_ref().filter(|(e, _)| *e == parent_epoch).expect("a key at that epoch").1.clone()
            }
        };
        let ctx = NodeKeyContext {
            workspace_id: WS.into(),
            node_id: id(n),
            parent_id: parent_id.clone().unwrap_or_else(|| WS.into()),
            parent_key_epoch: parent_epoch,
            key_epoch: node.epoch,
        };
        let key_envelope = encode(&node_wrap(ctx, wrap_under, node.key.clone()).unwrap());
        let mctx = MetadataContext { workspace_id: WS.into(), node_id: id(n), metadata_version: 1 };
        let metadata_envelope =
            encode(&metadata_seal(mctx, node.key.clone(), named(&format!("item {n}"))).unwrap());
        // A re-keyed node serves its key from before under its parent's current key.
        let previous = node.before.as_ref().map(|(epoch, key)| {
            let ctx = NodeKeyContext {
                workspace_id: WS.into(),
                node_id: id(n),
                parent_id: parent_id.clone().unwrap_or_else(|| WS.into()),
                parent_key_epoch: parent.map_or(1, |(_, p)| p.epoch),
                key_epoch: *epoch,
            };
            let under = parent.map_or(workspace_key.to_vec(), |(_, p)| p.key.clone());
            BatchPrevious {
                envelope: encode(&node_wrap(ctx, under, key.clone()).unwrap()),
                key_epoch: *epoch,
                parent_key_epoch: parent.map_or(1, |(_, p)| p.epoch),
            }
        });
        Built {
            row: BatchRow {
                workspace_id: WS.into(),
                node_id: id(n),
                parent_id,
                folder,
                key_epoch: node.epoch,
                parent_key_epoch: parent_epoch,
                key_envelope,
                metadata_version: 1,
                metadata_envelope,
                version: None,
                previous,
                parent: at,
                held,
            },
        }
    }

    fn version(n: usize, node_key: &[u8], suite: u32, size: u64) -> BatchVersion {
        let ctx = VersionContext {
            workspace_id: WS.into(),
            node_id: id(n),
            version_id: id(n + 1_000_000),
            object_id: id(n + 2_000_000),
        };
        let envelope = match suite {
            3 => {
                version_seal(ctx.clone(), node_key.to_vec(), random(32), size, n as u32 % 2 * 700)
                    .unwrap()
                    .envelope
            }
            _ => version_reseal(
                ctx.clone(),
                1,
                node_key.to_vec(),
                ContentKey {
                    key: random(32).into(),
                    plaintext_size: size,
                    thumbnail_bytes: 0,
                    thumbnail_hash: None,
                },
            )
            .unwrap(),
        };
        BatchVersion {
            version_id: ctx.version_id,
            object_id: ctx.object_id,
            suite,
            envelope: encode(&envelope),
            row_size: (suite == 1).then_some(size),
        }
    }

    /*
     * The per-row path as the apps run it today, written out apart from `open_batch`: in the batch's order, each row
     * through the exported per-row functions (base64url_decode, node_open, metadata_open, version_open), filed into a
     * table before the next, its parent key found as `Vault.parentKey` (iPhone, Mac) and `parentKeyFor` (Android) find it.
     */
    fn one_at_a_time(batch: &OpenBatch) -> Vec<BatchOutcome> {
        #[derive(Clone, Default)]
        struct Entry {
            key: Option<Vec<u8>>,
            rotation: Option<(u64, u64, Vec<u8>)>,
            previous: Option<(u64, Vec<u8>)>,
        }
        let held: Vec<Entry> = batch
            .held
            .iter()
            .map(|h| Entry {
                key: h.key.as_ref().map(|k| k.to_vec()),
                rotation: h.rotation.as_ref().map(|r| (r.epoch, r.previous_epoch, r.key.to_vec())),
                previous: h.previous.as_ref().map(|p| (p.epoch, p.key.to_vec())),
            })
            .collect();
        let mut filed: Vec<Option<Entry>> = vec![None; batch.rows.len()];
        let own = |i: usize, filed: &Vec<Option<Entry>>| -> Entry {
            filed[i]
                .clone()
                .unwrap_or_else(|| batch.rows[i].held.map(|h| held[h as usize].clone()).unwrap_or_default())
        };
        let mut out = Vec::new();
        for (i, row) in batch.rows.iter().enumerate() {
            let parent = match row.parent {
                BatchParent::Workspace => None,
                BatchParent::Row { index } => Some(own(index as usize, &filed)),
                BatchParent::Held { index } => Some(held[index as usize].clone()),
            };
            let parent_key = |epoch: u64| -> Result<Vec<u8>, CoreError> {
                let Some(p) = &parent else {
                    return batch
                        .workspace_key
                        .as_ref()
                        .map(|k| k.to_vec())
                        .ok_or_else(|| input("Workspace not opened"));
                };
                if let Some((e, pe, k)) = &p.rotation {
                    if *e != epoch && *pe == epoch {
                        return Ok(k.clone());
                    }
                }
                if let Some((e, k)) = &p.previous {
                    if *e == epoch {
                        return Ok(k.clone());
                    }
                }
                p.key.clone().ok_or_else(|| input("Open the containing folder first."))
            };
            let parent_id = row.parent_id.clone().unwrap_or_else(|| row.workspace_id.clone());
            let ctx = |pe: u64, e: u64| NodeKeyContext {
                workspace_id: row.workspace_id.clone(),
                node_id: row.node_id.clone(),
                parent_id: parent_id.clone(),
                parent_key_epoch: pe,
                key_epoch: e,
            };
            let opened = (|| -> Result<(Vec<u8>, NodeMetadata), CoreError> {
                let key = node_open(
                    ctx(row.parent_key_epoch, row.key_epoch),
                    parent_key(row.parent_key_epoch)?,
                    base64url_decode(row.key_envelope.clone())?,
                )?;
                let metadata = metadata_open(
                    MetadataContext {
                        workspace_id: row.workspace_id.clone(),
                        node_id: row.node_id.clone(),
                        metadata_version: row.metadata_version,
                    },
                    key.clone(),
                    base64url_decode(row.metadata_envelope.clone())?,
                )?;
                Ok((key, metadata))
            })();
            let (key, metadata) = match opened {
                Ok(done) => done,
                Err(error) => {
                    out.push(BatchOutcome::Failed { reason: error.to_string() });
                    continue;
                }
            };
            let version = row.version.as_ref().and_then(|v| {
                let envelope = base64url_decode(v.envelope.clone()).ok()?;
                let ctx = VersionContext {
                    workspace_id: row.workspace_id.clone(),
                    node_id: row.node_id.clone(),
                    version_id: v.version_id.clone(),
                    object_id: v.object_id.clone(),
                };
                version_open(ctx, v.suite, key.clone(), envelope, v.row_size).ok()
            });
            let content_size = version.as_ref().map(|c| c.plaintext_size);
            let thumbnail = version.is_some_and(|c| c.thumbnail_bytes > 0);
            let before = |p: &BatchPrevious| -> Option<Vec<u8>> {
                node_open(
                    ctx(p.parent_key_epoch, p.key_epoch),
                    parent_key(p.parent_key_epoch).ok()?,
                    base64url_decode(p.envelope.clone()).ok()?,
                )
                .ok()
            };
            let mut entry = own(i, &filed);
            entry.key = Some(key.clone());
            let previous = match batch.previous_keys {
                // Vault.keepPreviousKey, as the iPhone and the Mac run it.
                PreviousKeys::Rotation { confirmed } => 'keep: {
                    if !row.folder {
                        break 'keep PreviousAfter::Unchanged;
                    }
                    let mut after = PreviousAfter::Unchanged;
                    if confirmed {
                        if entry.rotation.as_ref().is_some_and(|(e, _, _)| *e == row.key_epoch) {
                            break 'keep PreviousAfter::Unchanged;
                        }
                    } else {
                        entry.rotation = None;
                        after = PreviousAfter::Cleared;
                    }
                    let Some(p) = row.previous.as_ref().filter(|_| row.parent_id.is_some()) else {
                        break 'keep after;
                    };
                    match before(p).filter(|k| *k != key) {
                        Some(k) => {
                            entry.rotation = Some((row.key_epoch, p.key_epoch, k.clone()));
                            PreviousAfter::Set {
                                epoch: row.key_epoch,
                                previous_epoch: p.key_epoch,
                                key: k.into(),
                            }
                        }
                        None => after,
                    }
                }
                // Vault.open and NodeCache.keepPrevious, as Android runs them.
                PreviousKeys::Kept => {
                    match row
                        .previous
                        .as_ref()
                        .filter(|p| p.key_epoch != row.key_epoch)
                        .and_then(|p| before(p).map(|k| (p.key_epoch, k)))
                    {
                        Some((e, k)) => {
                            entry.previous = Some((e, k.clone()));
                            PreviousAfter::Set { epoch: row.key_epoch, previous_epoch: e, key: k.into() }
                        }
                        None => {
                            entry.previous = None;
                            PreviousAfter::Cleared
                        }
                    }
                }
            };
            filed[i] = Some(entry);
            out.push(BatchOutcome::Opened { key: key.into(), metadata, content_size, thumbnail, previous });
        }
        out
    }

    fn same(a: &BatchOutcome, b: &BatchOutcome) -> bool {
        match (a, b) {
            (
                BatchOutcome::Opened { key: k1, metadata: m1, content_size: c1, thumbnail: t1, previous: p1 },
                BatchOutcome::Opened { key: k2, metadata: m2, content_size: c2, thumbnail: t2, previous: p2 },
            ) => {
                k1[..] == k2[..]
                    && m1 == m2
                    && c1 == c2
                    && t1 == t2
                    && match (p1, p2) {
                        (PreviousAfter::Unchanged, PreviousAfter::Unchanged) => true,
                        (PreviousAfter::Cleared, PreviousAfter::Cleared) => true,
                        (
                            PreviousAfter::Set { epoch: e1, previous_epoch: q1, key: x1 },
                            PreviousAfter::Set { epoch: e2, previous_epoch: q2, key: x2 },
                        ) => e1 == e2 && q1 == q2 && x1[..] == x2[..],
                        _ => false,
                    }
            }
            (BatchOutcome::Failed { reason: r1 }, BatchOutcome::Failed { reason: r2 }) => r1 == r2,
            _ => false,
        }
    }

    /*
     * A drive of 1,500 rows as a feed hands them, parents first: folders a few levels deep, files with suite 3
     * and suite 1 versions, folders re-keyed with rows still under their key from before, damaged envelopes of every
     * kind, folders the app already holds (outside the batch) and rows it held before that don't open now.
     */
    fn generated(seed: u64, previous_keys: PreviousKeys) -> OpenBatch {
        let mut rng = StdRng::seed_from_u64(seed);
        let workspace_key = random(32);
        let mut nodes: Vec<Node> = Vec::new();
        let mut held: Vec<HeldKeys> = Vec::new();
        let mut rows: Vec<BatchRow> = Vec::new();
        // Where each node is: a row of the batch, or held by the app.
        let mut place: Vec<BatchParent> = Vec::new();
        let mut folders: Vec<usize> = Vec::new();
        let mut depth: Vec<usize> = Vec::new();
        for n in 0..1_500 {
            let folder = n == 0 || rng.gen_bool(0.2);
            let rekeyed = folder && n > 0 && rng.gen_bool(0.1);
            let node = Node {
                key: random(32),
                epoch: if rekeyed { 2 } else { 1 },
                before: rekeyed.then(|| (1, random(32))),
            };
            let parent = (n > 0).then(|| {
                // Any folder up to seven deep: the tree grows deep as well as wide.
                loop {
                    let folder = folders[rng.gen_range(0..folders.len())];
                    if depth[folder] < 7 {
                        break folder;
                    }
                }
            });
            let parent_node = parent.map(|p| (p, nodes[p].clone()));
            // A row the key change hasn't reached yet is still wrapped under its parent's key from before.
            let parent_epoch = match &parent_node {
                Some((_, p)) if p.before.is_some() && rng.gen_bool(0.5) => 1,
                Some((_, p)) => p.epoch,
                None => 1,
            };
            let at = match parent {
                None => BatchParent::Workspace,
                Some(p) => place[p],
            };
            // The first folders are held by the app already: the batch's rows under them name what it holds.
            let outside = folder && n > 0 && n < 40 && depth[parent.unwrap()] < 2;
            let mut built = seal_row(
                n,
                parent_node.as_ref().map(|(p, node)| (*p, node)),
                &workspace_key,
                parent_epoch,
                &node,
                folder,
                at,
                None,
            );
            if !folder {
                let pick: f64 = rng.gen();
                built.row.version = if pick < 0.5 {
                    Some(version(n, &node.key, 3, rng.gen_range(0..1u64 << 40)))
                } else if pick < 0.6 {
                    Some(version(n, &node.key, 1, rng.gen_range(0..1u64 << 30)))
                } else if pick < 0.65 {
                    // A version envelope that doesn't open: the row opens all the same, with no size.
                    let mut v = version(n, &node.key, 3, 9);
                    v.envelope = damaged(&base64url_decode(v.envelope).unwrap());
                    Some(v)
                } else {
                    None
                };
            }
            let damage: f64 = rng.gen();
            let mut held_before = None;
            if !outside && n > 0 {
                if damage < 0.03 {
                    built.row.metadata_envelope =
                        damaged(&base64url_decode(built.row.metadata_envelope.clone()).unwrap());
                } else if damage < 0.05 {
                    built.row.key_envelope =
                        damaged(&base64url_decode(built.row.key_envelope.clone()).unwrap());
                    // Some of these the app held from before: what is under them still opens under that.
                    if folder && rng.gen_bool(0.5) {
                        held_before = Some(HeldKeys {
                            key: Some(node.key.clone().into()),
                            rotation: None,
                            previous: None,
                        });
                    }
                } else if damage < 0.06 {
                    built.row.key_envelope.push('=');
                } else if damage < 0.07 {
                    if let Some(previous) = built.row.previous.as_mut() {
                        previous.envelope = damaged(&base64url_decode(previous.envelope.clone()).unwrap());
                    }
                }
            }
            // A rotation this device runs on a re-keyed folder: held at its epoch, or at another.
            if rekeyed && rng.gen_bool(0.3) {
                let (epoch, previous_epoch) = if rng.gen_bool(0.5) { (2, 1) } else { (3, 2) };
                let entry = held_before.get_or_insert_with(HeldKeys::default);
                entry.rotation = Some(HeldRotation {
                    epoch,
                    previous_epoch,
                    key: node.before.as_ref().unwrap().1.clone().into(),
                });
            }
            if outside {
                held.push(HeldKeys {
                    key: Some(node.key.clone().into()),
                    rotation: None,
                    previous: node
                        .before
                        .as_ref()
                        .map(|(e, k)| HeldPrevious { epoch: *e, key: k.clone().into() }),
                });
                place.push(BatchParent::Held { index: held.len() as u32 - 1 });
            } else {
                if let Some(entry) = held_before {
                    held.push(entry);
                    built.row.held = Some(held.len() as u32 - 1);
                }
                place.push(BatchParent::Row { index: rows.len() as u32 });
                rows.push(built.row);
            }
            if folder {
                folders.push(n);
            }
            depth.push(parent.map_or(0, |p| depth[p] + 1));
            nodes.push(node);
        }
        OpenBatch { workspace_key: Some(workspace_key.into()), held, rows, previous_keys, parallelism: 0 }
    }

    #[test]
    fn a_batch_opens_exactly_what_the_rows_open_one_at_a_time() {
        for (seed, previous_keys) in [
            (1, PreviousKeys::Kept),
            (2, PreviousKeys::Rotation { confirmed: true }),
            (3, PreviousKeys::Rotation { confirmed: false }),
        ] {
            let batch = generated(seed, previous_keys);
            let expected = one_at_a_time(&batch);
            // Not vacuous: every kind of outcome is in it.
            let opened = expected.iter().filter(|o| matches!(o, BatchOutcome::Opened { .. })).count();
            let failed = expected.len() - opened;
            let sized = expected
                .iter()
                .filter(|o| matches!(o, BatchOutcome::Opened { content_size: Some(_), .. }))
                .count();
            let kept = expected
                .iter()
                .filter(|o| matches!(o, BatchOutcome::Opened { previous: PreviousAfter::Set { .. }, .. }))
                .count();
            let under_before = batch.rows.iter().zip(&expected).filter(|(row, outcome)| {
                matches!(outcome, BatchOutcome::Opened { .. })
                    && row.parent_key_epoch == 1
                    && row.parent_id.is_some()
                    && batch
                        .rows
                        .iter()
                        .any(|p| Some(&p.node_id) == row.parent_id.as_ref() && p.key_epoch == 2)
            });
            assert!(
                opened > 1_000 && failed > 30 && sized > 400 && kept > 10,
                "{seed}: {opened} {failed} {sized} {kept}"
            );
            assert!(under_before.count() > 10, "{seed}: rows open under their folder's key from before");
            for parallelism in [1, 3, 0] {
                let got = open_batch(OpenBatch { parallelism, ..batch.clone() }).unwrap();
                assert_eq!(got.len(), expected.len());
                for (at, (a, b)) in got.iter().zip(&expected).enumerate() {
                    assert!(
                        same(a, b),
                        "seed {seed}, parallelism {parallelism}, row {at}: {a:?} against {b:?}"
                    );
                }
            }
        }
    }

    /* A folder with three files, the second damaged; a second folder whose own key envelope is damaged, with a file. */
    fn small(damage_file: bool, damage_folder: bool, hold_folder: bool) -> (OpenBatch, Vec<Node>) {
        let workspace_key = random(32);
        let nodes: Vec<Node> = (0..7).map(|_| Node { key: random(32), epoch: 1, before: None }).collect();
        let mut held = Vec::new();
        let mut rows = Vec::new();
        let tree: [(usize, Option<usize>, bool); 7] = [
            (0, None, true),
            (1, Some(0), true),
            (2, Some(1), false),
            (3, Some(1), false),
            (4, Some(1), false),
            (5, Some(0), true),
            (6, Some(5), false),
        ];
        for (n, parent, folder) in tree {
            let at = parent.map_or(BatchParent::Workspace, |p| BatchParent::Row { index: p as u32 });
            let mut built =
                seal_row(n, parent.map(|p| (p, &nodes[p])), &workspace_key, 1, &nodes[n], folder, at, None);
            if n == 3 && damage_file {
                built.row.metadata_envelope =
                    damaged(&base64url_decode(built.row.metadata_envelope.clone()).unwrap());
            }
            if n == 5 && damage_folder {
                built.row.key_envelope = damaged(&base64url_decode(built.row.key_envelope.clone()).unwrap());
                if hold_folder {
                    held.push(HeldKeys {
                        key: Some(nodes[5].key.clone().into()),
                        rotation: None,
                        previous: None,
                    });
                    built.row.held = Some(0);
                }
            }
            rows.push(built.row);
        }
        (
            OpenBatch {
                workspace_key: Some(workspace_key.into()),
                held,
                rows,
                previous_keys: PreviousKeys::Kept,
                parallelism: 4,
            },
            nodes,
        )
    }

    #[test]
    fn a_damaged_envelope_fails_its_row_alone() {
        let (batch, nodes) = small(true, false, false);
        let outcomes = open_batch(batch).unwrap();
        for (n, outcome) in outcomes.iter().enumerate() {
            match outcome {
                BatchOutcome::Opened { key, metadata, .. } => {
                    assert_ne!(n, 3);
                    assert_eq!(key[..], nodes[n].key[..], "row {n} opened to its own key");
                    assert_eq!(metadata.name, format!("item {n}"));
                }
                BatchOutcome::Failed { .. } => assert_eq!(n, 3, "only the damaged row fails"),
            }
        }
    }

    #[test]
    fn a_folder_that_does_not_open_keeps_its_rows_under_the_key_held_before() {
        // Held from before: what is under it opens under that, as filing one row at a time leaves it.
        let (batch, nodes) = small(false, true, true);
        let outcomes = open_batch(batch).unwrap();
        assert!(matches!(outcomes[5], BatchOutcome::Failed { .. }));
        assert!(matches!(&outcomes[6], BatchOutcome::Opened { key, .. } if key[..] == nodes[6].key[..]));
        // Never held: nothing under it opens, and nothing beside it is touched.
        let (batch, _) = small(false, true, false);
        let outcomes = open_batch(batch).unwrap();
        assert!(
            matches!(&outcomes[6], BatchOutcome::Failed { reason } if reason == "Open the containing folder first.")
        );
        assert_eq!(outcomes.iter().filter(|o| matches!(o, BatchOutcome::Failed { .. })).count(), 2);
    }

    #[test]
    fn a_parent_the_app_holds_at_another_epoch_does_not_open_the_row() {
        // The parent is held at its new key; a row still under its key from before opens only with that key kept.
        let workspace_key = random(32);
        let folder = Node { key: random(32), epoch: 2, before: Some((1, random(32))) };
        let file = Node { key: random(32), epoch: 1, before: None };
        let row = seal_row(
            1,
            Some((0, &folder)),
            &workspace_key,
            1,
            &file,
            false,
            BatchParent::Held { index: 0 },
            None,
        )
        .row;
        let batch = |held: HeldKeys, previous_keys| OpenBatch {
            workspace_key: Some(workspace_key.clone().into()),
            held: vec![held],
            rows: vec![row.clone()],
            previous_keys,
            parallelism: 1,
        };
        let current = HeldKeys { key: Some(folder.key.clone().into()), rotation: None, previous: None };
        let opened = |outcome: &BatchOutcome| matches!(outcome, BatchOutcome::Opened { key, .. } if key[..] == file.key[..]);
        assert!(!opened(&open_batch(batch(current.clone(), PreviousKeys::Kept)).unwrap()[0]));
        let before = folder.before.clone().unwrap().1;
        let kept = HeldKeys {
            previous: Some(HeldPrevious { epoch: 1, key: before.clone().into() }),
            ..current.clone()
        };
        assert!(opened(&open_batch(batch(kept, PreviousKeys::Kept)).unwrap()[0]));
        let rotating = HeldKeys {
            rotation: Some(HeldRotation { epoch: 2, previous_epoch: 1, key: before.into() }),
            ..current
        };
        assert!(opened(&open_batch(batch(rotating, PreviousKeys::Rotation { confirmed: true })).unwrap()[0]));
    }

    #[test]
    fn a_batch_naming_a_later_parent_or_a_missing_held_key_is_refused() {
        let (mut batch, _) = small(false, false, false);
        batch.rows[2].parent = BatchParent::Row { index: 2 };
        assert!(matches!(open_batch(batch), Err(CoreError::Input(_))));
        let (mut batch, _) = small(false, false, false);
        batch.rows[2].parent = BatchParent::Held { index: 0 };
        assert!(matches!(open_batch(batch), Err(CoreError::Input(_))));
        let (mut batch, _) = small(false, false, false);
        batch.rows[2].held = Some(3);
        assert!(matches!(open_batch(batch), Err(CoreError::Input(_))));
    }

    #[test]
    fn no_print_of_an_outcome_shows_a_key() {
        let (batch, nodes) = small(false, false, false);
        let outcomes = open_batch(batch).unwrap();
        let printed = format!("{outcomes:?}");
        assert!(nodes.iter().all(|node| !crate::primitives::bytes::shows(&printed, &node.key)));
        assert!(!printed.contains("item 2"), "names stay out of prints");
    }
}
