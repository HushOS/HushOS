//! What the owner's device (a manager's, in a family folder) makes of the keys
//! and names the server kept when someone else's move or rename replaced them
//! (docs/drive-design.md, "Envelopes kept after a move or a rename").
//!
//! The twin of `judgeKept` in `packages/crypto/src/drive/kept.ts`, where the
//! rules are explained beside the code. `fixtures/kept-cases.md` states them,
//! and `fixtures/kept-cases.json` holds both to one answer. Change neither
//! twin alone.
//!
//! A page and the workspace's keys in, a verdict for each item out: nothing is
//! asked or sent here. The keys found stay in [`KeptKeys`], which wraps and
//! opens with them and never hands one out.

use crate::drive::drive::{
    metadata_read, metadata_words_open, node_open_checked, node_wrap_checked, previous_root_key_open,
    version_envelope_len, version_open, version_rekey_with, ContentKey, MetadataContext, MetadataRead,
    NodeKeyContext, NodeMetadata, VersionContext,
};
use crate::drive::links::{link_secret_open, LinkContext, LinkSecret};
use crate::drive::ring::HeldKey;
use crate::primitives::bytes::{decode, expect_len, SecretBytes, KEY_BYTES};
use crate::primitives::canonical::uuid;
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::sizes::KEY_ENVELOPE;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::Arc;
use zeroize::Zeroizing;

/* About a second of work on a phone; ten for an item asked for by itself. */
const TRIES: u32 = 20_000;
const TRIES_ALONE: u32 = 200_000;
pub(super) const SUITE: u32 = 1;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
pub(crate) const UNREADABLE: &str = "HushOS answered with something this app can’t read.";
const KEYS_CHANGED: &str = "This folder’s keys changed. Reload to continue.";
const NOTHING_OPENS: &str = "This item could not be opened. It may be damaged.";

/* ------------------------------------------------------------------ */
/* The page, as the server sends it (KeptPage, packages/drive/src/api.ts) */
/* ------------------------------------------------------------------ */

/* Null for a top folder, and never left out: a row that doesn't say where it is isn't one. */
fn said<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    Option::deserialize(deserializer)
}

#[derive(Deserialize)]
pub(super) struct Person {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Node {
    pub(super) id: String,
    #[serde(deserialize_with = "said")]
    pub(super) parent_id: Option<String>,
    pub(super) key_epoch: u64,
    pub(super) parent_key_epoch: u64,
    pub(super) key_envelope: String,
    pub(super) prev_key_envelope: Option<String>,
    pub(super) prev_key_epoch: Option<u64>,
    pub(super) prev_parent_key_epoch: Option<u64>,
    pub(super) metadata_version: u64,
    pub(super) metadata_envelope: String,
    pub(super) metadata_signer: Option<Person>,
    /* A key change carried this name as it was: no key is tried on it (rule 9). */
    #[serde(default)]
    pub(super) metadata_unopened: bool,
    pub(super) trashed_at: Option<String>,
    pub(super) change_seq: u64,
    pub(super) envelope_suite: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FormerKey {
    pub(super) key_epoch: u64,
    pub(super) key_envelope: String,
    pub(super) parent_id: String,
    pub(super) parent_key_epoch: u64,
    pub(super) replaced_by: Option<Person>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FormerName {
    pub(super) key_epoch: u64,
    pub(super) metadata_version: u64,
    pub(super) metadata_envelope: String,
    /* As `metadata_unopened`, for a name kept since. */
    #[serde(default)]
    pub(super) unopened: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Item {
    pub(super) node: Node,
    pub(super) needs_new_keys: bool,
    pub(super) keys: Vec<FormerKey>,
    pub(super) names: Vec<FormerName>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Step {
    pub(super) node_id: String,
    pub(super) key_epoch: u64,
    pub(super) key_envelope: String,
    #[serde(deserialize_with = "said")]
    pub(super) parent_id: Option<String>,
    pub(super) parent_key_epoch: u64,
    pub(super) previous: bool,
}

impl Node {
    pub(super) fn trashed(&self) -> bool {
        self.trashed_at.as_ref().is_some_and(|at| !at.is_empty())
    }
}

/* `above` and `cut` are required: a page that says neither can't be judged whole. */
#[derive(Deserialize)]
pub(super) struct Page {
    pub(super) items: Vec<Item>,
    pub(super) above: Vec<Item>,
    pub(super) steps: Vec<Step>,
    pub(super) cut: bool,
}

impl Page {
    /*
     * The page, refused whole where no honest server sent it (kept-cases.md, "Input"): two rows for one
     * item would have the key of one confirmed at the change number of the other. Ids are compared as
     * they are written, so each has to be the lower-case UUID its envelopes are bound to.
     */
    pub(super) fn read(page: &str, workspace_id: &str) -> CoreResult<Page> {
        // Straight into its rows: one item may have 20,000 of them around it.
        let page: Page = serde_json::from_str(page).map_err(|_| input(UNREADABLE))?;
        if page.is_whole(workspace_id) {
            Ok(page)
        } else {
            Err(input(UNREADABLE))
        }
    }

    pub(super) fn is_whole(&self, workspace_id: &str) -> bool {
        let id = |id: &str| uuid(id, "id").is_ok();
        let from_one = |number: u64| (1..=MAX_SAFE_INTEGER).contains(&number);
        let mut named = HashSet::from([workspace_id]);
        let mut items = self.items.iter().chain(&self.above);
        let tops = self.items.iter().chain(&self.above).filter(|item| item.node.parent_id.is_none()).count();
        id(workspace_id)
            && tops <= 1
            && items.all(|Item { node, keys, names, .. }| {
                let mut versions = HashSet::from([node.metadata_version]);
                id(&node.id)
                    && node.parent_id.as_deref().is_none_or(id)
                    && from_one(node.key_epoch)
                    && from_one(node.parent_key_epoch)
                    && from_one(node.metadata_version)
                    && from_one(node.change_seq)
                    && named.insert(&node.id)
                    && keys.iter().all(|key| {
                        id(&key.parent_id)
                            && from_one(key.key_epoch)
                            && from_one(key.parent_key_epoch)
                            && key.key_epoch <= node.key_epoch
                    })
                    && names.iter().all(|name| {
                        from_one(name.key_epoch)
                            && from_one(name.metadata_version)
                            && name.metadata_version < node.metadata_version
                            && versions.insert(name.metadata_version)
                    })
            })
            && self.steps.iter().all(|step| {
                id(&step.node_id)
                    && step.node_id != workspace_id
                    && step.parent_id.as_deref().is_none_or(id)
                    && from_one(step.key_epoch)
                    && from_one(step.parent_key_epoch)
            })
    }
}

/* ------------------------------------------------------------------ */
/* The answer                                                          */
/* ------------------------------------------------------------------ */

/// One version of the workspace's key, as the app holds it.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct KeptWorkspaceKey {
    pub version: u64,
    pub key: SecretBytes,
}

/// The family folder a page is of: the version of its key it is written
/// under, and its top folder's key as the family's member list names it. An
/// app never builds one: [`crate::AreaLedger::judge_kept`] does, from the
/// committed chain.
#[derive(Clone)]
pub struct KeptFamily {
    pub version: u64,
    pub top_key: SecretBytes,
}

/// What to do with an item's key before its new keys.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct KeptKeyRepair {
    /// Put the right key back, by a move that names the item's key epoch and
    /// `change_seq` and never `sameKey` ([`KeptKeys::put_back`]). False when
    /// nothing says which key is right, or, in a family folder, only a key that
    /// was taken away leads to it: the key change opens what is there with each.
    pub back: bool,
    /// The folders the key was kept from, sorted. Never somewhere to move it
    /// to: they may be shared with other people by now.
    pub from: Vec<String>,
    /// The folder the item is in never opens: it goes to the top folder.
    pub out: bool,
}

/// Why an item is left for a later look.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum KeptWait {
    /// A folder above it is repaired first.
    Folder,
    /// A key change has to finish.
    KeyChange,
    /// It, or a folder above it, is in the Trash.
    Trash,
    /// Sealed in a format from later than this app.
    Format,
    /// Too much for one page: ask for this item by itself.
    Alone,
}

/// What of an item nothing here opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum KeptLoss {
    Key,
    Name,
}

/// What to do with one item.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum KeptAnswer {
    /// Nothing is lost: confirm it with the verdict's `change_seq`.
    Confirm,
    /// In this order: `key` (its present one isn't right), `name` (the metadata
    /// version to seal again by a rename), and an ordinary key change when
    /// `new_keys`. Without one, read the page again and confirm. `by` is the
    /// one person whose write replaced what goes back, if it was one.
    Repair { key: Option<KeptKeyRepair>, name: Option<u64>, new_keys: bool, by: Option<String> },
    /// Not now.
    Wait { reason: KeptWait },
    /// Nothing here helps, and what is kept stays.
    Stuck { what: KeptLoss },
}

