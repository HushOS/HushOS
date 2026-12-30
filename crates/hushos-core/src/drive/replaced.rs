//! What a manager's device makes of what a key change's batch replaced in a
//! family folder, sent by someone who doesn't manage the family
//! (docs/drive-design.md, "What a member's batch replaced").
//!
//! The twin of `judgeReplaced` and `settleReplaced` in
//! `packages/crypto/src/drive/replaced.ts`, where the rules are explained
//! beside the code, over the opening of `kept.rs`.
//! `fixtures/replaced-cases.md` states them, and `fixtures/replaced-cases.json`
//! holds both to one answer. Change neither twin alone.
//!
//! In two steps: the server's page and the folder's keys in, and for each item
//! either a verdict or what has to be asked first, whose signature holds and
//! which record opens the stored file; then the answers in, and a verdict out.
//! Nothing is asked or sent here.

use crate::drive::drive::{
    metadata_context, metadata_read, version_context, version_envelope_len, MetadataContext, MetadataRead,
    VersionContext,
};
use crate::drive::kept::{
    judge_page, At, FormerKey, FormerName, Item, KeptFamily, KeptKeys, KeptWorkspaceKey, Node, Page, Step,
    SUITE, UNREADABLE,
};
use crate::drive::past::{judge_past, open_past, EarlierRow, PastLook, PastPage, PastTrust};
use crate::drive::ring::{FileAt, HeldKey, PastRepair};
use crate::primitives::bytes::decode;
use crate::primitives::canonical::uuid;
use crate::primitives::envelope::open;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signatures::MAX_SAFE_INTEGER;
use serde::Deserialize;
use std::collections::{BTreeSet, HashMap, HashSet};
use zeroize::Zeroizing;

/* ------------------------------------------------------------------ */
/* The page, as the server sends it (ReplacedPage, packages/drive/src/api.ts) */
/* ------------------------------------------------------------------ */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Version {
    id: String,
    #[serde(flatten)]
    row: EarlierRow,
    #[serde(default)]
    unopened: bool,
    /* Not the file's present one. */
    #[serde(default)]
    earlier: bool,
}

/* A person as the server names them, or as the worker's input and the shared cases do. */
#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum By {
    Id(String),
    Person { id: String },
}

impl By {
    pub(crate) fn id(&self) -> &str {
        match self {
            By::Id(id) | By::Person { id } => id,
        }
    }
}

/* A name, by its version, or a file version's record, by its id. */
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    metadata_version: Option<u64>,
    version_id: Option<String>,
    key_epoch: u64,
    envelope: String,
    replaced_by: Vec<By>,
}

