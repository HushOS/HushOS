//! What a key change does with items that failed in it (docs/drive-design.md,
//! "Items that don't open in a key change").
//!
//! The twin of `judgeLook` in `packages/crypto/src/drive/look.ts`, over the
//! opening of `kept.rs`. `fixtures/look-cases.md` states the rules, and
//! `fixtures/look-cases.json` holds both to one answer. Change neither twin
//! alone.
//!
//! The server's look at those items and the workspace's keys in, a verdict for
//! each item out: nothing is asked or sent here. An item whose key opens gets
//! new keys, each of its parts sealed again from the first of its keys that
//! opens it, else the newest kept name in its name's place, else the part
//! carried as it is. One whose key opens under nothing is frozen.

use crate::drive::content_v4::SIGNED_CONTENT_SUITE;
use crate::drive::drive::{
    metadata_read, node_open_checked, version_context, version_envelope_len, MetadataContext, MetadataRead,
    NodeKeyContext, VersionContext,
};
use crate::drive::kept::{
    judge_page, At, FormerName, Item, KeptAnswer, KeptFamily, KeptKeys, KeptWorkspaceKey, Known, Node, Page,
    SUITE, UNREADABLE,
};
use crate::drive::walk_looks::ItemAt;
use crate::primitives::bytes::decode;
use crate::primitives::envelope::open;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::sizes::KEY_ENVELOPE;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

/* Whether what a key change makes of a file in this suite is judged here: of every one this release reads, as on the
 * web, since one key change must get the same answer on every device. */
pub(crate) fn judged_suite(suite: u32) -> bool {
    (1..=SIGNED_CONTENT_SUITE).contains(&suite)
}
use zeroize::Zeroizing;

/* The most folders a look may name as had (packages/drive/src/protocol.ts). */
const HAD_MAX: usize = 200;

/* ------------------------------------------------------------------ */
/* What a look has beside a kept page (LookPage, packages/drive/src/api.ts) */
/* ------------------------------------------------------------------ */

#[derive(Deserialize)]
struct Origin {
    envelope: String,
}

#[derive(Deserialize)]
struct Rekey {
    origin: Origin,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeOrigin {
    #[serde(default)]
    metadata_rekey: Option<Rekey>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Version {
    id: String,
    object_id: String,
    content_suite: u32,
    content_key_envelope: String,
    /* A key change carried it: no key is tried. */
    #[serde(default)]
    unopened: bool,
    /* The writer's own envelope, where an earlier key change kept it. */
    #[serde(default)]
    origin: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NameBefore {
    metadata_version: u64,
    metadata_envelope: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Beside {
    node: NodeOrigin,
    versions: Vec<Version>,
    /* The name a member's batch replaced in this change, as it was: what a key given again seals. */
    #[serde(default)]
    name_before: Option<NameBefore>,
}

/* The items of a look, in the page's order, with what a kept page doesn't have. */
#[derive(Deserialize)]
struct BesidePage {
    items: Vec<Beside>,
}

/* ------------------------------------------------------------------ */
/* The answer                                                          */
/* ------------------------------------------------------------------ */

/// Which name an item's new keys seal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum LookName {
    /// Its own.
    Own,
    /// The kept one of this metadata version, in its name's place.
    Kept { version: u64 },
    /// Nothing opens it: it goes along as it is.
    Carried,
}

/// Why an item isn't decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum LookWait {
    /// Sealed in a format from later than this app.
    Format,
    /// Under a version of the workspace's key this device doesn't have.
    Key,
    /// No key of its folder at the epoch it names.
    Folder,
}

/// What a key change does with one item that failed in it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum LookAnswer {
    /// It gets new keys. `again`: its present envelope opens for nobody and
    /// the one before it, kept while a key change runs, does; it was given a
    /// dead key by that change, and gets another from its previous one.
    /// `carried`: the versions that go along as they are. `partial`: one of
    /// the parts carried may open with a key that was left out, so what is
    /// kept for the item stays.
    Rekey { again: bool, name: LookName, carried: Vec<String>, partial: bool },
    /// Nothing opens its key. `sure` unless something was left out that might.
    Freeze { sure: bool },
    /// Not decided here.
    Wait { reason: LookWait },
}

/// The answer for one item of a look, as it was at `change_seq`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LookVerdict {
    pub id: String,
    pub change_seq: u64,
    pub answer: LookAnswer,
}