/// The answer for one of the page's items, as it was at `change_seq`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct KeptVerdict {
    pub id: String,
    pub change_seq: u64,
    pub answer: KeptAnswer,
}

/* ------------------------------------------------------------------ */
/* Judging                                                             */
/* ------------------------------------------------------------------ */

/* A key of an item or a folder, as opened. `writes`: in a family folder, whether it may be put back. */
struct Held {
    key: Zeroizing<Vec<u8>>,
    writes: bool,
}

/* An item, or the workspace, at an epoch (the web's `keptRef`). */
pub(super) type At = (String, u64);
/* Which of the held keys; one object however many wraps open to it, so keys are compared as opened. */
type Key = usize;

struct Wrap<'a> {
    node_id: &'a str,
    key_epoch: u64,
    /* None for one that is no envelope at all: it opens for nobody. */
    envelope: Option<Vec<u8>>,
    parent_id: &'a str,
    parent_key_epoch: u64,
    previous: bool,
    /* Each key that opened it, and what it opened to. */
    opened: Vec<(Key, Key)>,
    tried: HashSet<Key>,
}

impl Wrap<'_> {
    fn under(&self) -> At {
        (self.parent_id.to_owned(), self.parent_key_epoch)
    }
    fn of(&self) -> At {
        (self.node_id.to_owned(), self.key_epoch)
    }
}

struct Name {
    version: u64,
    under: Key,
    /* None for a name that opens and can't be read here, such as one with a later app's attributes. */
    metadata: Option<NodeMetadata>,
}

/* How it stands with the folder an item is in, from the top: the first one that isn't as it should be. */
#[derive(Clone, Copy, PartialEq, Eq)]
enum Standing {
    Good,
    RepairedFirst,
    NeverOpens,
    Trash,
    Format,
}

struct Judge<'a> {
    workspace_id: &'a str,
    family: Option<&'a KeptFamily>,
    /* Every item and folder of the page by id, in the page's order: the folders above first. */
    nodes: Vec<&'a Item>,
    node_at: HashMap<&'a str, usize>,
    held: Vec<Held>,
    keys: HashMap<At, Vec<Key>>,
    wraps: Vec<Wrap<'a>>,
    /* The wraps under each key, and of each item, by where they sit in `wraps`. */
    under: HashMap<At, Vec<usize>>,
    of: HashMap<At, Vec<usize>>,
    /* Each item's present wrap with its previous one, and its former ones with whose write replaced them. */
    present: HashMap<&'a str, (usize, Option<usize>)>,
    kept: HashMap<&'a str, Vec<(usize, Option<&'a str>)>>,
    found: VecDeque<(At, Key)>,
    live: HashMap<String, HashMap<u64, Key>>,
    closed: HashSet<At>,
    names: HashMap<&'a str, Vec<Name>>,
    standings: HashMap<&'a str, Standing>,
    left: u32,
    cut: bool,
}