impl Part {
    fn by(&self) -> Vec<String> {
        self.replaced_by.iter().map(|by| by.id().to_owned()).collect()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FormerWrap {
    key_epoch: u64,
    key_envelope: String,
    parent_id: String,
    parent_key_epoch: u64,
}

#[derive(Deserialize)]
struct Replaced {
    keys: Vec<FormerWrap>,
    parts: Vec<Part>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplacedItem {
    node: Node,
    needs_new_keys: bool,
    keys: Vec<FormerKey>,
    names: Vec<FormerName>,
    versions: Vec<Version>,
    replaced: Replaced,
    /* A file's past keys, where it has any. */
    past: Option<PastPage>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplacedPage {
    items: Vec<ReplacedItem>,
    above: Vec<Item>,
    steps: Vec<Step>,
    replaced_steps: Vec<Step>,
    cut: bool,
}

/* What an item has beside what a kept page says of it. */
struct Beside {
    versions: Vec<Version>,
    parts: Vec<Part>,
    past: Option<PastPage>,
    /* How many of the item's former keys a move left: those a batch replaced come after them. */
    moved: usize,
}

impl ReplacedItem {
    /*
     * Of what a page has beside a kept one, what no honest server sends (`Page::is_whole` has the
     * rest). Two records for one name or version would have one of them dropped unseen.
     */
    fn is_whole(&self) -> bool {
        let id = |id: &str| uuid(id, "id").is_ok();
        let from_one = |number: u64| (1..=MAX_SAFE_INTEGER).contains(&number);
        let (mut there, mut names, mut versions) = (HashSet::new(), HashSet::new(), HashSet::new());
        self.versions.iter().all(|each| id(&each.id) && id(&each.row.object_id) && there.insert(&each.id))
            && self.replaced.parts.iter().all(|part| {
                from_one(part.key_epoch)
                    && match (part.metadata_version, &part.version_id) {
                        (Some(name), None) => {
                            from_one(name) && name <= self.node.metadata_version && names.insert(name)
                        }
                        (None, Some(version)) => id(version) && versions.insert(version),
                        _ => false,
                    }
            })
    }
}

impl ReplacedPage {
    /* As a kept page, what a batch replaced among the item's former keys. */
    fn split(self) -> (Page, Vec<Beside>) {
        let mut beside = vec![];
        let items = self.items.into_iter().map(|item| {
            let ReplacedItem { node, needs_new_keys, mut keys, names, versions, replaced, past } = item;
            beside.push(Beside { versions, parts: replaced.parts, past, moved: keys.len() });
            keys.extend(replaced.keys.into_iter().map(|key| FormerKey {
                key_epoch: key.key_epoch,
                key_envelope: key.key_envelope,
                parent_id: key.parent_id,
                parent_key_epoch: key.parent_key_epoch,
                replaced_by: None,
            }));
            Item { node, needs_new_keys, keys, names }
        });
        let items = items.collect();
        let steps = self.steps.into_iter().chain(self.replaced_steps).collect();
        (Page { items, above: self.above, steps, cut: self.cut }, beside)
    }
}

/* ------------------------------------------------------------------ */
/* The answer                                                          */
/* ------------------------------------------------------------------ */

/// Of a kept part that opened: what of the present one, and whose batch
/// replaced it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedPartAsk {
    /// The present one opens.
    pub opens: bool,
    /// It opens with none of the item's keys, every one of them being here.
    pub shut: bool,
    pub by: Vec<String>,
}

/// The kept name, by its version, where the present one isn't the same.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedNameAsk {
    pub version: u64,
    /// At the item's present metadata version, not an earlier one.
    pub current: bool,
    pub part: ReplacedPartAsk,
}

/// A version whose record isn't the same: the stored file is asked.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedVersionAsk {
    pub id: String,
    pub part: ReplacedPartAsk,
}

/// What a page alone doesn't settle of an item.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedAsk {
    pub id: String,
    pub change_seq: u64,
    /// Its present key doesn't open: the one it had goes back.
    pub key: bool,
    pub name: Option<ReplacedNameAsk>,
    pub versions: Vec<ReplacedVersionAsk>,
    /// Something of its past keys goes back, by one of those who replaced
    /// anything of it.
    pub past: Option<Vec<String>>,
    /// Something else is kept that nothing can be said of yet.
    pub unsettled: Option<ReplacedWait>,
    /// The highest folder above it that has no key here now: put right first.
    pub within: Option<String>,
}

/// Why an item is left for a later look.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ReplacedWait {
    /// Not all of the way up from it is here.
    Folder,
    /// A key it had is out of this device's reach.
    Key,
    /// It, or a folder above it, is in the Trash.
    Trash,
    /// Sealed in a format from later than this app.
    Format,
    /// Too much for one page: ask for this item by itself.
    Alone,
    /// A name given since doesn't open, and it isn't certain that nothing does.
    Name,
    /// Neither name is what its writer signed.
    Signature,
    /// Who wrote a name can't be told now: a half of its signature, or an
    /// answer about somebody, isn't here.
    Unchecked,
    /// Neither record opens the stored file.
    File,
    /// The stored file couldn't be asked just now.
    Fetch,
    /// Who signed a past key's list can't be told now.
    List,
    /// No key here opens an earlier version whose key a batch named, or
    /// couldn't. Or the file has more past keys, or versions to compare, than
    /// one key change takes.
    Unnamed,
}