/// A folder whose keys a walk has by now, for the server to leave out of the
/// next look: at an epoch, as things were at the newest change number of it
/// and the folders above it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct HadPath {
    pub node_id: String,
    pub key_epoch: u64,
    pub change_seq: u64,
}

struct Path {
    known: Known,
    change_seq: u64,
}

/// What the looks of one walk have found of the folders above the items: their
/// keys stay in here, and are wiped with it. A new walk begins with a new one.
#[derive(Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct LookPaths {
    /* In the order they were found. */
    paths: Mutex<Vec<Path>>,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl LookPaths {
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new() -> Arc<Self> {
        Arc::default()
    }

    /// The newest of them, as many as a look may name.
    pub fn had(&self) -> Vec<HadPath> {
        let paths = self.paths.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let of = |path: &Path| HadPath {
            node_id: path.known.node_id.clone(),
            key_epoch: path.known.key_epoch,
            change_seq: path.change_seq,
        };
        paths[paths.len().saturating_sub(HAD_MAX)..].iter().map(of).collect()
    }
}

/// A judged look: what to do with each of its items, and every key they and
/// the folders above them have had, for the walk that re-keys them.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct KeptLook {
    looks: Vec<LookVerdict>,
    shut: Vec<String>,
    above_shut: Vec<ItemAt>,
    keys: Arc<KeptKeys>,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl KeptLook {
    /// One for each of the page's items, in its order.
    pub fn looks(&self) -> Vec<LookVerdict> {
        self.looks.clone()
    }

    /// Those of the items whose envelope opens nothing as the drive is now,
    /// and whose key no ordinary move puts back either.
    pub fn shut(&self) -> Vec<String> {
        self.shut.clone()
    }

    /// The keys, to open what the walk couldn't.
    pub fn keys(&self) -> Arc<KeptKeys> {
        self.keys.clone()
    }
}

impl KeptLook {
    /* The folders above whose key doesn't open through the drive as it is now. */
    pub(crate) fn above_shut(&self) -> Vec<ItemAt> {
        self.above_shut.clone()
    }
}

/* ------------------------------------------------------------------ */
/* Looking                                                             */
/* ------------------------------------------------------------------ */

type Keys = Vec<Zeroizing<Vec<u8>>>;

struct Looking<'a> {
    workspace_id: &'a str,
    versions_here: HashSet<u64>,
    family: bool,
    nodes: HashMap<&'a str, &'a Node>,
    kept: &'a KeptKeys,
    whole: bool,
    /* Whether nothing was left out of what leads to a folder's keys, on the earlier look it came from. */
    before: HashMap<At, bool>,
    waits: HashSet<At>,
}

impl<'a> Looking<'a> {
    fn keys_at(&self, node_id: &str, key_epoch: u64) -> Keys {
        self.kept.had(node_id, key_epoch).cloned().collect()
    }

    /*
     * What was found of a folder on an earlier look still counts. But what is kept for one comes again once
     * something at or above it changed, so one that is on this page is no more whole than what was tried here.
     */
    fn whole_at(&self, at: &At) -> bool {
        self.before.get(at).copied().unwrap_or(self.whole)
            && (self.whole || !self.nodes.contains_key(at.0.as_str()))
    }

    /* The folder, at an epoch, each of the item's own wraps names; none for one under the workspace. */
    fn wraps_of(&self, item: &'a Item) -> Vec<(Option<&'a str>, u64)> {
        let parent = item.node.parent_id.as_deref();
        let mut wraps = vec![(parent, item.node.parent_key_epoch)];
        wraps.extend(item.node.prev_parent_key_epoch.filter(|epoch| *epoch > 0).map(|epoch| (parent, epoch)));
        wraps.extend(item.keys.iter().map(|key| (Some(key.parent_id.as_str()), key.parent_key_epoch)));
        wraps
    }