impl<'a> Judge<'a> {
    fn wrap(&mut self, node_id: &'a str, row: (u64, &str, Option<&'a str>, u64, bool)) -> usize {
        let (key_epoch, envelope, parent_id, parent_key_epoch, previous) = row;
        let made = Wrap {
            node_id,
            key_epoch,
            envelope: decode("keyEnvelope", envelope, Some(KEY_ENVELOPE)).ok(),
            parent_id: parent_id.unwrap_or(self.workspace_id),
            parent_key_epoch,
            previous,
            opened: vec![],
            tried: HashSet::new(),
        };
        let at = self.wraps.len();
        self.under.entry(made.under()).or_default().push(at);
        self.of.entry(made.of()).or_default().push(at);
        self.wraps.push(made);
        at
    }

    fn hold(&mut self, at: At, key: Vec<u8>) -> Key {
        let key = Zeroizing::new(key);
        let held = self.keys.entry(at.clone()).or_default();
        if let Some(already) = held.iter().find(|entry| *self.held[**entry].key == *key) {
            return *already;
        }
        let made = self.held.len();
        held.push(made);
        self.held.push(Held { key, writes: false });
        self.found.push_back((at, made));
        made
    }

    fn open(&mut self, wrap: usize, parent: Key) -> Option<Key> {
        let each = &mut self.wraps[wrap];
        if let Some((_, to)) = each.opened.iter().find(|(under, _)| *under == parent) {
            return Some(*to);
        }
        if each.tried.contains(&parent) {
            return None;
        }
        if self.left == 0 {
            self.cut = true;
            return None;
        }
        self.left -= 1;
        each.tried.insert(parent);
        let each = &self.wraps[wrap];
        let envelope = each.envelope.as_ref()?;
        let context = NodeKeyContext {
            workspace_id: self.workspace_id.to_owned(),
            node_id: each.node_id.to_owned(),
            parent_id: each.parent_id.to_owned(),
            parent_key_epoch: each.parent_key_epoch,
            key_epoch: each.key_epoch,
        };
        let key = &self.held[parent].key;
        // A family's top folder may seal its previous key under a label of its own.
        let labelled = self.family.is_some() && each.previous && each.parent_id == self.workspace_id;
        let opened = labelled
            .then(|| previous_root_key_open(context.clone(), key.to_vec(), envelope.clone()).ok())
            .flatten()
            .or_else(|| node_open_checked(&context, key, envelope).ok())?;
        let at = each.of();
        let to = self.hold(at, opened);
        self.wraps[wrap].opened.push((parent, to));
        Some(to)
    }

    /*
     * An item's present key, and during a key change its previous one, opened by nothing but the
     * present and previous keys above it. Walked rather than recursed into, since a page decides how
     * deep it is; folders that lead round open nothing.
     */
    fn open_now(&mut self, node_id: &'a str) -> CoreResult<()> {
        let mut line = vec![];
        let mut at = node_id;
        while !self.live.contains_key(at) {
            self.live.insert(at.to_owned(), HashMap::new());
            let Some((now, _)) = self.present.get(at) else { break };
            line.push(at);
            at = self.wraps[*now].parent_id;
        }
        for id in line.into_iter().rev() {
            let (now, before) = self.present[id];
            for each in before.into_iter().chain([now]) {
                let wrap = &self.wraps[each];
                let parent = self.live[wrap.parent_id].get(&wrap.parent_key_epoch).copied();
                let Some(key) = parent.and_then(|parent| self.open(each, parent)) else { continue };
                let wrap = &self.wraps[each];
                // The family's member list decides its top folder's key, never an envelope.
                if each == now && wrap.parent_id == self.workspace_id {
                    if let Some(family) = self.family {
                        if *self.held[key].key != *family.top_key {
                            return Err(input(KEYS_CHANGED));
                        }
                    }
                }
                let epoch = wrap.key_epoch;
                self.live.get_mut(id).expect("set above").insert(epoch, key);
            }
        }
        Ok(())
    }

    /*
     * Which keys a write may use in a family folder. A folder's, only as it is now: its present wrap, at
     * its folder's present epoch, up to the key its member list names for the top one. An item's own,
     * present or kept, only when it opened under such a key. Nothing a step alone says counts: someone
     * whose access ended knows the key a folder had then, and with the server's help could have made up
     * what was kept under it.
     */
    fn mark_writes(&mut self) {
        let Some(family) = self.family else {
            self.held.iter_mut().for_each(|held| held.writes = true);
            return;
        };
        let top = self.keys.get(&(self.workspace_id.to_owned(), family.version)).map(|versions| versions[0]);
        let mut folders: HashMap<&str, Option<Key>> = HashMap::new();
        for item in &self.nodes {
            // Walked up, then settled from the top: folders that lead round vouch for nothing.
            let mut line = vec![];
            let mut at = Some(item.node.id.as_str());
            while let Some(id) = at.filter(|id| !folders.contains_key(id)) {
                folders.insert(id, None);
                let Some(node) = self.node_at.get(id).map(|at| &self.nodes[*at].node) else { break };
                line.push(node);
                at = node.parent_id.as_deref();
            }
            for node in line.into_iter().rev() {
                let (parent, epoch) = match &node.parent_id {
                    None => (top, Some(family.version)),
                    Some(id) => (
                        folders[id.as_str()],
                        self.node_at.get(id.as_str()).map(|at| self.nodes[*at].node.key_epoch),
                    ),
                };
                let opened = self
                    .present
                    .get(node.id.as_str())
                    .filter(|_| epoch == Some(node.parent_key_epoch))
                    .and_then(|(now, _)| {
                        self.wraps[*now].opened.iter().find(|(by, _)| Some(*by) == parent).map(|(_, to)| *to)
                    });
                folders.insert(&node.id, opened);
            }
        }
        let mut writes: Vec<Key> = folders.values().copied().flatten().collect();
        // A key is found at one epoch of its folder, so one opened under the present is at that epoch.
        for each in &self.wraps {
            if let Some(parent) = folders.get(each.parent_id).copied().flatten() {
                writes.extend(each.opened.iter().filter(|(by, _)| *by == parent).map(|(_, to)| *to));
            }
        }
        for key in writes {
            self.held[key].writes = true;
        }
    }

    /*
     * Where a key that isn't here may be missing, so that nothing under it can be called garbage: a
     * folder with no key at all, or with a wrap that didn't open under such a folder.
     */
    fn close(&mut self) {
        let mut closing: Vec<At> = self
            .under
            .keys()
            .chain(self.of.keys())
            .filter(|at| !self.keys.contains_key(*at))
            .cloned()
            .collect();
        while let Some(at) = closing.pop() {
            if self.closed.contains(&at) {
                continue;
            }
            for each in self.under.get(&at).into_iter().flatten().map(|each| &self.wraps[*each]) {
                if each.opened.is_empty() {
                    closing.push(each.of());
                }
            }
            self.closed.insert(at);
        }
    }

    fn keys_of(&self, node: &Node) -> &[Key] {
        self.keys.get(&(node.id.clone(), node.key_epoch)).map_or(&[], Vec::as_slice)
    }

    /* An item's names under its present epoch, oldest first, its own among them, each with the key that opens it. */
    fn names_of(&mut self, item: &'a Item) -> &[Name] {
        let node = &item.node;
        if !self.names.contains_key(node.id.as_str()) {
            // A marked name is no key's: whoever sealed it may have had its key put in the item's place since.
            let mut rows = vec![];
            if !node.metadata_unopened {
                rows.push((node.metadata_version, &node.metadata_envelope));
            }
            rows.extend(
                item.names
                    .iter()
                    .filter(|name| name.key_epoch == node.key_epoch && !name.unopened)
                    .map(|name| (name.metadata_version, &name.metadata_envelope)),
            );
            rows.sort_by_key(|(version, _)| *version);
            let read = |version: u64, envelope: &str, key: Key| {
                let context = MetadataContext {
                    workspace_id: self.workspace_id.to_owned(),
                    node_id: node.id.clone(),
                    metadata_version: version,
                };
                let envelope = decode("metadataEnvelope", envelope, None).ok()?;
                let metadata = match metadata_read(&context, &self.held[key].key, &envelope) {
                    MetadataRead::Opened(metadata) => Some(metadata),
                    MetadataRead::Unread => None,
                    MetadataRead::Unopened => return None,
                };
                Some(Name { version, under: key, metadata })
            };
            let opened = rows
                .into_iter()
                .filter_map(|(version, envelope)| {
                    self.keys_of(node).iter().find_map(|key| read(version, envelope, *key))
                })
                .collect();
            self.names.insert(&node.id, opened);
        }
        &self.names[node.id.as_str()]
    }

    /*
     * Which of an item's keys is the one it was made with, or last given by a key change: the one its
     * oldest name at this epoch is under (kept-cases.md, "Why the oldest name can be trusted"). Where
     * that name doesn't open no later one is asked: one key is then the only one there is, unless the
     * page was cut and the right one may be among what was left out, and of several none is called right.
     */
    fn right_key(&mut self, item: &'a Item) -> Option<Key> {
        let node = &item.node;
        let oldest = item
            .names
            .iter()
            .filter(|name| name.key_epoch == node.key_epoch)
            .map(|name| name.metadata_version)
            .fold(node.metadata_version, u64::min);
        let witness = self.names_of(item).iter().find(|name| name.version == oldest).map(|name| name.under);
        witness.or_else(|| match self.keys_of(node) {
            [only] if !self.cut => Some(*only),
            _ => None,
        })
    }

    fn standing(&mut self, folder: Option<&'a str>) -> Standing {
        let mut line = vec![];
        let mut at = folder;
        let mut now = loop {
            let Some(id) = at else { break Standing::Good };
            if let Some(done) = self.standings.get(id) {
                break *done;
            }
            // Not on the page, or in a circle: nothing is moved out of a folder nothing is known of.
            let Some(item) = self.node_at.get(id).map(|at| self.nodes[*at]) else {
                break Standing::RepairedFirst;
            };
            self.standings.insert(id, Standing::RepairedFirst);
            line.push((id, item));
            at = item.node.parent_id.as_deref();
        };
        for (id, item) in line.into_iter().rev() {
            if now == Standing::Good {
                now = self.standing_of(item);
            }
            self.standings.insert(id, now);
        }
        now
    }

    /* How a folder stands by itself, everything above it being good. */
    fn standing_of(&mut self, item: &'a Item) -> Standing {
        let node = &item.node;
        if node.envelope_suite != SUITE {
            return Standing::Format;
        }
        let key = self.live[&node.id].get(&node.key_epoch).copied();
        let right = self.right_key(item);
        let as_it_should = match right {
            Some(right) => key == Some(right),
            None => key.is_some(),
        };
        if !as_it_should {
            // It has no key to be repaired with, for certain. And the top folder has nowhere to move
            // anything out to.
            let never = self.keys_of(node).is_empty() && !self.cut && node.parent_id.is_some();
            return if never { Standing::NeverOpens } else { Standing::RepairedFirst };
        }
        if node.trashed() {
            Standing::Trash
        } else {
            Standing::Good
        }
    }

    fn judge(
        &mut self,
        item: &'a Item,
        right: &mut HashMap<String, Key>,
    ) -> (KeptAnswer, Option<NodeMetadata>) {
        let node = &item.node;
        let wait = |reason| (KeptAnswer::Wait { reason }, None);
        let stuck = |what| (KeptAnswer::Stuck { what }, None);
        if node.envelope_suite != SUITE {
            return wait(KeptWait::Format);
        }
        let rows = self.kept[node.id.as_str()].clone();
        if node.prev_key_envelope.as_ref().is_some_and(|envelope| !envelope.is_empty()) && !rows.is_empty() {
            return wait(KeptWait::KeyChange);
        }
        // A key from before a key change says nothing of the one it has now.
        let own: Vec<_> =
            rows.into_iter().filter(|(row, _)| self.wraps[*row].key_epoch == node.key_epoch).collect();
        let held = self.keys_of(node).len();
        let now = self.live[&node.id].get(&node.key_epoch).copied();
        let unknown = self.cut
            || own.iter().any(|(row, _)| {
                let row = &self.wraps[*row];
                row.opened.is_empty() && self.closed.contains(&row.under())
            });
        let newest = self.names_of(item).last().map(|name| (name.version, name.under, name.metadata.clone()));
        let unread = matches!(newest, Some((.., None)));
        // A key change carried the name, and there is none to put in its place: nothing more to do.
        let carried = newest.is_none() && node.metadata_unopened;
        let goes = newest.and_then(|(version, under, metadata)| Some((version, under, metadata?)));
        let named = goes.as_ref().is_some_and(|(version, ..)| *version == node.metadata_version);
        // The present key opens, every kept one that opens is the same key, and so does the name.
        if now.is_some() && held == 1 && !unknown && !item.needs_new_keys && (named || carried) {
            return (KeptAnswer::Confirm, None);
        }

        let folder = self.standing(node.parent_id.as_deref());
        match folder {
            Standing::Format => return wait(KeptWait::Format),
            Standing::RepairedFirst => return wait(KeptWait::Folder),
            Standing::Trash => return wait(KeptWait::Trash),
            Standing::Good | Standing::NeverOpens if node.trashed() => return wait(KeptWait::Trash),
            Standing::Good | Standing::NeverOpens => {}
        }
        if held == 0 {
            return stuck(KeptLoss::Key);
        }
        let good = self.right_key(item);
        let out = folder == Standing::NeverOpens;
        let goes_back = good.filter(|good| self.held[*good].writes && (out || now != Some(*good)));
        let back = goes_back.is_some();
        // Out of there it needs a key to take along, and nothing says which.
        if out && !back {
            return stuck(KeptLoss::Key);
        }
        // What a name is sealed under: the item's key as it will be, or is.
        let under = goes_back.or(now);
        // A present name under another of its keys is opened by the key change, its writer kept.
        let as_it_is = named && goes_back.is_none_or(|good| goes.as_ref().is_some_and(|goes| goes.1 == good));
        let has_name = goes.is_some();
        let renamed = goes.filter(|_| !as_it_is);
        if !has_name && !back && unread {
            // Nothing older is sealed over a name a later app can read.
            return wait(KeptWait::Format);
        }
        // Its key, or a name, may be among what was left out: nothing is settled without them.
        if (!has_name && !back && self.cut) || (renamed.is_some() && under.is_none()) {
            return stuck(KeptLoss::Name);
        }
        if let Some(under) = under {
            right.insert(node.id.clone(), under);
        }
        let other_keys = held > 1 || unknown || item.needs_new_keys;
        let wrong = back || now.is_none() || good.is_some_and(|good| now != Some(good));
        let people: HashSet<Option<&str>> = if wrong || other_keys {
            own.iter().map(|(_, by)| *by).collect()
        } else {
            HashSet::from([node.metadata_signer.as_ref().map(|signer| signer.id.as_str())])
        };
        let by = match people.len() {
            1 => people.into_iter().next().flatten().map(str::to_owned),
            _ => None,
        };
        let key = wrong.then(|| KeptKeyRepair {
            back,
            from: own
                .iter()
                .map(|(row, _)| &self.wraps[*row])
                .filter(|row| row.opened.iter().any(|(_, to)| good.is_none_or(|good| *to == good)))
                .map(|row| row.parent_id.to_owned())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect(),
            out,
        });
        let name = renamed.as_ref().map(|(version, ..)| *version);
        // With no name that opens, the key change carries the present one as it is. Left out of one, an
        // item whose key was swapped as well would keep whichever it has.
        let new_keys = if has_name { wrong || other_keys } else { !unread };
        let answer = KeptAnswer::Repair { key, name, new_keys, by };
        (answer, renamed.map(|(.., metadata)| metadata))
    }
}