/// Of an asked name, whose signature holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedNameAnswer {
    /// The present one is what its writer signed, and that signature holds.
    pub attested: bool,
    /// The kept one's does.
    pub holds: bool,
    /// That can't be told now of the one it hangs on.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub unsure: bool,
}

/// Whose content key opens a version's stored file, the present one tried
/// first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ReplacedFile {
    Present,
    Kept,
    Neither,
    Unreachable,
    /// It wasn't asked: the kept record's own writer signed it, and is in the
    /// family. It counts only where nothing opens the present one.
    Signed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedAnswers {
    pub name: Option<ReplacedNameAnswer>,
    /// By version id. One left out counts as unreachable.
    pub versions: HashMap<String, ReplacedFile>,
}

/// What to do with one item.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ReplacedAnswer {
    /// Nothing is lost: confirm it with the verdict's `change_seq`.
    Confirm,
    /// A key change of it, or of `within`, with the kept `key`, name (of that
    /// metadata version) and versions in place of the present ones. It drops
    /// nothing: the item is compared once more. `by` is the one person whose
    /// batch replaced what goes back, if it was one.
    PutBack {
        key: bool,
        name: Option<u64>,
        versions: Vec<String>,
        within: Option<String>,
        by: Option<String>,
    },
    /// Not now.
    Wait { reason: ReplacedWait },
}

/// The answer for one of the page's items, as it was at `change_seq`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedVerdict {
    pub id: String,
    pub change_seq: u64,
    pub answer: ReplacedAnswer,
    /// Of what goes back: some of it is of the file's past keys, which its key
    /// change puts right.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub past: bool,
}

/* ------------------------------------------------------------------ */
/* Judging                                                             */
/* ------------------------------------------------------------------ */

type Secret = Zeroizing<Vec<u8>>;

/* What opened of an item, for what goes back of it: wiped when it is let go of. */
#[derive(Default)]
pub struct ReplacedHeld {
    /* The key it had, where the present one doesn't open. */
    pub(crate) key: Option<Secret>,
    /* Those it has now: the present one, or those kept of it since by a move. */
    pub(crate) present: Vec<Secret>,
    pub(crate) name: Option<Secret>,
    /* What opens the kept record, and what opens the one there is now, if a key does. */
    pub(crate) versions: HashMap<String, (Secret, Option<Secret>)>,
    pub(crate) past: Option<PastRepair>,
}

pub struct JudgedReplaced {
    pub verdicts: Vec<ReplacedVerdict>,
    pub asks: Vec<ReplacedAsk>,
    /* For each ask, by the item's id. */
    pub held: HashMap<String, ReplacedHeld>,
}

enum Judged {
    Settled(ReplacedAnswer),
    Asked(ReplacedAsk, Box<ReplacedHeld>),
}

struct Comparing<'a> {
    workspace_id: &'a str,
    changing: bool,
    nodes: HashMap<&'a str, &'a Node>,
    kept: &'a KeptKeys,
    whole: bool,
    /* Folders and items whose present key opens through the drive as it is now. */
    present: &'a HashSet<String>,
    /* Folders and items a key may be missing for here. */
    closed: &'a HashSet<At>,
    trust: Option<&'a PastTrust<'a>>,
}

/* A record's bytes under the first of `keys` that opens it. */
fn read<'k>(envelope: &str, keys: &'k [Secret], aad: &[u8]) -> Option<(&'k Secret, Secret)> {
    let bytes = decode("envelope", envelope, None).ok()?;
    keys.iter().find_map(|key| Some((key, Zeroizing::new(open(key, &bytes, aad).ok()?))))
}