    fn folder_of(&self, node: &Node) -> Option<&'a Node> {
        self.nodes.get(node.parent_id.as_deref()?).copied()
    }

    /* Those, and its folder's present key, which a released app wrapped under with another's label. */
    fn places_of(&self, item: &'a Item) -> Vec<(Option<&'a str>, u64)> {
        let mut places = self.wraps_of(item);
        if let Some(folder) = self.folder_of(&item.node) {
            if folder.key_epoch != item.node.parent_key_epoch {
                places.push((Some(&folder.id), folder.key_epoch));
            }
        }
        places
    }

    fn newer_above(&self, node: &'a Node) -> bool {
        let mut seen = HashSet::new();
        let mut at = Some(node);
        while let Some(node) = at.filter(|node| seen.insert(node.id.as_str())) {
            if node.envelope_suite != SUITE {
                return true;
            }
            at = self.folder_of(node);
        }
        false
    }

    /* The item's key from its present envelope, opened with its folder's present key at the label it names. */
    fn relabeled_key(&self, node: &Node) -> Option<Zeroizing<Vec<u8>>> {
        let folder = self.folder_of(node).filter(|folder| folder.key_epoch != node.parent_key_epoch)?;
        let envelope = decode("keyEnvelope", &node.key_envelope, Some(KEY_ENVELOPE)).ok()?;
        let context = NodeKeyContext {
            workspace_id: self.workspace_id.to_owned(),
            node_id: node.id.clone(),
            parent_id: folder.id.clone(),
            parent_key_epoch: node.parent_key_epoch,
            key_epoch: node.key_epoch,
        };
        self.kept
            .had(&folder.id, folder.key_epoch)
            .find_map(|key| node_open_checked(&context, key, &envelope).ok().map(Zeroizing::new))
    }

    fn name_opens(&self, node: &Node, version: u64, envelope: &str, keys: &Keys) -> bool {
        let context = MetadataContext {
            workspace_id: self.workspace_id.to_owned(),
            node_id: node.id.clone(),
            metadata_version: version,
        };
        let Ok(envelope) = decode("metadataEnvelope", envelope, None) else { return false };
        keys.iter().any(|key| !matches!(metadata_read(&context, key, &envelope), MetadataRead::Unopened))
    }

    fn version_opens(&self, node: &Node, version: &Version, envelope: &str, keys: &Keys) -> bool {
        let context = VersionContext {
            workspace_id: self.workspace_id.to_owned(),
            node_id: node.id.clone(),
            version_id: version.id.clone(),
            object_id: version.object_id.clone(),
        };
        let Ok(length) = version_envelope_len(version.content_suite) else { return false };
        let Ok(envelope) = decode("contentKeyEnvelope", envelope, Some(length)) else { return false };
        let Ok(context) = version_context(&context, version.content_suite) else { return false };
        keys.iter().any(|key| open(key, &envelope, &context).map(Zeroizing::new).is_ok())
    }

    /* Whether a key opens an item's name and every version: nothing is carried for one found that way. */
    fn opens_whole(&self, node: &Node, beside: &Beside, keys: &Keys) -> bool {
        !node.metadata_unopened
            && self.name_opens(node, node.metadata_version, &node.metadata_envelope, keys)
            && beside.versions.iter().all(|version| {
                !version.unopened && self.version_opens(node, version, &version.content_key_envelope, keys)
            })
    }

    fn look(&self, item: &'a Item, beside: &Beside) -> LookAnswer {
        let node = &item.node;
        let wait = |reason| LookAnswer::Wait { reason };
        if self.newer_above(node)
            || beside.versions.iter().any(|version| !judged_suite(version.content_suite))
        {
            return wait(LookWait::Format);
        }
        let whole = self.whole
            && self
                .places_of(item)
                .into_iter()
                .all(|(id, epoch)| id.is_none_or(|id| self.whole_at(&(id.to_owned(), epoch))));
        let mut keys = self.keys_at(&node.id, node.key_epoch);
        let mut again = false;
        // Only a family has anyone but the owner send a batch.
        if let Some(before) = node.prev_key_epoch.filter(|_| keys.is_empty()) {
            keys = self.keys_at(&node.id, before);
            again = !keys.is_empty();
            if again && !self.family {
                return wait(LookWait::Key);
            }
        }
        if keys.is_empty() {
            // Wrapped under its folder's present key with the label of the one before, as a released app once
            // did: it counts only if its name and every version open with what that gives (rule 4).
            let found = self.relabeled_key(node);
            let recoverable = found.is_some();
            if self.opens_whole(node, beside, &found.into_iter().collect()) {
                return LookAnswer::Rekey {
                    again: false,
                    name: LookName::Own,
                    carried: vec![],
                    partial: false,
                };
            }
            return self.without_key(item, whole, recoverable);
        }

        // Beside a dead key, what its writers sealed under the one before it, and the name a batch replaced.
        let origin = beside.node.metadata_rekey.as_ref().filter(|_| again);
        let saved = beside.name_before.as_ref().filter(|_| again);
        let own = !node.metadata_unopened
            && [Some(&node.metadata_envelope), origin.map(|rekey| &rekey.origin.envelope)]
                .into_iter()
                .chain([saved
                    .filter(|name| name.metadata_version == node.metadata_version)
                    .map(|name| &name.metadata_envelope)])
                .flatten()
                .any(|envelope| self.name_opens(node, node.metadata_version, envelope, &keys));
        let name = if own {
            LookName::Own
        } else {
            let mut kept: Vec<&FormerName> =
                item.names.iter().filter(|name| name.key_epoch == node.key_epoch && !name.unopened).collect();
            kept.sort_by_key(|name| std::cmp::Reverse(name.metadata_version));
            kept.into_iter()
                .find(|name| self.name_opens(node, name.metadata_version, &name.metadata_envelope, &keys))
                .map_or(LookName::Carried, |name| LookName::Kept { version: name.metadata_version })
        };
        let carried: Vec<String> = beside
            .versions
            .iter()
            .filter(|version| {
                let origin = version.origin.as_ref().filter(|_| again);
                let mut envelopes = [Some(&version.content_key_envelope), origin].into_iter().flatten();
                version.unopened
                    || !envelopes.any(|envelope| self.version_opens(node, version, envelope, &keys))
            })
            .map(|version| version.id.clone())
            .collect();
        let partial = !whole && (name == LookName::Carried || !carried.is_empty());
        LookAnswer::Rekey { again, name, carried, partial }
    }

    /* An item no key was found for. `recoverable`: its folder's present key gave one, and not all opens with it. */
    fn without_key(&self, item: &'a Item, whole: bool, recoverable: bool) -> LookAnswer {
        let node = &item.node;
        let wait = |reason| LookAnswer::Wait { reason };
        let missing = self.wraps_of(item).into_iter().any(|(id, epoch)| match id {
            None => !self.versions_here.contains(&epoch),
            Some(id) => self.waits.contains(&(id.to_owned(), epoch)),
        });
        if missing {
            return wait(LookWait::Key);
        }
        let Some(parent) = &node.parent_id else { return wait(LookWait::Folder) };
        // Certain only once its folder's present key was tried as well, whatever epoch it names, and didn't
        // open it: with its key there, a name or version that doesn't open is all that is wrong.
        let present = self
            .folder_of(node)
            .filter(|folder| self.kept.had(&folder.id, folder.key_epoch).next().is_some());
        if self.kept.had(parent, node.parent_key_epoch).next().is_some() {
            return LookAnswer::Freeze { sure: whole && present.is_some() && !recoverable };
        }
        // A folder of it with no key at that epoch says nothing of what is wrapped under it, but where that
        // key is past finding: the folder opens, at a later epoch, and all there ever was to that one is here
        // and was tried.
        if whole && present.is_some_and(|folder| folder.key_epoch > node.parent_key_epoch) {
            LookAnswer::Freeze { sure: false }
        } else {
            wait(LookWait::Folder)
        }
    }
}