/// What the owner's device makes of a page of kept keys and names: `page` is
/// the server's answer to `GET …/kept`, as it came. `workspace_keys` is every
/// version of the personal drive's key this device holds; a family folder goes
/// through [`crate::AreaLedger::judge_kept`], whose keys never leave it.
///
/// `tries` is the most wrapped keys to try; none takes the twin's own limit,
/// about a second's work for a page and ten for an item by itself.
///
/// ```
/// use hushos_core::judge_kept;
/// let nothing = r#"{"items":[],"above":[],"steps":[],"cut":false}"#;
/// let judged = judge_kept("11111111-1111-4111-8111-111111111111".into(), vec![], nothing.into(), None)?;
/// assert!(judged.verdicts().is_empty());
/// assert!(judge_kept("11111111-1111-4111-8111-111111111111".into(), vec![], "{}".into(), None).is_err());
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export(default(tries = None)))]
pub fn judge_kept(
    workspace_id: String,
    workspace_keys: Vec<KeptWorkspaceKey>,
    page: String,
    tries: Option<u32>,
) -> CoreResult<Arc<KeptKeys>> {
    judge_kept_in(workspace_id, workspace_keys, None, &page, tries).map(Arc::new)
}

/// [`judge_kept`] for either kind of drive: what the shared cases and the
/// area ledger call.
pub fn judge_kept_in(
    workspace_id: String,
    workspace_keys: Vec<KeptWorkspaceKey>,
    family: Option<&KeptFamily>,
    page: &str,
    tries: Option<u32>,
) -> CoreResult<KeptKeys> {
    let page = Page::read(page, &workspace_id)?;
    judge_page(workspace_id, &workspace_keys, family, &[], &page, tries).map(|judged| judged.kept)
}