impl<'a> Comparing<'a> {
    /* From the item up, itself first. A page whose folders lead round ends where it began. */
    fn chain_of(&self, node: &'a Node) -> Vec<&'a Node> {
        let mut seen = HashSet::new();
        let mut chain = vec![];
        let mut at = Some(node);
        while let Some(node) = at.filter(|node| seen.insert(node.id.as_str())) {
            chain.push(node);
            at = node.parent_id.as_deref().and_then(|id| self.nodes.get(id).copied());
        }
        chain
    }

    fn is_closed(&self, node_id: &str, key_epoch: u64) -> bool {
        self.closed.contains(&(node_id.to_owned(), key_epoch))
    }

    fn name_context(&self, node: &Node, metadata_version: u64) -> MetadataContext {
        MetadataContext {
            workspace_id: self.workspace_id.to_owned(),
            node_id: node.id.clone(),
            metadata_version,
        }
    }

    /* Which of `keys` opens a name, if it is one. */
    fn name_key<'k>(
        &self,
        node: &Node,
        envelope: &str,
        version: u64,
        keys: &'k [Secret],
    ) -> Option<&'k Secret> {
        let context = self.name_context(node, version);
        let envelope = decode("metadataEnvelope", envelope, None).ok()?;
        keys.iter().find(|key| !matches!(metadata_read(&context, key, &envelope), MetadataRead::Unopened))
    }

    fn judge(&self, item: &'a Item, beside: &Beside) -> CoreResult<Judged> {
        let node = &item.node;
        let wait = |reason| Ok(Judged::Settled(ReplacedAnswer::Wait { reason }));
        let chain = self.chain_of(node);
        if chain.iter().any(|each| each.envelope_suite != SUITE)
            || beside.versions.iter().any(|each| version_envelope_len(each.row.content_suite).is_err())
        {
            return wait(ReplacedWait::Format);
        }
        // Not all of the way up is here: nothing is known of the folder it is in.
        if chain.last().is_some_and(|top| top.parent_id.is_some()) {
            return wait(ReplacedWait::Folder);
        }
        if beside.past.as_ref().is_some_and(PastPage::is_too_much) {
            return wait(ReplacedWait::Unnamed);
        }
        let keys_at = |epoch: u64| -> Vec<Secret> { self.kept.had(&node.id, epoch).cloned().collect() };
        let opens_now = self.present.contains(&node.id);
        let present = keys_at(node.key_epoch);
        let (moved, replaced) = item.keys.split_at(beside.moved);
        // Of the key it has now, and of any a move left waiting, whether one may be missing here.
        let own = node.parent_id.as_deref().map(|parent| (parent, node.parent_key_epoch));
        let all = self.whole
            && own
                .into_iter()
                .chain(
                    moved
                        .iter()
                        .filter(|key| key.key_epoch == node.key_epoch)
                        .map(|key| (key.parent_id.as_str(), key.parent_key_epoch)),
                )
                .all(|(parent, epoch)| !self.is_closed(parent, epoch));
        // Whether a key the item had at that epoch may be missing here.
        let missing = |epoch: u64| {
            let mut wraps = replaced.iter().filter(|key| key.key_epoch == epoch).peekable();
            wraps.peek().is_none() || wraps.any(|key| self.is_closed(&key.parent_id, key.parent_key_epoch))
        };
        // Nothing is certain of an item some of whose page was left out.
        let mut unsettled = (!self.whole).then_some(ReplacedWait::Key);
        let mut mine = ReplacedHeld::default();

        let named = (!node.metadata_unopened)
            .then(|| self.name_key(node, &node.metadata_envelope, node.metadata_version, &present))
            .flatten();
        let mut name = None;
        let mut names: Vec<(u64, &Part)> =
            beside.parts.iter().filter_map(|part| Some((part.metadata_version?, part))).collect();
        names.sort_by_key(|(version, _)| std::cmp::Reverse(*version));
        for (version, part) in names {
            let current = version == node.metadata_version;
            // One given since that opens is somebody's later word, and stands.
            if named.is_some() && !current {
                break;
            }
            let keys = keys_at(part.key_epoch);
            let Some(key) = self.name_key(node, &part.envelope, version, &keys) else {
                if missing(part.key_epoch) {
                    unsettled.get_or_insert(ReplacedWait::Key);
                }
                continue;
            };
            mine.key.get_or_insert_with(|| key.clone());
            if !current && !all {
                unsettled.get_or_insert(ReplacedWait::Name);
                break;
            }
            let aad = metadata_context(&self.name_context(node, version))?;
            let own = named.and_then(|named| {
                read(&node.metadata_envelope, std::slice::from_ref(named), &aad).map(|(_, record)| record)
            });
            let kept = read(&part.envelope, std::slice::from_ref(key), &aad).map(|(_, record)| record);
            if own.is_some() && own == kept {
                break;
            }
            let opens = named.is_some();
            name = Some(ReplacedNameAsk {
                version,
                current,
                part: ReplacedPartAsk { opens, shut: !opens && all, by: part.by() },
            });
            mine.name = Some(key.clone());
            break;
        }

        // The page names the file's earlier versions, and has each beside it.
        let row_of = |_, id: &str| beside.versions.iter().find(|each| each.id == id).map(|each| &each.row);
        let past = beside.past.as_ref().map(|past| past.read(row_of)).transpose()?;
        let mut epochs: Vec<u64> = vec![];
        for key in replaced {
            if !epochs.contains(&key.key_epoch) {
                epochs.push(key.key_epoch);
            }
        }
        let had: Vec<HeldKey> = epochs
            .into_iter()
            .flat_map(|epoch| keys_at(epoch).into_iter().map(move |key| HeldKey { key, epoch }))
            .collect();
        let look = past.as_ref().map(|past| PastLook {
            at: FileAt { workspace_id: self.workspace_id, node_id: &node.id },
            past,
            present: &present,
            had: &had,
            missing: !all || replaced.iter().any(|key| missing(key.key_epoch)),
        });
        let ring = look.as_ref().map(open_past).transpose()?;
        let past_keys: Vec<Secret> =
            ring.iter().flat_map(|ring| ring.known.iter()).map(|(_, each)| each.key.clone()).collect();
        let mut versions = vec![];
        for part in &beside.parts {
            let Some(version) =
                part.version_id.as_ref().and_then(|id| beside.versions.iter().find(|each| each.id == *id))
            else {
                continue;
            };
            let context = VersionContext {
                workspace_id: self.workspace_id.to_owned(),
                node_id: node.id.clone(),
                version_id: version.id.clone(),
                object_id: version.row.object_id.clone(),
            };
            let aad = version_context(&context, version.row.content_suite)?;
            let keys = keys_at(part.key_epoch);
            let Some((key, kept)) = read(&part.envelope, &keys, &aad) else {
                if missing(part.key_epoch) {
                    unsettled.get_or_insert(ReplacedWait::Key);
                }
                continue;
            };
            mine.key.get_or_insert_with(|| key.clone());
            // The present version is under the present key. An earlier one may be under a past one, marked or not.
            let ring = ring.as_ref().filter(|_| version.earlier);
            let under = |keys| read(&version.row.content_key_envelope, keys, &aad);
            let own = (!version.unopened || ring.is_some())
                .then(|| under(&present).or_else(|| under(if version.earlier { &past_keys } else { &[] })))
                .flatten();
            if own.as_ref().is_some_and(|(_, record)| *record == kept) {
                continue;
            }
            let opens = own.is_some();
            let shut = !opens && all && !ring.is_some_and(|ring| ring.missing);
            versions.push(ReplacedVersionAsk {
                id: version.id.clone(),
                part: ReplacedPartAsk { opens, shut, by: part.by() },
            });
            let own = own.map(|(key, _)| key.clone());
            mine.versions.insert(version.id.clone(), (key.clone(), own));
        }
        if let (Some(look), Some(ring)) = (&look, &ring) {
            let judged = judge_past(look, ring, self.trust)?;
            mine.past = judged.repair;
            unsettled = unsettled.or(judged.wait);
        }

        // With a key a move left waiting, that is what puts it right (kept.rs), and this look comes after.
        if !opens_now && !present.is_empty() {
            unsettled.get_or_insert(ReplacedWait::Key);
        }
        let key = !opens_now && present.is_empty() && mine.key.is_some();
        if !key {
            mine.key = None;
        }
        let shut_above: Vec<&&Node> =
            chain[1..].iter().filter(|folder| !self.present.contains(&folder.id)).collect();
        if !key && name.is_none() && versions.is_empty() && mine.past.is_none() {
            // While a folder above it has no key, nothing was compared.
            if !shut_above.is_empty() {
                return wait(ReplacedWait::Folder);
            }
            return match unsettled {
                Some(reason) => wait(reason),
                None => Ok(Judged::Settled(ReplacedAnswer::Confirm)),
            };
        }
        if !self.changing && chain.iter().any(|each| each.trashed()) {
            return wait(ReplacedWait::Trash);
        }
        let within = shut_above.last().map(|folder| folder.id.clone());
        let past = mine.past.is_some().then(|| beside.parts.iter().flat_map(Part::by).collect());
        mine.present = present;
        let ask = ReplacedAsk {
            id: node.id.clone(),
            change_seq: node.change_seq,
            key,
            name,
            versions,
            past,
            unsettled,
            within,
        };
        Ok(Judged::Asked(ask, Box::new(mine)))
    }
}