/*
 * The folders, each at one key epoch, that a wrap leads to from a version of the workspace's key this
 * device doesn't have (an older one, of a family's): a key of them may be missing here. Not through a top
 * folder that opened some other way: its member list gives it one key for an epoch.
 */
fn waiting_for_keys(page: &Page, here: &HashSet<u64>, opened: impl Fn(&At) -> bool) -> HashSet<At> {
    let mut inside: HashMap<At, Vec<At>> = HashMap::new();
    let mut waiting: Vec<At> = vec![];
    let mut wrap = |at: At, parent_id: Option<&str>, parent_key_epoch: u64| match parent_id {
        None if here.contains(&parent_key_epoch) || opened(&at) => {}
        None => waiting.push(at),
        Some(id) => inside.entry((id.to_owned(), parent_key_epoch)).or_default().push(at),
    };
    for Item { node, keys, .. } in page.above.iter().chain(&page.items) {
        let parent = node.parent_id.as_deref();
        wrap((node.id.clone(), node.key_epoch), parent, node.parent_key_epoch);
        if let (Some(epoch @ 1..), Some(under @ 1..)) = (node.prev_key_epoch, node.prev_parent_key_epoch) {
            wrap((node.id.clone(), epoch), parent, under);
        }
        for key in keys {
            wrap((node.id.clone(), key.key_epoch), Some(&key.parent_id), key.parent_key_epoch);
        }
    }
    for step in &page.steps {
        wrap((step.node_id.clone(), step.key_epoch), step.parent_id.as_deref(), step.parent_key_epoch);
    }
    let mut waits = HashSet::new();
    while let Some(at) = waiting.pop() {
        waiting.extend(inside.remove(&at).into_iter().flatten());
        waits.insert(at);
    }
    waits
}

