//! What one walk of a key change knows of the items it couldn't re-key: which
//! to have looked at, what the looks said, and what follows from it. The apps
//! do the asking and the sending; every decision is here, so both phones make
//! the same ones. The twin of the web's walk (`look`, `setAside` and
//! `givenAgain` in `packages/drive/src/client.ts`).
//!
//! Only the owner, or a family's manager, is served a look. Anyone else's walk
//! goes past such items, for theirs to finish.

use crate::drive::kept::{KeptFamily, KeptKeys, KeptWorkspaceKey, UNREADABLE};
use crate::drive::look::{judge_look_in, HadPath, KeptLook, LookAnswer, LookName, LookPaths};
use crate::groups::rotation_records::{CarriedParts, PutBackName};
use crate::primitives::bytes::decode;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signatures::Integrity;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

/* The most items a look asks about at once (MAX_LOOK on the web, and the server's own limit). */
const LOOK_MAX: usize = 200;

/// A look to ask the server for.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LookAsk {
    pub items: Vec<String>,
    pub had: Vec<HadPath>,
}

/// An item as it was at a change number.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ItemAt {
    pub id: String,
    pub change_seq: u64,
}

/// A kept name that goes back in an item's name's place.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LookedName {
    pub id: String,
    pub version: u64,
}

/// What an answered look asks of the app, in this order.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LookStep {
    /// Say what each of these kept records verifies as ([`WalkLooks::checked`]).
    pub names: Vec<LookedName>,
    /// Draw a fresh epoch for each ([`WalkLooks::given_again`]), and ask for
    /// them as the change's work has them: they are no work, and go first.
    pub again: Vec<String>,
    /// Set these aside, and say what the server did ([`WalkLooks::set_aside`]).
    pub freeze: Vec<ItemAt>,
}

/// What became of an item the server was asked to set aside.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SetAsideResult {
    pub id: String,
    /// The server's status for it was `ok`.
    pub done: bool,
    /// The change number that gave it.
    pub change_seq: Option<u64>,
}

/// The epoch an item given a dead key takes another at. `before`: it goes from
/// its previous envelope, else from the present one, which a kept key opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AgainAt {
    pub epoch: u64,
    pub before: bool,
}

/// What the looks said of an item as it is now: the parts that may go along,
/// and every key it has had, to open the rest with.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LookedParts {
    pub parts: CarriedParts,
    pub keys: Arc<KeptKeys>,
}

struct Decided {
    change_seq: u64,
    looked: LookedParts,
}

#[derive(Default)]
struct State {
    /* This account isn't served looks, or the server has none. */
    refused: bool,
    asking: Vec<String>,
    in_flight: Vec<String>,
    /* Each item at the change number it was looked at: not looked at again unless it changes. */
    looked_at: HashMap<String, u64>,
    /* Asked for, and not there. */
    gone: HashSet<String>,
    undecided: Vec<String>,
    moved: bool,
    shut_above: bool,
    decided: HashMap<String, Decided>,
    /* Of the last answer: whether each goes from its previous envelope, and which nothing opens for certain. */
    giving: HashMap<String, bool>,
    sure: HashSet<String>,
    again: HashMap<String, AgainAt>,
    /* Each item that was to be given another key and wasn't, at the change number it was looked at: not tried so twice. */
    not_given: HashMap<String, u64>,
}

/// The looks of one walk ([module docs](self)). A new walk begins with a new one.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct WalkLooks {
    workspace_id: String,
    root_id: String,
    target_epoch: u64,
    paths: Arc<LookPaths>,
    state: Mutex<State>,
}