/// What a page of replaced keys and records says by itself. `changing`: asked
/// in a key change that is under way, which gives what is in the Trash new
/// keys as well. `trust`: who may close a file's past keys, and without it
/// that can't be told. Refused for a page nothing may be decided from, as
/// [`crate::judge_kept`] refuses one.
#[allow(clippy::too_many_arguments)]
pub fn judge_replaced_in(
    workspace_id: &str,
    workspace_keys: &[KeptWorkspaceKey],
    family: Option<&KeptFamily>,
    page: &str,
    changing: bool,
    tries: Option<u32>,
    trust: Option<&PastTrust>,
) -> CoreResult<JudgedReplaced> {
    let page: ReplacedPage = serde_json::from_str(page).map_err(|_| input(UNREADABLE))?;
    let items_whole = page.items.iter().all(ReplacedItem::is_whole);
    let (page, beside) = page.split();
    if !items_whole || !page.is_whole(workspace_id) {
        return Err(input(UNREADABLE));
    }
    let judged = judge_page(workspace_id.to_owned(), workspace_keys, family, &[], &page, tries)?;
    let comparing = Comparing {
        workspace_id,
        changing,
        nodes: page.above.iter().chain(&page.items).map(|item| (item.node.id.as_str(), &item.node)).collect(),
        kept: &judged.kept,
        whole: judged.whole,
        present: &judged.present,
        closed: &judged.closed,
        trust,
    };
    let mut out = JudgedReplaced { verdicts: vec![], asks: vec![], held: HashMap::new() };
    // Each by itself, where not all of the page could be tried.
    let alone = !judged.whole && page.items.len() > 1;
    for (item, beside) in page.items.iter().zip(&beside) {
        let judged = if alone {
            Judged::Settled(ReplacedAnswer::Wait { reason: ReplacedWait::Alone })
        } else {
            comparing.judge(item, beside)?
        };
        let Node { id, change_seq, .. } = &item.node;
        match judged {
            Judged::Settled(answer) => {
                out.verdicts.push(ReplacedVerdict {
                    id: id.clone(),
                    change_seq: *change_seq,
                    answer,
                    past: false,
                });
            }
            Judged::Asked(ask, held) => {
                out.asks.push(ask);
                out.held.insert(id.clone(), *held);
            }
        }
    }
    Ok(out)
}