/* A page judged with the keys earlier looks found, and each folder those of its items lead to. */
fn look_at(
    workspace_id: String,
    workspace_keys: &[KeptWorkspaceKey],
    family: Option<&KeptFamily>,
    known: &[Known],
    page: &Page,
    beside: &BesidePage,
    tries: Option<u32>,
) -> CoreResult<(KeptLook, Vec<Known>)> {
    let judged = judge_page(workspace_id.clone(), workspace_keys, family, known, page, tries)?;
    let kept = judged.kept;
    let versions_here = workspace_keys.iter().map(|held| held.version).collect();
    let waits = waiting_for_keys(page, &versions_here, |(id, epoch)| kept.had(id, *epoch).next().is_some());
    let looking = Looking {
        workspace_id: &workspace_id,
        versions_here,
        family: family.is_some(),
        nodes: page.above.iter().chain(&page.items).map(|item| (item.node.id.as_str(), &item.node)).collect(),
        kept: &kept,
        whole: judged.whole,
        before: known.iter().map(|each| ((each.node_id.clone(), each.key_epoch), each.whole)).collect(),
        waits,
    };
    let looks = page
        .items
        .iter()
        .zip(&beside.items)
        .map(|(item, beside)| LookVerdict {
            id: item.node.id.clone(),
            change_seq: item.node.change_seq,
            answer: looking.look(item, beside),
        })
        .collect();
    let mut named = HashSet::new();
    let mut folders = vec![];
    for (id, epoch) in page.items.iter().flat_map(|item| looking.places_of(item)) {
        let Some(at) = id.map(|id| (id.to_owned(), epoch)) else { continue };
        let keys = looking.keys_at(&at.0, epoch);
        // Without a key, or with another that may be missing, it is looked at each time.
        if keys.is_empty() || looking.waits.contains(&at) || !named.insert(at.clone()) {
            continue;
        }
        let whole = looking.whole_at(&at);
        folders.push(Known { node_id: at.0, key_epoch: epoch, keys, whole });
    }
    let puts_back =
        |answer: &KeptAnswer| matches!(answer, KeptAnswer::Repair { key: Some(key), .. } if key.back);
    let shut = kept
        .verdicts()
        .into_iter()
        .filter(|verdict| !judged.present.contains(&verdict.id) && !puts_back(&verdict.answer))
        .map(|verdict| verdict.id)
        .collect();
    let above_shut = page
        .above
        .iter()
        .map(|item| &item.node)
        .filter(|node| !judged.present.contains(&node.id))
        .map(|node| ItemAt { id: node.id.clone(), change_seq: node.change_seq })
        .collect();
    Ok((KeptLook { looks, shut, above_shut, keys: Arc::new(kept) }, folders))
}

fn read(page: &str, workspace_id: &str) -> CoreResult<(Page, BesidePage)> {
    let beside = serde_json::from_str(page).map_err(|_| input(UNREADABLE))?;
    Ok((Page::read(page, workspace_id)?, beside))
}