/* Keys of a folder found on an earlier page of the same walk ([`crate::judge_look`]). */
pub(super) struct Known {
    pub(super) node_id: String,
    pub(super) key_epoch: u64,
    pub(super) keys: Vec<Zeroizing<Vec<u8>>>,
    /* Whether nothing was left out of what leads to them. */
    pub(super) whole: bool,
}

pub(super) struct JudgedPage {
    pub(super) kept: KeptKeys,
    /* Nothing was left out of the page, and every wrap on it was tried. */
    pub(super) whole: bool,
    /* The items and folders whose present key opens through the drive as it is now. */
    pub(super) present: HashSet<String>,
    /* Folders and items a key may be missing for here, so that nothing under one is garbage for certain. */
    pub(super) closed: HashSet<At>,
}

/* A page read already. `known`: keys tried as those found on it, which decide nothing about writing. */
pub(super) fn judge_page(
    workspace_id: String,
    workspace_keys: &[KeptWorkspaceKey],
    family: Option<&KeptFamily>,
    known: &[Known],
    page: &Page,
    tries: Option<u32>,
) -> CoreResult<JudgedPage> {
    let nodes: Vec<&Item> = page.above.iter().chain(&page.items).collect();
    let node_at = nodes.iter().enumerate().map(|(at, item)| (item.node.id.as_str(), at)).collect();
    let mut judge = Judge {
        workspace_id: &workspace_id,
        family,
        nodes,
        node_at,
        held: vec![],
        keys: HashMap::new(),
        wraps: vec![],
        under: HashMap::new(),
        of: HashMap::new(),
        present: HashMap::new(),
        kept: HashMap::new(),
        found: VecDeque::new(),
        live: HashMap::new(),
        closed: HashSet::new(),
        names: HashMap::new(),
        standings: HashMap::new(),
        left: tries.unwrap_or(if page.items.len() > 1 { TRIES } else { TRIES_ALONE }),
        cut: page.cut,
    };
    for item in judge.nodes.clone() {
        let node = &item.node;
        if node.envelope_suite != SUITE {
            continue;
        }
        let parent = node.parent_id.as_deref();
        let now =
            judge.wrap(&node.id, (node.key_epoch, &node.key_envelope, parent, node.parent_key_epoch, false));
        let before = match (&node.prev_key_envelope, node.prev_key_epoch, node.prev_parent_key_epoch) {
            (Some(envelope), Some(epoch), Some(under)) if !envelope.is_empty() && epoch > 0 && under > 0 => {
                Some(judge.wrap(&node.id, (epoch, envelope, parent, under, true)))
            }
            _ => None,
        };
        judge.present.insert(&node.id, (now, before));
        let rows = item
            .keys
            .iter()
            .map(|row| {
                let wrapped = (
                    row.key_epoch,
                    row.key_envelope.as_str(),
                    Some(row.parent_id.as_str()),
                    row.parent_key_epoch,
                    false,
                );
                let at = judge.wrap(&node.id, wrapped);
                (at, row.replaced_by.as_ref().map(|person| person.id.as_str()))
            })
            .collect();
        judge.kept.insert(&node.id, rows);
    }
    for step in &page.steps {
        let wrapped = (
            step.key_epoch,
            step.key_envelope.as_str(),
            step.parent_id.as_deref(),
            step.parent_key_epoch,
            step.previous,
        );
        judge.wrap(&step.node_id, wrapped);
    }

    let mut versions = HashMap::new();
    for KeptWorkspaceKey { version, key } in workspace_keys {
        expect_len("workspaceKey", key, KEY_BYTES)?;
        let at = (workspace_id.clone(), *version);
        judge.hold(at.clone(), key.to_vec());
        versions.insert(*version, judge.keys[&at][0]);
    }
    for folder in known {
        for key in &folder.keys {
            judge.hold((folder.node_id.clone(), folder.key_epoch), key.to_vec());
        }
    }
    judge.live.insert(workspace_id.clone(), versions);
    for item in judge.nodes.clone() {
        judge.open_now(&item.node.id)?;
    }
    // Then all of it, again from the top: every wrap under every key its folder has had, once each, so
    // folders that lead round in a circle are opened from outside it or not at all.
    while let Some((at, key)) = judge.found.pop_front() {
        for each in judge.under.get(&at).cloned().unwrap_or_default() {
            judge.open(each, key);
        }
    }
    judge.mark_writes();
    judge.close();

    let mut right = HashMap::new();
    let mut names = HashMap::new();
    let mut verdicts = vec![];
    // Nothing is confirmed, or repaired, from part of what is kept: each item is asked for by itself.
    let alone = judge.cut && page.items.len() > 1;
    for item in &page.items {
        let (answer, name) = if alone {
            (KeptAnswer::Wait { reason: KeptWait::Alone }, None)
        } else {
            judge.judge(item, &mut right)
        };
        names.extend(name.map(|name| (item.node.id.clone(), name)));
        verdicts.push(KeptVerdict { id: item.node.id.clone(), change_seq: item.node.change_seq, answer });
    }
    let epochs = page.items.iter().map(|item| (item.node.id.clone(), item.node.key_epoch)).collect();
    let opens = |node: &&Node| judge.live[node.id.as_str()].contains_key(&node.key_epoch);
    let present =
        judge.nodes.iter().map(|item| &item.node).filter(opens).map(|node| node.id.clone()).collect();
    let Judge { held, keys, cut, closed, .. } = judge;
    let kept = KeptKeys { verdicts, right, names, epochs, held, keys, workspace_id };
    Ok(JudgedPage { kept, whole: !cut, present, closed })
}

/// The words [`judge_kept`] refuses a whole page with: what no honest server
/// sends, so nothing is decided from it until the drive changes. Any other
/// refusal while judging (a family's keys changing, a folder not open yet)
/// passes by itself, and the page is asked for again.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn kept_page_refusal() -> String {
    UNREADABLE.to_owned()
}