/// What becomes of an item, once its questions are answered.
pub fn settle_replaced(ask: &ReplacedAsk, answers: &ReplacedAnswers) -> ReplacedVerdict {
    let verdict =
        |answer| ReplacedVerdict { id: ask.id.clone(), change_seq: ask.change_seq, answer, past: false };
    let file = |version: &ReplacedVersionAsk| match answers.versions.get(&version.id) {
        None => ReplacedFile::Unreachable,
        Some(ReplacedFile::Signed) if version.part.shut => ReplacedFile::Kept,
        Some(ReplacedFile::Signed) => ReplacedFile::Unreachable,
        Some(answer) => *answer,
    };
    // A file that can't be asked says nothing, so nothing of the item is decided.
    if ask.versions.iter().any(|version| file(version) == ReplacedFile::Unreachable) {
        return verdict(ReplacedAnswer::Wait { reason: ReplacedWait::Fetch });
    }
    let mut unsettled = ask.unsettled;
    let mut back: Vec<&ReplacedPartAsk> = vec![];
    let mut name = None;
    if ask.name.is_some() && answers.name.is_some_and(|name| name.unsure) {
        unsettled = Some(ReplacedWait::Unchecked);
    } else if let Some(asked) = ask.name.as_ref().filter(|_| !answers.name.is_some_and(|name| name.attested))
    {
        // One before a name given since is asked about only where nothing opens that, for certain.
        if !asked.part.opens || answers.name.is_some_and(|name| name.holds) {
            name = Some(asked.version);
            back.push(&asked.part);
        } else {
            unsettled.get_or_insert(ReplacedWait::Signature);
        }
    }
    let versions: Vec<&ReplacedVersionAsk> =
        ask.versions.iter().filter(|version| file(version) == ReplacedFile::Kept).collect();
    back.extend(versions.iter().map(|version| &version.part));
    if ask.versions.iter().any(|version| file(version) == ReplacedFile::Neither) {
        unsettled.get_or_insert(ReplacedWait::File);
    }
    if !ask.key && back.is_empty() && ask.past.is_none() {
        return verdict(match unsettled {
            Some(reason) => ReplacedAnswer::Wait { reason },
            None => ReplacedAnswer::Confirm,
        });
    }
    let people: BTreeSet<&String> =
        back.iter().flat_map(|part| &part.by).chain(ask.past.iter().flatten()).collect();
    let by = match people.len() {
        1 => people.into_iter().next().cloned(),
        _ => None,
    };
    let versions = versions.into_iter().map(|version| version.id.clone()).collect();
    let answer = ReplacedAnswer::PutBack { key: ask.key, name, versions, within: ask.within.clone(), by };
    ReplacedVerdict { past: ask.past.is_some(), ..verdict(answer) }
}

