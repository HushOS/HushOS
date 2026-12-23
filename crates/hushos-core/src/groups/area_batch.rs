//! A family folder's rows opened in one call
//! (docs/family-fast-open-design.md, 3.4), the session's
//! ([`AreaLedger::open_batch`]) and the ones read from the device
//! ([`AreaLedger::read_device_batch`]).
//!
//! The answers are the ones [`AreaLedger::open_listed_node`] gives called for
//! each row in the batch's order, because that is what decides them: every row
//! goes through it, under one hold of the ledger. Only the arithmetic is done
//! ahead, across the device's cores and without holding the ledger: each key
//! envelope is opened under the parent key it is likely wrapped under
//! ([`Unwrapped`]), and that is taken only where the ledger comes to the same
//! parent key itself. A guess that was wrong, or is out of date by then, is
//! opened again there. So nothing here says which key a row may open under,
//! which top folder is the family's or what is kept.
//!
//! Names and sizes open last, again without the ledger. A row whose key opened
//! is held whether or not its name does, as one by one.
//!
//! An item whose envelope opens under no key it should isn't looked for here:
//! that asks the server for its kept keys (`kept.rs`), one item at a time.

use crate::drive::batch::{BatchPrevious, BatchVersion};
use crate::drive::drive::{
    metadata_open, node_open_checked, previous_root_key_open, version_open, MetadataContext, NodeKeyContext,
    NodeMetadata, VersionContext,
};
use crate::groups::area_ledger::{AreaLedger, ServedNodeKey, NO_CHAIN};
use crate::primitives::bytes::{decode, SecretBytes};
use crate::primitives::error::{input, CoreResult};
use std::collections::HashMap;
use std::num::NonZeroUsize;
use zeroize::Zeroizing;

/* Fewer rows than this to a thread and starting it costs more than it saves: a row opens in a few microseconds. */
const ROWS_PER_THREAD: usize = 64;

type Key = Zeroizing<Vec<u8>>;

/// A family folder's row to open, its envelopes as the server serves them
/// (base64url).
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AreaRow {
    pub node_id: String,
    /// As served: none for the folder's top level, wrapped under the folder's own key.
    pub parent_id: Option<String>,
    pub key_epoch: u64,
    pub parent_key_epoch: u64,
    pub key_envelope: String,
    pub metadata_version: u64,
    pub metadata_envelope: String,
    /// The current version, when its size is to be read from its envelope.
    pub version: Option<BatchVersion>,
    /// The key from before a key change, when the row carries one.
    pub previous: Option<BatchPrevious>,
}

/// What became of one row of [`AreaLedger::open_batch`].
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum AreaRowOpened {
    Opened {
        key: SecretBytes,
        metadata: NodeMetadata,
        /// The current version's size from its envelope; none when it had no
        /// version to open, or that didn't open.
        content_size: Option<u64>,
    },
    /// Why it didn't: its key, its name or an envelope's encoding.
    Failed { reason: String },
}

/// What became of one row of [`AreaLedger::read_device_batch`]: never its key.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum DeviceRowRead {
    Read { metadata: NodeMetadata, content_size: Option<u64> },
    Failed { reason: String },
}

impl std::fmt::Debug for AreaRowOpened {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AreaRowOpened::Opened { metadata, content_size, .. } => f
                .debug_struct("Opened")
                .field("metadata", metadata)
                .field("content_size", content_size)
                .finish_non_exhaustive(),
            AreaRowOpened::Failed { reason } => f.debug_struct("Failed").field("reason", reason).finish(),
        }
    }
}

/// A row's key envelopes opened ahead, each with the parent key it opened
/// under. What an envelope opens to depends on that key and the row alone, so
/// the ledger takes one where it comes to the same parent key, and opens the
/// envelope itself where it doesn't.
#[derive(Default)]
pub(crate) struct Unwrapped {
    current: Option<(Key, Key)>,
    previous: Option<(Key, Key)>,
}

impl Unwrapped {
    pub(crate) fn current(&self, ctx: &NodeKeyContext, under: &[u8], envelope: &[u8]) -> CoreResult<Vec<u8>> {
        match &self.current {
            Some((ahead, key)) if ahead[..] == *under => Ok(key.to_vec()),
            _ => node_open_checked(ctx, under, envelope),
        }
    }