/// The page for one `item` alone out of a `page` whose items are all
/// [`KeptWait::Alone`] because this device's own tries ran out: the item, the
/// folders above it and above its kept keys, and the steps those lead to, as
/// the server would answer for it. None when the server left something out
/// (`cut`) or the item isn't there: that one has to be asked for.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn kept_item_page(page: String, item: String) -> Option<String> {
    let page: Value = serde_json::from_str(&page).ok()?;
    if page["cut"] != Value::Bool(false) {
        return None;
    }
    let rows = |of: &'static str| page[of].as_array().map_or(&[][..], Vec::as_slice);
    let id = |row: &'_ Value| row["node"]["id"].as_str().map(str::to_owned);
    let nodes: HashMap<String, &Value> =
        rows("items").iter().chain(rows("above")).filter_map(|row| Some((id(row)?, row))).collect();
    let own =
        *nodes.get(&item).filter(|_| rows("items").iter().any(|row| id(row).as_ref() == Some(&item)))?;
    let at = |of: &Value, epoch: &str| Some((of["parentId"].as_str()?.to_owned(), of[epoch].as_u64()?));
    // The folders its kept keys are under count where they still have the key they had then.
    let mut above = HashSet::new();
    let former = own["keys"].as_array()?.iter().filter_map(|key| {
        let (folder, epoch) = at(key, "parentKeyEpoch")?;
        (nodes.get(&folder)?["node"]["keyEpoch"].as_u64() == Some(epoch)).then_some(folder)
    });
    for folder in former.chain(own["node"]["parentId"].as_str().map(str::to_owned)) {
        let mut next = Some(folder);
        while let Some(folder) = next.filter(|folder| *folder != item && nodes.contains_key(folder)) {
            next = nodes[&folder]["node"]["parentId"].as_str().map(str::to_owned);
            if !above.insert(folder) {
                break;
            }
        }
    }
    let kept = |row: &Value| id(row).is_some_and(|id| above.contains(&id));
    let above: Vec<&Value> = rows("above").iter().chain(rows("items")).filter(|row| kept(row)).collect();
    // Up from the kept keys, through every step there is.
    let keys = above.iter().copied().chain([own]).filter_map(|row| row["keys"].as_array()).flatten();
    let mut rising: Vec<At> = keys.filter_map(|key| at(key, "parentKeyEpoch")).collect();
    let mut steps: HashMap<At, Vec<usize>> = HashMap::new();
    for (n, step) in rows("steps").iter().enumerate() {
        let Some(of) = step["nodeId"].as_str().zip(step["keyEpoch"].as_u64()) else { continue };
        steps.entry((of.0.to_owned(), of.1)).or_default().push(n);
    }
    let mut led = BTreeSet::new();
    while let Some(next) = rising.pop() {
        for n in steps.remove(&next).into_iter().flatten() {
            rising.extend(at(&rows("steps")[n], "parentKeyEpoch"));
            led.insert(n);
        }
    }
    let steps: Vec<&Value> = led.into_iter().map(|n| &rows("steps")[n]).collect();
    let alone = json!({ "items": [own], "above": above, "steps": steps, "cut": false, "nextCursor": null });
    Some(alone.to_string())
}

/// A judged page: what to do with each of its items, and every key they and
/// the folders above them have had. The keys stay in here, and are wiped with
/// it. An app wraps and opens with them through its methods: while it repairs
/// an item, and in a key change before it calls anything inside broken.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct KeptKeys {
    verdicts: Vec<KeptVerdict>,
    /* For each repair that puts a key back or seals a name: the key it is under. */
    right: HashMap<String, Key>,
    names: HashMap<String, NodeMetadata>,
    epochs: HashMap<String, u64>,
    held: Vec<Held>,
    keys: HashMap<At, Vec<Key>>,
    workspace_id: String,
}

impl std::fmt::Debug for KeptKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeptKeys").field("verdicts", &self.verdicts).finish_non_exhaustive()
    }
}

impl KeptKeys {
    pub(crate) fn is_of(&self, workspace_id: &str) -> bool {
        self.workspace_id == workspace_id
    }

    /* Every key the item or folder had at the epoch. */
    pub(crate) fn had(&self, node_id: &str, epoch: u64) -> impl Iterator<Item = &Zeroizing<Vec<u8>>> {
        self.keys.get(&(node_id.to_owned(), epoch)).into_iter().flatten().map(|key| &self.held[*key].key)
    }

    /* And at every other epoch, the earliest first: a file's past keys may still be sealed under one (ring.rs). */
    pub(crate) fn had_before(&self, node_id: &str, epoch: u64) -> Vec<HeldKey> {
        let mut epochs: Vec<u64> =
            self.keys.keys().filter(|(id, at)| id == node_id && *at != epoch).map(|(_, at)| *at).collect();
        epochs.sort_unstable();
        epochs
            .into_iter()
            .flat_map(|epoch| self.had(node_id, epoch).map(move |key| HeldKey { key: key.clone(), epoch }))
            .collect()
    }

    /*
     * The one of them that a look called right, if it did, for the item at this epoch: of one that has another key by
     * now it says nothing, and that key is one it had before (`had_before`).
     */
    pub(crate) fn called_right(&self, node_id: &str, epoch: u64) -> Option<&Zeroizing<Vec<u8>>> {
        self.epochs.get(node_id).filter(|looked| **looked == epoch)?;
        self.right.get(node_id).map(|key| &self.held[*key].key)
    }

    /* A key opened with any its folder has had: to read with, and nothing is vouched for by it. */
    pub(crate) fn open_under(&self, ctx: &NodeKeyContext, envelope: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
        if ctx.workspace_id != self.workspace_id {
            return None;
        }
        let parents = self.keys.get(&(ctx.parent_id.clone(), ctx.parent_key_epoch))?;
        parents.iter().map(|parent| &self.held[*parent]).find_map(|parent| {
            let key = node_open_checked(ctx, &parent.key, envelope).ok()?;
            Some(Zeroizing::new(key))
        })
    }

    /* The right key of an item whose verdict puts it back, and the item's epoch. */
    pub(crate) fn right(&self, node_id: &str) -> CoreResult<(&Zeroizing<Vec<u8>>, u64)> {
        let puts_back = self.verdicts.iter().any(|verdict| {
            verdict.id == node_id
                && matches!(&verdict.answer, KeptAnswer::Repair { key: Some(key), .. } if key.back)
        });
        let right = self.right.get(node_id).filter(|_| puts_back).ok_or_else(|| input(NOTHING_OPENS))?;
        Ok((&self.held[*right].key, self.epochs[node_id]))
    }

    /* For the shared cases only: every key the item had at its present epoch, as opened. */
    #[cfg(any(test, feature = "fixtures"))]
    pub fn keys_had(&self, node_id: &str) -> Vec<Vec<u8>> {
        let epoch = self.epochs.get(node_id).copied().unwrap_or(0);
        self.had(node_id, epoch).map(|key| key.to_vec()).collect()
    }