/// What the owner's device makes of the server's look at items a key change
/// failed on: `page` is the answer to `POST …/kept/look`, as it came. `paths`
/// is the walk's own, and holds the folders' keys for its next look. A family
/// folder goes through [`crate::AreaLedger::judge_look`], whose keys never
/// leave it. Refused as [`crate::judge_kept`] refuses a page.
#[cfg_attr(feature = "uniffi", uniffi::export(default(tries = None)))]
pub fn judge_look(
    workspace_id: String,
    workspace_keys: Vec<KeptWorkspaceKey>,
    page: String,
    paths: Arc<LookPaths>,
    tries: Option<u32>,
) -> CoreResult<Arc<KeptLook>> {
    judge_look_in(workspace_id, &workspace_keys, None, &page, &paths, tries).map(Arc::new)
}

/* [`judge_look`] for either kind of drive. */
pub(crate) fn judge_look_in(
    workspace_id: String,
    workspace_keys: &[KeptWorkspaceKey],
    family: Option<&KeptFamily>,
    page: &str,
    paths: &LookPaths,
    tries: Option<u32>,
) -> CoreResult<KeptLook> {
    let (page, beside) = read(page, &workspace_id)?;
    // Held while it judges: a walk looks one page at a time.
    let mut paths = paths.paths.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let nodes: HashMap<&str, &Node> =
        page.above.iter().chain(&page.items).map(|item| (item.node.id.as_str(), &item.node)).collect();
    let known: Vec<Known> = paths
        .iter()
        .map(|path| Known {
            node_id: path.known.node_id.clone(),
            key_epoch: path.known.key_epoch,
            keys: path.known.keys.clone(),
            whole: path.known.whole,
        })
        .collect();
    let (look, folders) = look_at(workspace_id, workspace_keys, family, &known, &page, &beside, tries)?;
    // A folder's keys are as they were found while nothing at or above it has changed.
    for folder in folders {
        let mut change_seq = 0;
        let mut seen = HashSet::new();
        let mut at = Some(folder.node_id.as_str());
        let here = loop {
            let Some(id) = at.filter(|id| seen.insert(*id)) else { break true };
            // One deleted forever, or not on the page: the server is asked each time.
            let Some(node) = nodes.get(id) else { break false };
            change_seq = change_seq.max(node.change_seq);
            at = node.parent_id.as_deref();
        };
        // Left out of this page, then, as the server was told it was had.
        if !here {
            continue;
        }
        let same = |path: &&mut Path| {
            path.known.node_id == folder.node_id && path.known.key_epoch == folder.key_epoch
        };
        match paths.iter_mut().find(same) {
            Some(path) => *path = Path { known: folder, change_seq },
            None => paths.push(Path { known: folder, change_seq }),
        }
    }
    Ok(look)
}

/* A folder's keys as the shared cases give them (`known`). */
#[cfg(any(test, feature = "fixtures"))]
pub struct KnownFolder {
    pub node_id: String,
    pub key_epoch: u64,
    pub keys: Vec<Vec<u8>>,
    pub whole: bool,
}

/* A folder a page leads to: its id, its epoch, whether it is whole, and how many keys it has. */
#[cfg(any(test, feature = "fixtures"))]
pub type LedTo = (String, u64, bool, usize);

/* For the shared cases: a page judged with these folders known, and each folder it leads to. */
#[cfg(any(test, feature = "fixtures"))]
pub fn judge_look_known(
    workspace_id: String,
    workspace_keys: Vec<KeptWorkspaceKey>,
    family: Option<&KeptFamily>,
    known: Vec<KnownFolder>,
    page: &str,
    tries: Option<u32>,
) -> CoreResult<(KeptLook, Vec<LedTo>)> {
    let (page, beside) = read(page, &workspace_id)?;
    let known: Vec<Known> = known
        .into_iter()
        .map(|folder| Known {
            node_id: folder.node_id,
            key_epoch: folder.key_epoch,
            keys: folder.keys.into_iter().map(Zeroizing::new).collect(),
            whole: folder.whole,
        })
        .collect();
    let (look, folders) = look_at(workspace_id, &workspace_keys, family, &known, &page, &beside, tries)?;
    let folders = folders.into_iter().map(|each| (each.node_id, each.key_epoch, each.whole, each.keys.len()));
    Ok((look, folders.collect()))
}