    pub(crate) fn previous(
        &self,
        area_root: bool,
        ctx: &NodeKeyContext,
        under: &[u8],
        envelope: &[u8],
    ) -> CoreResult<Vec<u8>> {
        match &self.previous {
            Some((ahead, key)) if ahead[..] == *under => Ok(key.to_vec()),
            _ => previous_open(area_root, ctx, under, envelope),
        }
    }
}

/* An area root's previous key under the new area key is option A's, under its own label; one a Drive
 * batch kept is a plain node key, as every other node's is. */
fn previous_open(
    area_root: bool,
    ctx: &NodeKeyContext,
    under: &[u8],
    envelope: &[u8],
) -> CoreResult<Vec<u8>> {
    if envelope.len() != 72 {
        return Err(input("Invalid key envelope."));
    }
    if area_root {
        return previous_root_key_open(ctx.clone(), under.to_vec(), envelope.to_vec())
            .or_else(|_| node_open_checked(ctx, under, envelope));
    }
    node_open_checked(ctx, under, envelope)
}

/// What the ledger held for a row before the batch, to open it ahead with.
#[derive(Default)]
pub(crate) struct AheadKeys {
    /* The row's own key, where the ledger will answer with it and open nothing. */
    pub(crate) held: Option<Key>,
    /* The key its envelope is wrapped under, and the one its previous envelope is. */
    pub(crate) parent: Option<Key>,
    pub(crate) previous_parent: Option<Key>,
    pub(crate) area_root: bool,
}

/* A row's place in the batch, and what opening it ahead gave. */
struct Ahead {
    unwrapped: Unwrapped,
    held: Option<Key>,
}

/* `work` for each of `items`, in order, on at most `threads` threads, the caller's own included. */
fn each<T: Sync, R: Send>(items: &[T], threads: usize, work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = threads.min(items.len().div_ceil(ROWS_PER_THREAD)).max(1);
    let share = items.len().div_ceil(threads).max(1);
    std::thread::scope(|scope| {
        let mut shares = items.chunks(share);
        let own = shares.next().unwrap_or_default();
        let others: Vec<_> = shares
            .map(|share| {
                let work = &work;
                let run = move || share.iter().map(work).collect::<Vec<R>>();
                // A thread the system won't start leaves its share to the caller.
                (share, std::thread::Builder::new().spawn_scoped(scope, run).ok())
            })
            .collect();
        let mut out: Vec<R> = own.iter().map(&work).collect();
        for (share, thread) in others {
            match thread.map(|thread| thread.join()) {
                Some(Ok(done)) => out.extend(done),
                Some(Err(panic)) => std::panic::resume_unwind(panic),
                None => out.extend(share.iter().map(&work)),
            }
        }
        out
    })
}

fn threads_of(parallelism: u32) -> usize {
    match parallelism {
        0 => std::thread::available_parallelism().map_or(1, NonZeroUsize::get),
        limit => limit as usize,
    }
}

impl AreaRow {
    /* As the ledger takes it: an envelope that doesn't decode opens under nothing, as a damaged one. */
    fn served(&self, workspace_id: &str) -> ServedNodeKey {
        let bytes = |value: &str| decode("value", value, None).unwrap_or_else(|_| vec![0]);
        ServedNodeKey {
            node_id: self.node_id.clone(),
            parent_id: self.parent_id.clone().unwrap_or_else(|| workspace_id.to_string()),
            parent_key_epoch: self.parent_key_epoch,
            key_epoch: self.key_epoch,
            key_envelope: bytes(&self.key_envelope),
            prev_key_envelope: self
                .previous
                .as_ref()
                .filter(|previous| !previous.envelope.is_empty())
                .map(|previous| bytes(&previous.envelope)),
            prev_key_epoch: self.previous.as_ref().map(|previous| previous.key_epoch),
            prev_parent_key_epoch: self.previous.as_ref().map(|previous| previous.parent_key_epoch),
        }
    }