    /* For the fuzz target only: what a put-back or a rename of the item is sealed under. */
    #[cfg(any(test, feature = "fixtures"))]
    pub fn right_key(&self, node_id: &str) -> Option<Vec<u8>> {
        self.right.get(node_id).map(|right| self.held[*right].key.to_vec())
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl KeptKeys {
    /// One for each of the page's items, in its order.
    pub fn verdicts(&self) -> Vec<KeptVerdict> {
        self.verdicts.clone()
    }

    /// The name a repair gives back, for an ordinary rename of the item.
    pub fn name_of(&self, node_id: String) -> Option<NodeMetadata> {
        self.names.get(&node_id).cloned()
    }

    /// The item's right key wrapped under the folder a move puts it in, whose
    /// key the app holds. Refused for an item whose verdict puts none back. In
    /// a family folder, [`crate::AreaLedger::put_back_kept`].
    pub fn put_back(
        &self,
        node_id: String,
        parent_id: String,
        parent_key: Vec<u8>,
        parent_key_epoch: u64,
    ) -> CoreResult<Vec<u8>> {
        let parent_key = Zeroizing::new(parent_key);
        let (key, key_epoch) = self.right(&node_id)?;
        let ctx = NodeKeyContext {
            workspace_id: self.workspace_id.clone(),
            node_id,
            parent_id,
            parent_key_epoch,
            key_epoch,
        };
        node_wrap_checked(&ctx, &parent_key, key)
    }

    /// A node's key out of an envelope under any key its folder has had, as
    /// [`crate::node_open`] gives it: for what a device with a swapped key
    /// wrote there.
    pub fn open_node(&self, ctx: NodeKeyContext, key_envelope: Vec<u8>) -> CoreResult<SecretBytes> {
        let opened = self.open_under(&ctx, &key_envelope).ok_or_else(|| input(NOTHING_OPENS))?;
        Ok(SecretBytes::new(opened.to_vec()))
    }

    /// An item's name under any key it had at `key_epoch`, as
    /// [`crate::metadata_words_open`] gives it: every name the verdicts count
    /// as one, or a key change they asked for couldn't finish.
    pub fn open_metadata_words(
        &self,
        ctx: MetadataContext,
        key_epoch: u64,
        envelope: Vec<u8>,
    ) -> CoreResult<Vec<u8>> {
        self.with_each(&ctx.node_id, key_epoch, |key| metadata_words_open(ctx.clone(), key, envelope.clone()))
    }

    /// A version's content key under any key its file had at `key_epoch`.
    pub fn open_version(
        &self,
        ctx: VersionContext,
        key_epoch: u64,
        suite: u32,
        envelope: Vec<u8>,
        row_size: Option<u64>,
    ) -> CoreResult<ContentKey> {
        // Before any key is looked for: that this release doesn't know the suite is so whether there is one or not.
        version_envelope_len(suite)?;
        self.with_each(&ctx.node_id, key_epoch, |key| {
            version_open(ctx.clone(), suite, key, envelope.clone(), row_size)
        })
    }

    /// A version's envelope sealed again under `new_key`, from any key its file
    /// had at `key_epoch`, as [`crate::version_rekey`] does it: whatever decrypts,
    /// which is what a look says opens.
    pub fn rekey_version(
        &self,
        ctx: VersionContext,
        key_epoch: u64,
        suite: u32,
        new_key: Vec<u8>,
        envelope: Vec<u8>,
    ) -> CoreResult<Vec<u8>> {
        let new_key = Zeroizing::new(new_key);
        // Of a suite only a later release knows, no key can be said not to open it.
        version_envelope_len(suite)?;
        self.had(&ctx.node_id, key_epoch)
            .find_map(|key| version_rekey_with(&ctx, suite, key, &new_key, &envelope).ok())
            .ok_or_else(|| input(NOTHING_OPENS))
    }

    /// A link's secret under any key its item had at the context's epoch.
    pub fn open_link_secret(&self, ctx: LinkContext, envelope: Vec<u8>) -> CoreResult<LinkSecret> {
        self.with_each(&ctx.node_id, ctx.key_epoch, |key| {
            link_secret_open(ctx.clone(), key, envelope.clone())
        })
    }
}

impl KeptKeys {
    fn with_each<T>(
        &self,
        node_id: &str,
        key_epoch: u64,
        open: impl Fn(Vec<u8>) -> CoreResult<T>,
    ) -> CoreResult<T> {
        let mut refusal = input(NOTHING_OPENS);
        for key in self.had(node_id, key_epoch) {
            match open(key.to_vec()) {
                Ok(opened) => return Ok(opened),
                // Not that it doesn't open: that this release can't say.
                Err(unknown @ CoreError::UnknownSuite(_)) => refusal = unknown,
                Err(_) => {}
            }
        }
        Err(refusal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::drive::{version_context, version_reseal};
    use crate::primitives::bytes::{encode, random};
    use crate::primitives::envelope::{open, seal};
    use crate::{metadata_seal, version_seal, CoreError};

    const WORKSPACE: &str = "11111111-1111-4111-8111-111111111111";

    fn id(n: usize) -> String {
        format!("22222222-2222-4222-8222-{n:012x}")
    }

    fn wrap(node: &str, parent: &str, parent_key: &[u8], key: &[u8]) -> String {
        let ctx = NodeKeyContext {
            workspace_id: WORKSPACE.into(),
            node_id: node.into(),
            parent_id: parent.into(),
            parent_key_epoch: 1,
            key_epoch: 1,
        };
        encode(&node_wrap_checked(&ctx, parent_key, key).unwrap())
    }

    fn item(node: &str, parent: Option<&str>, parent_key: &[u8], key: &[u8], named_under: &[u8]) -> Value {
        let name =
            MetadataContext { workspace_id: WORKSPACE.into(), node_id: node.into(), metadata_version: 1 };
        let metadata = NodeMetadata {
            name: "plan.txt".into(),
            mime: None,
            size: None,
            modified: None,
            attributes: Default::default(),
        };
        let envelope = metadata_seal(name, named_under.to_vec(), metadata).unwrap();
        json!({
            "node": {
                "id": node, "parentId": parent, "keyEpoch": 1, "parentKeyEpoch": 1,
                "keyEnvelope": wrap(node, parent.unwrap_or(WORKSPACE), parent_key, key),
                "prevKeyEnvelope": null, "prevKeyEpoch": null, "prevParentKeyEpoch": null,
                "metadataVersion": 1, "metadataEnvelope": encode(&envelope), "metadataSigner": null,
                "trashedAt": null, "changeSeq": 7, "envelopeSuite": 1,
            },
            "needsNewKeys": false, "keys": [], "names": [],
        })
    }

    fn judged(workspace_key: &[u8], items: Vec<Value>, above: Vec<Value>) -> CoreResult<Arc<KeptKeys>> {
        let page = json!({ "items": items, "above": above, "steps": [], "cut": false }).to_string();
        let held = KeptWorkspaceKey { version: 1, key: workspace_key.to_vec().into() };
        judge_kept(WORKSPACE.into(), vec![held], page, None)
    }

    /* A swapped file: what it was made with is kept, and its name is under that. */
    struct Swapped {
        kept: Arc<KeptKeys>,
        top_key: Vec<u8>,
        right: Vec<u8>,
        swapped: Vec<u8>,
    }
    fn swapped() -> Swapped {
        let [workspace, top_key, right, swapped] = [(); 4].map(|()| random(32));
        let top = item(&id(0), None, &workspace, &top_key, &top_key);
        let mut file = item(&id(1), Some(&id(0)), &top_key, &swapped, &right);
        file["keys"] = json!([{
            "keyEpoch": 1, "keyEnvelope": wrap(&id(1), &id(0), &top_key, &right), "parentId": id(0),
            "parentKeyEpoch": 1, "replacedBy": null,
        }]);
        let honest = item(&id(2), Some(&id(0)), &top_key, &random(32), &random(32));
        let kept = judged(&workspace, vec![file, honest], vec![top]).unwrap();
        Swapped { kept, top_key, right, swapped }
    }

    #[test]
    fn only_an_item_whose_key_goes_back_is_wrapped_and_under_its_right_key() {
        let Swapped { kept, top_key, right, .. } = swapped();
        let envelope = kept.put_back(id(1), id(0), top_key.clone(), 1).unwrap();
        let ctx = NodeKeyContext {
            workspace_id: WORKSPACE.into(),
            node_id: id(1),
            parent_id: id(0),
            parent_key_epoch: 1,
            key_epoch: 1,
        };
        assert_eq!(node_open_checked(&ctx, &top_key, &envelope).unwrap(), right);
        // The other item's name opens for nobody: its key is the one it has, and its new keys take the name along.
        let answer = KeptAnswer::Repair { key: None, name: None, new_keys: true, by: None };
        assert_eq!(kept.verdicts()[1].answer, answer);
        assert!(kept.put_back(id(2), id(0), top_key, 1).is_err());
    }

    #[test]
    fn what_was_written_under_either_key_opens_and_nothing_at_another_epoch() {
        let Swapped { kept, right, swapped, .. } = swapped();
        let version = VersionContext {
            workspace_id: WORKSPACE.into(),
            node_id: id(1),
            version_id: id(8),
            object_id: id(9),
        };
        for (under, content) in [(&right, random(32)), (&swapped, random(32))] {
            let envelope =
                version_seal(version.clone(), under.clone(), content.clone(), 5, 0).unwrap().envelope;
            assert_eq!(
                kept.open_version(version.clone(), 1, 3, envelope.clone(), None).unwrap().key,
                content
            );
            // With no key at that epoch, and by a suite nobody knows yet for what it is.
            let refused = |suite| kept.open_version(version.clone(), 2, suite, envelope.clone(), None);
            assert!(matches!(refused(3), Err(CoreError::Input(_))));
            assert!(matches!(refused(5), Err(CoreError::UnknownSuite(_))));
            let fresh = random(32);
            let sealed = kept.rekey_version(version.clone(), 1, 3, fresh.clone(), envelope.clone()).unwrap();
            assert_eq!(version_open(version.clone(), 3, fresh.clone(), sealed, None).unwrap().key, content);
            assert!(kept.rekey_version(version.clone(), 2, 3, fresh, envelope).is_err());
            let child = NodeKeyContext {
                workspace_id: WORKSPACE.into(),
                node_id: id(3),
                parent_id: id(1),
                parent_key_epoch: 1,
                key_epoch: 4,
            };
            let envelope = node_wrap_checked(&child, under, &content).unwrap();
            assert_eq!(kept.open_node(child, envelope).unwrap(), content);
        }
    }

    /* The key opens it, and it names chunks of a size only a later app knows: not a damaged file, and it says so. */
    #[test]
    fn a_later_app_s_record_under_a_kept_key_is_not_called_damaged() {
        let Swapped { kept, right, swapped, .. } = swapped();
        let version = VersionContext {
            workspace_id: WORKSPACE.into(),
            node_id: id(1),
            version_id: id(8),
            object_id: id(9),
        };
        let context = version_context(&version, 4).unwrap();
        for under in [right, swapped] {
            let content = ContentKey {
                key: random(32).into(),
                plaintext_size: 5,
                thumbnail_bytes: 0,
                thumbnail_hash: None,
            };
            let sealed = version_reseal(version.clone(), 4, under.clone(), content).unwrap();
            let mut record = open(&under, &sealed, &context).unwrap();
            // The chunk size stands last.
            *record.last_mut().unwrap() ^= 1;
            let later = seal(&under, &record, &context).unwrap();
            let refused = kept.open_version(version.clone(), 1, 4, later, None);
            assert!(matches!(refused, Err(CoreError::UnknownSuite(_))));
        }
    }

    #[test]
    fn a_page_as_deep_as_a_server_likes_is_judged_on_a_small_stack() {
        // A folder in a folder, ten thousand deep, the farthest first; the app would end on a stack used up.
        let key = random(32);
        let count = 10_000;
        let mut above: Vec<Value> = vec![item(&id(0), None, &key, &key, &key)];
        for n in 1..count {
            let mut row = above[0].clone();
            row["node"]["id"] = json!(id(n));
            row["node"]["parentId"] = json!(id(n - 1));
            above.push(row);
        }
        let deepest = above.pop().unwrap();
        above.reverse();
        let judging = std::thread::Builder::new()
            .stack_size(512 * 1024)
            .spawn(move || judged(&key, vec![deepest], above));
        let kept = judging.unwrap().join().expect("no stack used up").unwrap();
        // The second folder's wrap is the top one's, moved: it opens for nobody, and so does all below it.
        assert_eq!(kept.verdicts()[0].answer, KeptAnswer::Stuck { what: KeptLoss::Key });
    }

    #[test]
    fn a_page_that_names_an_item_twice_is_refused_wherever_it_names_it() {
        // Found by the fuzz target: the two rows in different formats ended the app.
        let key = random(32);
        let first = item(&id(0), None, &key, &key, &key);
        let mut again = first.clone();
        again["node"]["envelopeSuite"] = json!(2);
        assert!(judged(&key, vec![first.clone()], vec![]).is_ok());
        let refused = CoreError::Input(UNREADABLE.into());
        assert_eq!(judged(&key, vec![first.clone(), again], vec![]).unwrap_err(), refused);
        assert_eq!(judged(&key, vec![first.clone()], vec![first]).unwrap_err(), refused);
    }

    #[test]
    fn a_page_that_does_not_say_what_stands_above_or_whether_it_is_whole_is_refused() {
        let whole = json!({ "items": [], "above": [], "steps": [], "cut": false });
        assert!(judge_kept(WORKSPACE.into(), vec![], whole.to_string(), None).is_ok());
        for missing in ["items", "above", "steps", "cut"] {
            let mut page = whole.clone();
            page.as_object_mut().unwrap().remove(missing);
            let refused = judge_kept(WORKSPACE.into(), vec![], page.to_string(), None).unwrap_err();
            assert_eq!(refused, CoreError::Input(UNREADABLE.into()), "{missing}");
        }
    }
}
