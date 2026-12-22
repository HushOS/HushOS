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

/// What is asked with nothing else left to do in a change that still owes
/// folders a key ([`WalkLooks::last_try`]).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LastTry {
    /// Look at them once more, as any look: they are asked for already.
    pub look: bool,
    /// Else set these aside, and say what the server did
    /// ([`WalkLooks::set_aside_last`]). None: the walk can only stop.
    pub freeze: Vec<ItemAt>,
}

struct Decided {
    change_seq: u64,
    looked: LookedParts,
}

/* A folder owed a key, as the last look had it. */
struct Owed {
    change_seq: u64,
    /* The folders it is in. */
    within: Vec<String>,
    /* The look couldn't say, none was had, or it isn't this app's to read: never set aside. */
    waits: bool,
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
    /*
     * Folders in a family's change, at its epoch already, whose key opens for nobody and that have no other
     * yet. No work names them, so they are seen to before the change ends.
     */
    owed: HashMap<String, Owed>,
    /* How often each was looked at once more, with nothing else left to do. */
    last_tries: HashMap<String, u8>,
}

/*
 * All of a change's work, as the first page is, asked for as a page after one: with none left the server
 * says so and leaves the change open.
 */
const FROM_THE_TOP: &str = "0:00000000-0000-0000-0000-000000000000";

impl State {
    /* Set aside, or in something that was: its keys stay as they are, with those before. */
    fn is_aside(&mut self, id: &str) {
        self.owed.retain(|each, owed| each != id && !owed.within.iter().any(|above| above == id));
    }

    fn look_again(&mut self, ids: Vec<String>, tries: u8) {
        for id in ids {
            self.last_tries.insert(id.clone(), tries);
            self.not_given.remove(&id);
            self.looked_at.remove(&id);
            if !self.asking.contains(&id) && !self.in_flight.contains(&id) {
                self.asking.push(id);
            }
        }
    }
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
    /* The folders an item is in. */
    fn folders_above(&self, id: &str) -> Vec<String> {
        let nodes: HashMap<&str, &Row> =
            self.above.iter().chain(&self.items).map(|each| (each.node.id.as_str(), &each.node)).collect();
        let parent = |id: &str| nodes.get(id).and_then(|node| node.parent_id.clone());
        let mut above: Vec<String> = Vec::new();
        let mut at = parent(id);
        while let Some(id) = at.filter(|id| !above.contains(id)) {
            at = parent(&id);
            above.push(id);
        }
        above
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
        let gone: Vec<String> = asked.into_iter().filter(|id| !there(id)).collect();
        // Asked for and not there any more: owed nothing.
        for id in &gone {
            state.owed.remove(id);
        }
        state.gone.extend(gone);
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
            let within = page.folders_above(&id);
            state.owed.remove(&id);
            if id != self.root_id && !within.contains(&self.root_id) {
                // Not this change's to give new keys, whatever opens it: the change's own item is set aside
                // where this is why it can't have them ([`WalkLooks::take_shut_above`]).
                state.shut_above |= !matches!(verdict.answer, LookAnswer::Wait { .. }) && shut.contains(&id);
                continue;
            }
            let at_target = family && item.node.key_epoch >= self.target_epoch;
            let owed = Owed {
                change_seq: verdict.change_seq,
                within,
                waits: matches!(verdict.answer, LookAnswer::Wait { .. }),
            };
            // At the target already, and moved with noise since it was made: a family's change carries no key
            // but one its folder's present key leads to (NOT_CARRIED), so it gets another from the kept one.
            let kept = at_target && item.keys.iter().any(|key| key.key_epoch == item.node.key_epoch);
            let given = matches!(verdict.answer, LookAnswer::Rekey { again, .. } if again || kept);
            if at_target && (given || shut.contains(&id)) {
                state.owed.insert(id.clone(), owed);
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

    /// A folder in a family's change that opens for nobody here, of which the
    /// walk has no row: [`WalkLooks::failed`], and owed a key.
    pub fn shut(&self, id: String) -> bool {
        let mut state = self.lock();
        state.owed.entry(id.clone()).or_insert(Owed { change_seq: 0, within: Vec::new(), waits: true });
        drop(state);
        self.failed(id, None)
    }

    /// Where the work is asked for from where a walk would ask from its top:
    /// none, or, while folders are owed a key, all of it in a way that leaves
    /// the change open.
    pub fn from_the_top(&self) -> Option<String> {
        (!self.lock().owed.is_empty()).then(|| FROM_THE_TOP.to_owned())
    }

    /// Nothing else is left to do, and folders are still owed a key. Each is
    /// looked at once more, and given another if that can be done now. Else it
    /// is set aside as that look had it, which puts the key it had before back,
    /// and it is given new ones at a later look, as anything set aside.
    pub fn last_try(&self) -> LastTry {
        let mut guard = self.lock();
        let state = &mut *guard;
        if state.refused {
            return LastTry::default();
        }
        let untried: Vec<String> =
            state.owed.keys().filter(|id| !state.last_tries.contains_key(*id)).cloned().collect();
        if !untried.is_empty() {
            state.look_again(untried, 1);
            return LastTry { look: true, freeze: Vec::new() };
        }
        // One in another of them goes with it.
        let tops = || {
            state.owed.iter().filter(|(_, owed)| !owed.within.iter().any(|id| state.owed.contains_key(id)))
        };
        if tops().any(|(_, owed)| owed.waits) {
            return LastTry::default();
        }
        let freeze =
            tops().map(|(id, owed)| ItemAt { id: id.clone(), change_seq: owed.change_seq }).collect();
        LastTry { look: false, freeze }
    }

    /// What the server did with [`LastTry::freeze`]: those it set aside, and
    /// those that changed since the look (`stale`), looked at once more.
    /// Whether the walk goes on: not when one is neither, or changed again.
    /// Nothing of this says that an item opens for nobody.
    pub fn set_aside_last(&self, asked: Vec<ItemAt>, done: Vec<String>, stale: Vec<String>) -> bool {
        let mut guard = self.lock();
        let state = &mut *guard;
        for id in &done {
            state.is_aside(id);
        }
        let left: Vec<String> =
            asked.into_iter().map(|item| item.id).filter(|id| !done.contains(id)).collect();
        if left.iter().any(|id| !stale.contains(id) || state.last_tries.get(id) != Some(&1)) {
            return false;
        }
        state.look_again(left, 2);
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
        for result in results.iter().filter(|result| result.done) {
            state.is_aside(&result.id);
        }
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
            state.owed.remove(&id);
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