    /* Its name and size under its key. */
    fn read(&self, workspace_id: &str, key: &[u8]) -> CoreResult<(NodeMetadata, Option<u64>)> {
        let context = MetadataContext {
            workspace_id: workspace_id.to_string(),
            node_id: self.node_id.clone(),
            metadata_version: self.metadata_version,
        };
        let metadata = metadata_open(context, key.to_vec(), decode("value", &self.metadata_envelope, None)?)?;
        let size = self.version.as_ref().and_then(|version| {
            let context = VersionContext {
                workspace_id: workspace_id.to_string(),
                node_id: self.node_id.clone(),
                version_id: version.version_id.clone(),
                object_id: version.object_id.clone(),
            };
            let envelope = decode("value", &version.envelope, None).ok()?;
            version_open(context, version.suite, key.to_vec(), envelope, version.row_size)
                .ok()
                .map(|opened| opened.plaintext_size)
        });
        Ok((metadata, size))
    }
}

/* Every row's envelopes opened under the keys they are likely wrapped under: rows as deep in the
 * batch at once, each depth after the one above it. */
fn unwrap_ahead(
    workspace_id: &str,
    nodes: &[ServedNodeKey],
    mut keys: Vec<AheadKeys>,
    threads: usize,
) -> Vec<Unwrapped> {
    // The row each is under, where that comes before it in the batch: a later one isn't open yet.
    let mut at: HashMap<&str, usize> = HashMap::with_capacity(nodes.len());
    let mut depths: Vec<Vec<usize>> = vec![];
    let mut depth_of = vec![0; nodes.len()];
    let mut above: Vec<Option<usize>> = Vec::with_capacity(nodes.len());
    for (index, node) in nodes.iter().enumerate() {
        let parent = at.get(node.parent_id.as_str()).copied();
        depth_of[index] = parent.map_or(0, |parent| depth_of[parent] + 1);
        if depths.len() == depth_of[index] {
            depths.push(vec![]);
        }
        depths[depth_of[index]].push(index);
        above.push(parent);
        at.insert(&node.node_id, index);
    }
    let mut ahead: Vec<Option<Ahead>> = nodes.iter().map(|_| None).collect();
    for depth in depths {
        let jobs: Vec<(usize, AheadKeys)> =
            depth.into_iter().map(|index| (index, std::mem::take(&mut keys[index]))).collect();
        let done = each(&jobs, threads, |(index, keys)| {
            let parent = above[*index].and_then(|parent| Some((&nodes[parent], ahead[parent].as_ref()?)));
            unwrap_one(workspace_id, &nodes[*index], keys, parent)
        });
        for ((index, _), done) in jobs.into_iter().zip(done) {
            ahead[index] = Some(done);
        }
    }
    ahead.into_iter().map(|done| done.map(|done| done.unwrapped).unwrap_or_default()).collect()
}

fn unwrap_one(
    workspace_id: &str,
    node: &ServedNodeKey,
    keys: &AheadKeys,
    parent: Option<(&ServedNodeKey, &Ahead)>,
) -> Ahead {
    // The parent's key at `epoch`: as this batch opened it, as the ledger held it, or the parent's from before a key change.
    let under = |epoch: u64, held: &Option<Key>| -> Option<Key> {
        let current = parent.and_then(|(row, opened)| {
            opened
                .held
                .as_ref()
                .or(opened.unwrapped.current.as_ref().map(|(_, key)| key))
                .filter(|_| row.key_epoch == epoch)
        });
        let previous = || {
            parent.and_then(|(row, opened)| {
                opened
                    .unwrapped
                    .previous
                    .as_ref()
                    .map(|(_, key)| key)
                    .filter(|_| row.prev_key_epoch == Some(epoch))
            })
        };
        current.or(held.as_ref()).or_else(previous).cloned()
    };
    let context = |parent_key_epoch: u64, key_epoch: u64| NodeKeyContext {
        workspace_id: workspace_id.to_string(),
        node_id: node.node_id.clone(),
        parent_id: node.parent_id.clone(),
        parent_key_epoch,
        key_epoch,
    };
    let current = || {
        let under = under(node.parent_key_epoch, &keys.parent)?;
        let context = context(node.parent_key_epoch, node.key_epoch);
        let key = node_open_checked(&context, &under, &node.key_envelope).ok()?;
        Some((under, Zeroizing::new(key)))
    };
    let previous = || {
        let (envelope, epoch) = (node.prev_key_envelope.as_ref()?, node.prev_key_epoch?);
        let parent_epoch = node.prev_parent_key_epoch?;
        let under = under(parent_epoch, &keys.previous_parent)?;
        let key = previous_open(keys.area_root, &context(parent_epoch, epoch), &under, envelope).ok()?;
        Some((under, Zeroizing::new(key)))
    };
    let current = if keys.held.is_some() { None } else { current() };
    Ahead { unwrapped: Unwrapped { current, previous: previous() }, held: keys.held.clone() }
}