/// The page for these items alone, out of one that has more: each by itself
/// where there was too much to try for all of them ([`ReplacedWait::Alone`]).
/// Folders among the others stay, as an item may be in one. None for a page
/// that isn't one.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn replaced_page_of(page: String, items: Vec<String>) -> Option<String> {
    let mut page: serde_json::Value = serde_json::from_str(&page).ok()?;
    let named = |row: &serde_json::Value| {
        row["node"]["id"].as_str().is_some_and(|id| items.iter().any(|item| item == id))
    };
    let (own, rest): (Vec<_>, Vec<_>) =
        std::mem::take(page["items"].as_array_mut()?).into_iter().partition(named);
    page["items"] = own.into();
    let folders = rest.into_iter().filter(|row| row["node"]["kind"] == "folder");
    page["above"].as_array_mut()?.extend(folders);
    Some(page.to_string())
}

/// An item something goes back of, for [`replaced_targets`].
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedDue {
    pub id: String,
    /// The folder above it that is put right first ([`ReplacedAnswer::PutBack`]).
    pub within: Option<String>,
}

/// The items to change the keys of, so that everything due goes back: each by
/// itself, or the folder above it that has no key here, and never one inside
/// another. With more of them than `most`, those in one folder become that
/// folder, the fullest first; a family's top folder is never one. `parents`:
/// the folder each item and folder the pages had is in, none for the top one.
/// The twin of `targetsOf` in `packages/drive/src/replaced.ts`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn replaced_targets(
    due: Vec<ReplacedDue>,
    parents: HashMap<String, Option<String>>,
    most: u32,
) -> Vec<String> {
    let is_due: HashSet<&str> = due.iter().map(|each| each.id.as_str()).collect();
    let mut targets: Vec<String> = vec![];
    for each in &due {
        // Its folder can't be put right yet, so nor can it.
        if each.within.as_deref().is_some_and(|folder| !is_due.contains(folder)) {
            continue;
        }
        let target = each.within.as_ref().unwrap_or(&each.id);
        if !targets.contains(target) {
            targets.push(target.clone());
        }
    }
    let parent = |id: &str| parents.get(id).and_then(Option::as_ref);
    let above = |id: &str| {
        let mut above: Vec<String> = vec![];
        let mut at = parent(id);
        while let Some(folder) = at.filter(|folder| !above.contains(folder)) {
            above.push(folder.clone());
            at = parent(folder);
        }
        above
    };
    let outermost = |targets: Vec<String>| -> Vec<String> {
        let all: HashSet<String> = targets.iter().cloned().collect();
        targets.into_iter().filter(|id| !above(id).iter().any(|folder| all.contains(folder))).collect()
    };
    targets = outermost(targets);
    while targets.len() > most as usize {
        let mut inside: Vec<(&String, usize)> = vec![];
        for folder in targets.iter().filter_map(|id| parent(id)).filter(|folder| parent(folder).is_some()) {
            match inside.iter_mut().find(|(each, _)| *each == folder) {
                Some((_, count)) => *count += 1,
                None => inside.push((folder, 1)),
            }
        }
        // Of two as full, the first.
        let fullest = inside.iter().rev().max_by_key(|(_, count)| *count);
        let Some((folder, _)) = fullest.filter(|(_, count)| *count > 1) else { break };
        let folder = (*folder).clone();
        targets.push(folder);
        targets = outermost(targets);
    }
    targets
}