/* What the walk reads of a page beside its verdicts. */
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    id: String,
    parent_id: Option<String>,
    key_epoch: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeptKey {
    key_epoch: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeptName {
    key_epoch: u64,
    metadata_version: u64,
    metadata_envelope: String,
}

#[derive(Deserialize)]
struct Around {
    node: Row,
    keys: Vec<KeptKey>,
    names: Vec<KeptName>,
}

#[derive(Deserialize)]
struct LookPage {
    items: Vec<Around>,
    above: Vec<Around>,
    /* Items to ask for again: there was too much around all of them. */
    #[serde(default)]
    left: Vec<String>,
}

impl LookPage {
    /* Whether an item is the change's own, or in it. */
    fn in_change(&self, id: &str, root_id: &str) -> bool {
        let nodes: HashMap<&str, &Row> =
            self.above.iter().chain(&self.items).map(|each| (each.node.id.as_str(), &each.node)).collect();
        let mut seen = HashSet::new();
        let mut at = Some(id);
        while let Some(id) = at.filter(|id| seen.insert(*id)) {
            if id == root_id {
                return true;
            }
            at = nodes.get(id).and_then(|node| node.parent_id.as_deref());
        }
        false
    }
}

impl WalkLooks {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /* [`WalkLooks::answered`] for either kind of drive. */
    pub(crate) fn answered_in(
        &self,
        workspace_keys: &[KeptWorkspaceKey],
        family: Option<&KeptFamily>,
        page: &str,
    ) -> CoreResult<LookStep> {
        let look = judge_look_in(self.workspace_id.clone(), workspace_keys, family, page, &self.paths, None)?;
        let page: LookPage = serde_json::from_str(page).map_err(|_| input(UNREADABLE))?;
        Ok(self.take(&look, &page, family.is_some()))
    }

    /* For the shared cases: a page as either kind of drive judges it. */
    #[cfg(any(test, feature = "fixtures"))]
    pub fn answered_as(
        &self,
        workspace_keys: &[KeptWorkspaceKey],
        family: Option<&KeptFamily>,
        page: &str,
    ) -> CoreResult<LookStep> {
        self.answered_in(workspace_keys, family, page)
    }

    fn take(&self, look: &KeptLook, page: &LookPage, family: bool) -> LookStep {
        let mut guard = self.lock();
        let state = &mut *guard;
        let asked = std::mem::take(&mut state.in_flight);
        let mut step = LookStep::default();
        (state.giving, state.sure) = Default::default();
        for verdict in look.looks() {
            state.looked_at.insert(verdict.id.clone(), verdict.change_seq);
        }
        let there = |id: &String| state.looked_at.contains_key(id) || page.left.contains(id);
        state.gone.extend(asked.into_iter().filter(|id| !there(id)));
        let mut next = page.left.clone();
        next.append(&mut state.asking);
        state.asking = next;
        // A folder above that opens for nobody itself is what is looked at next, wherever it is.
        for folder in look.above_shut() {
            if !state.asking.contains(&folder.id)
                && state.looked_at.get(&folder.id) != Some(&folder.change_seq)
            {
                state.asking.push(folder.id);
            }
        }
        let shut = look.shut();
        for (verdict, item) in look.looks().into_iter().zip(&page.items) {
            let id = verdict.id;
            if !page.in_change(&id, &self.root_id) {
                // Not this change's to give new keys, whatever opens it: the change's own item is set aside
                // where this is why it can't have them ([`WalkLooks::take_shut_above`]).
                state.shut_above |= !matches!(verdict.answer, LookAnswer::Wait { .. }) && shut.contains(&id);
                continue;
            }
            let (again, name, carried, partial) = match verdict.answer {
                LookAnswer::Rekey { again, name, carried, partial } => (again, name, carried, partial),
                LookAnswer::Freeze { sure } => {
                    if sure {
                        state.sure.insert(id.clone());
                    }
                    step.freeze.push(ItemAt { id, change_seq: verdict.change_seq });
                    continue;
                }
                LookAnswer::Wait { .. } => {
                    state.undecided.push(id);
                    continue;
                }
            };
            // At the target already, and moved with noise since it was made: a family's change carries no key
            // but one its folder's present key leads to (NOT_CARRIED), so it gets another from the kept one.
            let kept = family
                && item.node.key_epoch >= self.target_epoch
                && item.keys.iter().any(|key| key.key_epoch == item.node.key_epoch);
            if (again || kept) && state.not_given.get(&id) == Some(&verdict.change_seq) {
                state.undecided.push(id);
                continue;
            }
            state.moved = true;
            let put_back = match name {
                LookName::Kept { version } => item
                    .names
                    .iter()
                    .find(|name| name.metadata_version == version && name.key_epoch == item.node.key_epoch)
                    .and_then(|name| decode("metadataEnvelope", &name.metadata_envelope, None).ok())
                    .map(|envelope| PutBackName {
                        metadata_version: version,
                        envelope,
                        prior: Integrity::Unchecked,
                    }),
                _ => None,
            };
            if let Some(name) = &put_back {
                step.names.push(LookedName { id: id.clone(), version: name.metadata_version });
            }
            let parts =
                CarriedParts { put_back, name: name == LookName::Carried, versions: carried, hold: partial };
            let looked = LookedParts { parts, keys: look.keys() };
            state.decided.insert(id.clone(), Decided { change_seq: verdict.change_seq, looked });
            if again || kept {
                state.giving.insert(id.clone(), again);
                step.again.push(id);
            }
        }
        step
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl WalkLooks {
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(workspace_id: String, root_id: String, target_epoch: u64) -> Arc<Self> {
        let state = Mutex::default();
        Arc::new(WalkLooks { workspace_id, root_id, target_epoch, paths: LookPaths::new(), state })
    }

    /// The walk couldn't re-key this item, or open this folder (`change_seq`
    /// none for one it has no row of). Whether a look at it is still to come:
    /// false once it had one as it is now, or no look can be had.
    pub fn failed(&self, id: String, change_seq: Option<u64>) -> bool {
        let mut state = self.lock();
        let looked = state.looked_at.get(&id).is_some_and(|at| change_seq.is_none_or(|seq| seq == *at));
        if state.refused || looked || state.gone.contains(&id) {
            return false;
        }
        if !state.asking.contains(&id) && !state.in_flight.contains(&id) {
            state.asking.push(id);
        }
        true
    }

    /// The next look to ask for; none when nothing is left to look at. The same
    /// one again until it is answered.
    pub fn ask(&self) -> Option<LookAsk> {
        let mut state = self.lock();
        if state.refused {
            return None;
        }
        if state.in_flight.is_empty() {
            let count = state.asking.len().min(LOOK_MAX);
            state.in_flight = state.asking.drain(..count).collect();
        }
        let items = state.in_flight.clone();
        (!items.is_empty()).then(|| LookAsk { items, had: self.paths.had() })
    }

    /// Not this account's to look at (403), a server without looks (404), or
    /// an answer the core refuses: the walk goes past what doesn't open.
    pub fn refuse(&self) {
        let mut state = self.lock();
        state.refused = true;
        (state.asking, state.in_flight) = Default::default();
    }

    /// The server's answer to [`WalkLooks::ask`] for a personal drive, as it
    /// came. A family folder's goes through [`crate::AreaLedger::look_answered`].
    pub fn answered(&self, workspace_keys: Vec<KeptWorkspaceKey>, page: String) -> CoreResult<LookStep> {
        self.answered_in(&workspace_keys, None, &page)
    }

    /// What the kept record that goes back verified as, which is how the name is
    /// signed. Until it is said, the name can't go back.
    pub fn checked(&self, id: String, prior: Integrity) {
        let mut state = self.lock();
        let parts = state.decided.get_mut(&id).map(|decided| &mut decided.looked.parts);
        if let Some(name) = parts.and_then(|parts| parts.put_back.as_mut()) {
            name.prior = prior;
        }
    }

    /// Whether a look is to be asked for.
    pub fn wanted(&self) -> bool {
        let state = self.lock();
        !state.refused && !(state.asking.is_empty() && state.in_flight.is_empty())
    }

    /// The fresh epochs drawn for [`LookStep::again`], from `from` on, in its order.
    pub fn given_again(&self, ids: Vec<String>, from: u64) {
        let mut guard = self.lock();
        let state = &mut *guard;
        for (id, epoch) in ids.into_iter().zip(from..) {
            if let Some(before) = state.giving.get(&id).copied() {
                state.again.insert(id, AgainAt { epoch, before });
            }
        }
    }

    /// What the server did with [`LookStep::freeze`]. Those nothing opens, for
    /// certain, at the change number each has now: only they may be deleted
    /// forever from where they are said not to open.
    pub fn set_aside(&self, results: Vec<SetAsideResult>) -> Vec<ItemAt> {
        let mut state = self.lock();
        state.moved |= results.iter().any(|result| result.done);
        results
            .into_iter()
            .filter(|result| result.done && state.sure.contains(&result.id))
            .filter_map(|result| Some(ItemAt { id: result.id, change_seq: result.change_seq? }))
            .collect()
    }

    /// Every look is answered: whether they found a way through, so that the
    /// work is read from its top again. What was waited for may be there then,
    /// so an item left undecided may be looked at once more.
    pub fn settle(&self) -> bool {
        let mut state = self.lock();
        let undecided = std::mem::take(&mut state.undecided);
        let moved = std::mem::take(&mut state.moved);
        if moved {
            for id in undecided {
                state.looked_at.remove(&id);
            }
        } else {
            state.undecided = undecided;
        }
        moved
    }

    /// What the looks said of an item whose key opens, while it is as it was then.
    pub fn parts(&self, id: String, change_seq: u64) -> Option<LookedParts> {
        self.lock()
            .decided
            .get(&id)
            .filter(|decided| decided.change_seq == change_seq)
            .map(|decided| decided.looked.clone())
    }

    /// The fresh epoch an item given a dead key takes another at.
    pub fn again(&self, id: String) -> Option<AgainAt> {
        self.lock().again.get(&id).copied()
    }

    /// These were to be given another key ([`LookStep::again`]), sent or not, and
    /// the server took none: someone else's change, say. They are no work, so
    /// nothing would come back to them: each is looked at once more, and given
    /// one again only if it changed since that look, which the row it was sent
    /// from may be newer than.
    pub fn not_given(&self, ids: Vec<String>) {
        let mut guard = self.lock();
        let state = &mut *guard;
        for id in ids {
            state.again.remove(&id);
            if let Some(decided) = state.decided.remove(&id) {
                state.not_given.insert(id.clone(), decided.change_seq);
            }
            state.looked_at.remove(&id);
            if !state.refused && !state.asking.contains(&id) && !state.in_flight.contains(&id) {
                state.asking.push(id);
            }
        }
    }

    /// The server took these.
    pub fn landed(&self, ids: Vec<String>) {
        let mut state = self.lock();
        for id in ids {
            state.again.remove(&id);
        }
    }

    /// At the end of a walk that leaves something: whether a folder above the
    /// change's own item is why, one that opens for nobody or that only new keys
    /// of its own put right, which wait for this change to end. That item is then
    /// set aside as it is, unless it has its new key already. Said once.
    pub fn take_shut_above(&self) -> bool {
        std::mem::take(&mut self.lock().shut_above)
    }
}