/* A row's key, name and size, or why it didn't open. */
type RowParts = CoreResult<(Key, NodeMetadata, Option<u64>)>;

impl AreaLedger {
    fn open_rows(&self, workspace_id: &str, rows: &[AreaRow], parallelism: u32) -> Vec<RowParts> {
        let threads = threads_of(parallelism);
        let nodes = each(rows, threads, |row| row.served(workspace_id));
        let keys = self.keys_ahead(workspace_id, &nodes);
        let ahead = unwrap_ahead(workspace_id, &nodes, keys, threads);
        #[cfg(test)]
        self.verified_hook();
        let (session, opened) = self.open_listed_nodes(workspace_id, &nodes, &ahead);
        #[cfg(test)]
        self.verified_hook();
        let jobs: Vec<_> = rows.iter().zip(opened).collect();
        let read = each(&jobs, threads, |(row, key)| {
            let key = key.as_ref().map_err(|error| error.clone())?;
            let (metadata, size) = row.read(workspace_id, key)?;
            Ok((key.clone(), metadata, size))
        });
        // The family refused, the folder let go of or the account locked while the names opened: none is handed out.
        if !self.still_opens(workspace_id, session) {
            return rows.iter().map(|_| Err(input(NO_CHAIN))).collect();
        }
        read
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// Rows of a family folder opened in one call, across the device's cores:
    /// each as [`AreaLedger::open_listed_node`] and [`metadata_open`] would open
    /// it, called one row at a time in this order, and the ledger is left as
    /// those calls would leave it. So a folder comes before what is in it.
    ///
    /// One row's failure is its own, and the rest go on. `parallelism` is the
    /// most threads to use, the caller's own included: 0 for every core.
    ///
    /// ```
    /// use hushos_core::*;
    /// # fn main() -> CoreResult<()> {
    /// let ledger = AreaLedger::new();
    /// let row = AreaRow {
    ///     node_id: "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e".into(), parent_id: None, key_epoch: 1, parent_key_epoch: 1,
    ///     key_envelope: base64url_encode(vec![0; 72]), metadata_version: 1, metadata_envelope: base64url_encode(vec![0; 60]),
    ///     version: None, previous: None,
    /// };
    /// // A folder no family opened here opens nothing.
    /// let opened = ledger.open_batch("80558a81-8dfc-8914-8447-0417b55e2ec5".into(), vec![row], 0);
    /// assert!(matches!(&opened[..], [AreaRowOpened::Failed { .. }]));
    /// # Ok(())
    /// # }
    /// ```
    pub fn open_batch(
        &self,
        workspace_id: String,
        rows: Vec<AreaRow>,
        parallelism: u32,
    ) -> Vec<AreaRowOpened> {
        self.open_rows(&workspace_id, &rows, parallelism)
            .into_iter()
            .map(|row| match row {
                Ok((key, metadata, content_size)) => {
                    AreaRowOpened::Opened { key: SecretBytes::new(key.to_vec()), metadata, content_size }
                }
                Err(error) => AreaRowOpened::Failed { reason: error.to_string() },
            })
            .collect()
    }

    /// Rows of a family open from the device ([`AreaLedger::open_device`]) read
    /// in one call, each as [`AreaLedger::read_device_node`] reads it: its name
    /// and details, never its key. Refused whole when the family isn't open from
    /// the device, or was let go of while the rows opened.
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let (family, folder) = ("0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a", "80558a81-8dfc-8914-8447-0417b55e2ec5");
    /// let read = ledger.read_device_batch(family.into(), folder.into(), vec![], 0);
    /// assert!(read.unwrap_err().to_string().contains(DEVICE_CLOSED));
    /// ```
    pub fn read_device_batch(
        &self,
        group_id: String,
        workspace_id: String,
        rows: Vec<AreaRow>,
        parallelism: u32,
    ) -> CoreResult<Vec<DeviceRowRead>> {
        // Its own ledger, so the session's is free while the rows open.
        let device = self.device_of(&group_id)?;
        let read = device.open_rows(&workspace_id, &rows, parallelism);
        self.still_the_device(&group_id, &device)?;
        Ok(read
            .into_iter()
            .map(|row| match row {
                Ok((_, metadata, content_size)) => DeviceRowRead::Read { metadata, content_size },
                Err(error) => DeviceRowRead::Failed { reason: error.to_string() },
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::drive::{metadata_seal, version_seal};
    use crate::groups::area_ledger::tests::{
        key, next_list, node, root_key, root_row, served, unlisted_at, writable_at, ROOT,
    };
    use crate::groups::area_ledger::DEVICE_CLOSED;
    use crate::groups::groups::tests::{AREA, GROUP};
    use crate::primitives::bytes::encode;
    use rand::rngs::StdRng;
    use rand::seq::SliceRandom;
    use rand::{Rng, SeedableRng};
    use std::sync::Arc;

    const NAME: &str = "beach.jpg";

    /* A listed node as a row, named under `key`. */
    fn row_of(node: ServedNodeKey, key: &[u8]) -> AreaRow {
        let context =
            MetadataContext { workspace_id: AREA.into(), node_id: node.node_id.clone(), metadata_version: 1 };
        let name = NodeMetadata {
            name: NAME.into(),
            mime: None,
            size: None,
            modified: None,
            attributes: Default::default(),
        };
        AreaRow {
            parent_id: (node.parent_id != AREA).then_some(node.parent_id),
            key_epoch: node.key_epoch,
            parent_key_epoch: node.parent_key_epoch,
            key_envelope: encode(&node.key_envelope),
            metadata_version: 1,
            metadata_envelope: encode(&metadata_seal(context, key.to_vec(), name).unwrap()),
            version: None,
            previous: node.prev_key_envelope.map(|envelope| BatchPrevious {
                envelope: encode(&envelope),
                key_epoch: node.prev_key_epoch.unwrap(),
                parent_key_epoch: node.prev_parent_key_epoch.unwrap(),
            }),
            node_id: node.node_id,
        }
    }

    fn random_key(rng: &mut StdRng) -> Vec<u8> {
        (0..32).map(|_| rng.gen()).collect()
    }

    /* A folder's keys, each at its epoch, the present one last. */
    type ByEpoch = Vec<(u64, Vec<u8>)>;

    /*
     * A folder of `count` items while a key change runs through it: some folders re-keyed, what they
     * hold under their old key or the new one; with `spoiled`, some envelopes damaged, some rows
     * naming another epoch or folder, twice, or before the folder they are in.
     */
    fn folder(count: u32, spoiled: bool, rng: &mut StdRng) -> Vec<AreaRow> {
        let mut keys: Vec<(u32, ByEpoch)> = vec![(ROOT, vec![(1, root_key(1)), (2, root_key(2))])];
        let mut rows = vec![row_of(root_row(2), &root_key(2))];
        for n in 2..count + 2 {
            let (parent, parent_keys) = keys[rng.gen_range(0..keys.len())].clone();
            let (under_epoch, under) = parent_keys.choose(rng).unwrap().clone();
            let own = random_key(rng);
            let mut listed = served(&node(n), &node(parent), under_epoch, 1, &under, &own);
            let mut own_keys = vec![(1, own.clone())];
            if under_epoch == parent_keys.last().unwrap().0 && parent_keys.len() > 1 && rng.gen_bool(0.3) {
                // Re-keyed with its folder: its old key under the folder's old one, beside the new.
                let (old_epoch, old_under) = &parent_keys[0];
                let old = served(&node(n), &node(parent), *old_epoch, 1, old_under, &own);
                let fresh = random_key(rng);
                listed = served(&node(n), &node(parent), under_epoch, 2, &under, &fresh);
                listed.prev_key_envelope = Some(old.key_envelope);
                listed.prev_key_epoch = Some(1);
                listed.prev_parent_key_epoch = Some(*old_epoch);
                own_keys.push((2, fresh));
            }
            let own = own_keys.last().unwrap().1.clone();
            if spoiled && rng.gen_bool(0.05) {
                match rng.gen_range(0..4) {
                    0 => listed.key_envelope[40] ^= 1,
                    1 => listed.parent_key_epoch = 3,
                    2 => listed.parent_id = node(count + 50),
                    _ => listed.key_envelope.truncate(8),
                }
            }
            let mut row = row_of(listed, &own);
            if spoiled && rng.gen_bool(0.05) {
                match rng.gen_range(0..3) {
                    0 => row.metadata_envelope = encode(&[7; 90]),
                    1 => row.key_envelope = "not base64url".into(),
                    _ => {
                        row.previous =
                            Some(BatchPrevious { envelope: "?".into(), key_epoch: 1, parent_key_epoch: 1 })
                    }
                }
            }
            rows.push(row);
            if rng.gen_bool(0.2) {
                keys.push((n, own_keys));
            }
        }
        if spoiled {
            for _ in 0..count / 20 {
                let (a, b) = (rng.gen_range(0..rows.len()), rng.gen_range(0..rows.len()));
                rows.swap(a, b);
                let twice = rows[a].clone();
                rows.insert(b, twice);
            }
        }
        rows
    }

    fn said(row: &RowParts) -> Result<(Vec<u8>, NodeMetadata, Option<u64>), String> {
        row.as_ref()
            .map(|(key, metadata, size)| (key.to_vec(), metadata.clone(), *size))
            .map_err(|error| error.to_string())
    }

    type Held = (Vec<Option<Vec<u8>>>, Result<Option<Vec<u8>>, String>);

    /* What a ledger holds of the folder afterwards: each item's keys by epoch, and what it may write with. */
    fn holds(ledger: &AreaLedger, count: u32) -> Vec<Held> {
        (1..count + 2)
            .map(|n| {
                let at = |epoch| ledger.key_at_epoch(AREA.into(), node(n), epoch).map(|key| key.to_vec());
                let writes = ledger
                    .writable_node_key(AREA.into(), node(n))
                    .map(|held| held.map(|held| held.key.to_vec()))
                    .map_err(|error| error.to_string());
                ((1..=2).map(at).collect(), writes)
            })
            .collect()
    }

    #[test]
    fn many_rows_at_once_come_to_what_they_come_to_one_at_a_time() {
        for seed in 0..6 {
            let mut rng = StdRng::seed_from_u64(seed);
            let rows = folder(700, seed > 0, &mut rng);
            let one_at_a_time = writable_at(1);
            next_list(&one_at_a_time);
            let expected: Vec<_> = rows
                .iter()
                .map(|row| {
                    let key = one_at_a_time
                        .open_listed_node(AREA.into(), row.served(AREA))
                        .map_err(|error| error.to_string())?;
                    let (metadata, size) = row.read(AREA, &key).map_err(|error| error.to_string())?;
                    Ok((key.to_vec(), metadata, size))
                })
                .collect();
            let opened = expected.iter().filter(|row| row.is_ok()).count();
            assert!(if seed == 0 { opened == rows.len() } else { opened < rows.len() }, "{seed}: {opened}");
            for threads in [1, 4] {
                let ledger = writable_at(1);
                next_list(&ledger);
                // Twice: the second time from what it holds.
                for round in 0..2 {
                    let got: Vec<_> = ledger.open_rows(AREA, &rows, threads).iter().map(said).collect();
                    if round == 0 {
                        assert!(got == expected, "seed {seed}, {threads} threads");
                        assert!(
                            holds(&ledger, 700) == holds(&one_at_a_time, 700),
                            "seed {seed}, {threads} threads"
                        );
                    } else if seed == 0 {
                        assert!(got == expected, "again, {threads} threads");
                    }
                }
            }
        }
    }

    /*
     * Opened ahead means the ledger isn't held for it: each row of a folder in the middle of a key
     * change is guessed right, so the ledger opens none of their envelopes itself.
     */
    #[test]
    fn every_row_an_honest_server_lists_is_opened_before_the_ledger_is_held() {
        let rows = folder(300, false, &mut StdRng::seed_from_u64(9));
        // As at a launch: nothing of the folder is held yet.
        let ledger = unlisted_at(2);
        let mut nodes: Vec<_> = rows.iter().map(|row| row.served(AREA)).collect();
        let ahead = unwrap_ahead(AREA, &nodes, ledger.keys_ahead(AREA, &nodes), 2);
        for node in &mut nodes {
            node.key_envelope = vec![0; 72];
            node.prev_key_envelope = node.prev_key_envelope.as_ref().map(|_| vec![0; 72]);
        }
        let (_, opened) = ledger.open_listed_nodes(AREA, &nodes, &ahead);
        assert_eq!(opened.iter().filter(|key| key.is_err()).count(), 0);
        for (row, key) in rows.iter().zip(opened) {
            assert_eq!(row.read(AREA, &key.unwrap()).unwrap().0.name, NAME);
        }
    }

    #[test]
    fn a_version_s_size_is_read_and_one_that_doesn_t_open_leaves_the_row_open() {
        let ledger = writable_at(1);
        let mut row = row_of(served(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1)), &key(1));
        let context = VersionContext {
            workspace_id: AREA.into(),
            node_id: node(2),
            version_id: node(20),
            object_id: node(21),
        };
        let sealed = version_seal(context, key(1), key(9), 4_096, 0).unwrap();
        row.version = Some(BatchVersion {
            version_id: node(20),
            object_id: node(21),
            suite: crate::drive::drive::CONTENT_SUITE,
            envelope: encode(&sealed.envelope),
            row_size: None,
        });
        let mut other = row.clone();
        other.version.as_mut().unwrap().version_id = node(22);
        let sizes: Vec<_> = ledger
            .open_batch(AREA.into(), vec![row, other], 0)
            .into_iter()
            .map(|row| match row {
                AreaRowOpened::Opened { content_size, .. } => content_size,
                AreaRowOpened::Failed { reason } => panic!("{reason}"),
            })
            .collect();
        assert_eq!(sizes, [Some(4_096), None]);
    }

    /*
     * The folder is listed again while a row in it is opened ahead, with the same present key and other
     * ones before it, or with other keys altogether: what was opened ahead is not what the ledger takes.
     */
    #[test]
    fn what_was_opened_ahead_counts_only_under_the_key_the_ledger_has_by_then() {
        let folder = |present: &[u8], before: &[u8]| {
            let mut row = served(&node(2), &node(ROOT), 1, 2, &root_key(1), present);
            let old = served(&node(2), &node(ROOT), 1, 1, &root_key(1), before);
            (row.prev_key_envelope, row.prev_key_epoch) = (Some(old.key_envelope), Some(1));
            row.prev_parent_key_epoch = Some(1);
            row
        };
        let in_it = || {
            let mut row = served(&node(3), &node(2), 2, 2, &key(2), &key(4));
            let old = served(&node(3), &node(2), 1, 1, &key(1), &key(3));
            (row.prev_key_envelope, row.prev_key_epoch) = (Some(old.key_envelope), Some(1));
            row.prev_parent_key_epoch = Some(1);
            row_of(row, &key(4))
        };
        let opened_after = |meanwhile: Option<ServedNodeKey>| {
            let ledger = writable_at(1);
            ledger.open_listed_node(AREA.into(), folder(&key(2), &key(1))).unwrap();
            if let Some(listed) = meanwhile {
                let at = Arc::clone(&ledger);
                ledger.once_verified(move || {
                    at.forget_node_key(AREA.into(), node(2));
                    at.open_listed_node(AREA.into(), listed).unwrap();
                });
            }
            let opened = ledger.open_rows(AREA, &[in_it()], 0).iter().map(said).next().unwrap();
            (opened.is_ok(), ledger.key_at_epoch(AREA.into(), node(3), 1).is_some())
        };
        assert_eq!(opened_after(None), (true, true));
        assert_eq!(opened_after(Some(folder(&key(2), &key(7)))), (true, false));
        assert_eq!(opened_after(Some(folder(&key(8), &key(7)))), (false, false));
    }

    type End = fn(&AreaLedger);

    /* Phones refuse, wipe and lock on other threads than the one that opens. */
    #[test]
    fn a_batch_a_refusal_a_wipe_or_a_lock_overtook_hands_out_nothing() {
        let ends: [(&str, End); 3] = [
            ("the family's list was refused", |ledger| ledger.uncommit(GROUP.into(), false)),
            ("the family was wiped", |ledger| {
                let absent = crate::account::device_record::FamilyGuard::Absent;
                let mut forgot =
                    ledger.forget_group(GROUP.into(), absent, "2026-12-23T00:00:00.000Z".into()).unwrap();
                while let Some(pin) = forgot.guard {
                    let held = crate::account::device_record::FamilyGuard::Held { pin };
                    forgot =
                        ledger.forget_group(GROUP.into(), held, "2026-12-23T00:00:00.000Z".into()).unwrap();
                }
            }),
            ("the account was locked", |ledger| ledger.clear()),
        ];
        let rows = folder(5, false, &mut StdRng::seed_from_u64(1));
        for (name, end) in ends {
            for while_names_open in [false, true] {
                let ledger = writable_at(2);
                let at = Arc::clone(&ledger);
                ledger.once_verified(move || {
                    if while_names_open {
                        let then = Arc::clone(&at);
                        at.once_verified(move || end(&then));
                    } else {
                        end(&at);
                    }
                });
                let opened = ledger.open_batch(AREA.into(), rows.clone(), 0);
                assert_eq!(opened.len(), rows.len());
                assert!(opened.iter().all(|row| matches!(row, AreaRowOpened::Failed { .. })), "{name}");
            }
        }
    }

    #[test]
    fn a_family_let_go_of_while_its_rows_open_from_the_device_shows_none() {
        let rows = folder(5, false, &mut StdRng::seed_from_u64(1));
        let ledger = AreaLedger::new();
        let signing = crate::primitives::signatures::signing_public_key_of(&[5; 32]).unwrap();
        ledger.open_account("00000001-abcd-4abc-8abc-abcdefabcdef".into(), signing, vec![9; 32]).unwrap();
        let open = || {
            let begun = ledger.begin_device(GROUP).unwrap();
            ledger.hold_device(GROUP, &begun, writable_at(2)).unwrap();
            ledger.device_of(GROUP).unwrap()
        };
        let read = || ledger.read_device_batch(GROUP.into(), AREA.into(), rows.clone(), 0);
        open();
        let shown = read().unwrap();
        assert!(shown
            .iter()
            .all(|row| matches!(row, DeviceRowRead::Read { metadata, .. } if metadata.name == NAME)));

        let session = Arc::clone(&ledger);
        open().once_verified(move || session.close_device(GROUP.into(), None));
        assert!(read().unwrap_err().to_string().contains(DEVICE_CLOSED));

        // Opened again meanwhile: what was read is from before that.
        let (session, again) = (Arc::clone(&ledger), writable_at(2));
        open().once_verified(move || {
            let begun = session.begin_device(GROUP).unwrap();
            session.hold_device(GROUP, &begun, again).unwrap();
        });
        assert!(read().unwrap_err().to_string().contains(DEVICE_CLOSED));

        // One folder of it, while its names open.
        let (session, device) = (Arc::clone(&ledger), open());
        let then = Arc::clone(&device);
        device.once_verified(move || {
            then.once_verified(move || session.close_device(GROUP.into(), Some(AREA.into())));
        });
        assert!(read().unwrap().iter().all(|row| matches!(row, DeviceRowRead::Failed { .. })));
    }
}