#[cfg(any(test, feature = "fixtures"))]
impl ReplacedHeld {
    /* For the shared cases only: the item's own key, its name's, and each version's. */
    #[allow(clippy::type_complexity)]
    pub fn opened(&self) -> (Option<Vec<u8>>, Option<Vec<u8>>, HashMap<String, Vec<u8>>) {
        let bytes = |key: &Secret| key.to_vec();
        (
            self.key.as_ref().map(bytes),
            self.name.as_ref().map(bytes),
            self.versions.iter().map(|(id, (key, _))| (id.clone(), key.to_vec())).collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn due(items: &[(&str, Option<&str>)]) -> Vec<ReplacedDue> {
        let one = |(id, within): &(&str, Option<&str>)| ReplacedDue {
            id: id.to_string(),
            within: within.map(str::to_owned),
        };
        items.iter().map(one).collect()
    }
    fn parents(folders: &[(&str, &[&str])]) -> HashMap<String, Option<String>> {
        let mut out = HashMap::from([("top".to_string(), None)]);
        for (folder, items) in folders {
            out.extend(items.iter().map(|id| (id.to_string(), Some(folder.to_string()))));
        }
        out
    }

    #[test]
    fn an_item_goes_back_with_the_folder_above_it_that_has_no_key() {
        let at = parents(&[("top", &["a", "b"]), ("a", &["a1", "a2"]), ("b", &["b1"])]);
        let targets = |items: &[(&str, Option<&str>)]| replaced_targets(due(items), at.clone(), 25);
        assert_eq!(targets(&[("a", None), ("a1", Some("a")), ("b1", None)]), ["a", "b1"]);
        assert_eq!(targets(&[("a1", None), ("a", None)]), ["a"]);
        // Nor is one whose folder can't be put right yet.
        assert_eq!(targets(&[("a1", Some("a")), ("b1", None)]), ["b1"]);
    }

    #[test]
    fn too_many_in_one_folder_are_changed_with_it_and_never_the_top_folder() {
        let at = parents(&[("top", &["a", "b", "c", "d"]), ("a", &["a1", "a2", "a3"]), ("b", &["b1"])]);
        let items = due(&[("a1", None), ("a2", None), ("a3", None), ("b1", None)]);
        assert_eq!(replaced_targets(items.clone(), at.clone(), 4).len(), 4);
        assert_eq!(replaced_targets(items, at.clone(), 2), ["b1", "a"]);
        assert_eq!(replaced_targets(due(&[("a", None), ("b", None), ("c", None)]), at, 1), ["a", "b", "c"]);
    }
}
