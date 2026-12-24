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
use crate::drive::replaced::{ReplacedAnswer, ReplacedVerdict};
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

/// What a member's batch replaced, compared for the items of a look before it
/// is asked for ([`WalkLooks::settle_compared`]): with it, nothing is given up on.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ComparedStep {
    /// As [`LookStep::again`]: at the change's epoch already, under a key that
    /// opens for nobody.
    pub again: Vec<String>,
    /// Nothing of these is lost: say so to the server.
    pub confirm: Vec<ItemAt>,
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

/* An item that goes back, or a folder on the way to one. */
struct Back {
    change_seq: u64,
    within: Vec<String>,
    /* Those of them that open for nobody. */
    shut: Vec<String>,
    /* At the change's epoch already. */
    again: bool,
}

/* What the items in flight are compared with before their look. */
#[derive(Default)]
struct Comparing {
    asked: HashSet<String>,
    asking: Vec<String>,
    back: HashMap<String, Back>,
    fine: Vec<ItemAt>,
}

#[derive(Default)]
struct State {
    /* What members' batches replaced isn't this account's to see, or the server keeps none. */
    no_compare: bool,
    comparing: Option<Comparing>,
    /* The items in flight were compared. */
    compared: bool,
    /* Items put back, at the change number of each: not tried again as they are. */
    tried_back: HashSet<(String, u64)>,
    /* Those the server didn't take so: they go on as if nothing of them were kept. */
    refused_back: HashSet<(String, u64)>,
    /* Those that go in the batches after these looks: what is in them goes back with them. */
    going_back: HashSet<String>,
    /* Those of them to be given another key, at that number. */
    again_at: HashMap<String, u64>,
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

/* Where a page of what batches replaced stopped. */
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Next {
    next_cursor: Option<String>,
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
        state.compared = false;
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
            state.compared = false;
        }
        let items = state.in_flight.clone();
        (!items.is_empty()).then(|| LookAsk { items, had: self.paths.had() })
    }

    /// In a family folder, the items to ask for what a member's batch replaced
    /// of them, before the look [`WalkLooks::ask`] named is asked for: at most
    /// two hundred, in order. None once there are none, and then
    /// [`WalkLooks::settle_compared`] says what follows.
    pub fn ask_compared(&self) -> Option<Vec<String>> {
        let mut guard = self.lock();
        let state = &mut *guard;
        if state.no_compare || state.refused || state.in_flight.is_empty() || state.compared {
            return None;
        }
        let comparing = state.comparing.get_or_insert_with(|| {
            let mut asking = state.in_flight.clone();
            asking.sort();
            Comparing { asked: asking.iter().cloned().collect(), asking, ..Default::default() }
        });
        let items: Vec<String> = comparing.asking.iter().take(LOOK_MAX).cloned().collect();
        (!items.is_empty()).then_some(items)
    }

    /// The server said, in its own words, that this isn't this account's to see
    /// (403 `forbidden`) or that it has no such thing (404 `not-found`, 501
    /// `unsupported`), or nothing it sent can be compared here. For any other
    /// answer the walk is tried again. Said falsely, it is delay and nothing
    /// more: what was replaced stays until a manager's device has compared it.
    pub fn refuse_compared(&self) {
        let mut state = self.lock();
        (state.no_compare, state.comparing) = (true, None);
    }

    /// The server's answer to [`WalkLooks::ask_compared`], as it came, and what
    /// [`crate::AreaLedger::judge_replaced`] settled of it. One whose stored
    /// file is to be asked first goes on as any other, and a later look puts it
    /// back: a key change waits for no download. `shut`: the folders above that
    /// don't open here.
    pub fn compared(
        &self,
        page: String,
        verdicts: Vec<ReplacedVerdict>,
        shut: Vec<String>,
    ) -> CoreResult<()> {
        let rows: LookPage = serde_json::from_str(&page).map_err(|_| input(UNREADABLE))?;
        let Next { next_cursor } = serde_json::from_str(&page).map_err(|_| input(UNREADABLE))?;
        let mut guard = self.lock();
        let state = &mut *guard;
        let Some(comparing) = state.comparing.as_mut() else { return Ok(()) };
        // Fewer than were asked for, where there was too much around them all.
        let last = next_cursor.or_else(|| comparing.asking.iter().take(LOOK_MAX).next_back().cloned());
        comparing.asking.retain(|id| last.as_ref().is_none_or(|last| id > last));
        if rows.items.is_empty() {
            return Ok(());
        }
        for folder in &shut {
            if comparing.asked.insert(folder.clone()) {
                comparing.asking.push(folder.clone());
            }
        }
        comparing.asking.sort();
        for verdict in verdicts {
            let ReplacedVerdict { id, change_seq, answer, .. } = verdict;
            let key = match answer {
                ReplacedAnswer::Confirm => {
                    comparing.fine.push(ItemAt { id, change_seq });
                    continue;
                }
                ReplacedAnswer::PutBack { key, .. } => key,
                ReplacedAnswer::Wait { .. } => continue,
            };
            let Some(item) = rows.items.iter().find(|item| item.node.id == id) else { continue };
            let within = rows.folders_above(&id);
            // Only what this change is of. One it has re-keyed already, whose key opens for nobody, gets
            // another, as a look's do.
            if id != self.root_id && !within.contains(&self.root_id)
                || state.tried_back.contains(&(id.clone(), change_seq))
            {
                continue;
            }
            let again = item.node.key_epoch >= self.target_epoch;
            if again && (!key || state.not_given.get(&id) == Some(&change_seq)) {
                continue;
            }
            let shut = within.iter().filter(|folder| shut.contains(folder)).cloned().collect();
            comparing.back.insert(id, Back { change_seq, within, shut, again });
        }
        Ok(())
    }

    /// What follows once everything [`WalkLooks::ask_compared`] named is
    /// answered. What goes back is no part of the look any more: it goes in the
    /// batches after it.
    pub fn settle_compared(&self) -> ComparedStep {
        let mut guard = self.lock();
        let state = &mut *guard;
        state.compared = true;
        let Some(Comparing { mut back, fine, .. }) = state.comparing.take() else {
            return ComparedStep::default();
        };
        // One in a folder that stays shut goes on to the look, which finds what else puts that right.
        loop {
            let stays: Vec<String> = back
                .iter()
                .filter(|(_, each)| {
                    each.shut
                        .iter()
                        .any(|folder| !back.contains_key(folder) && !state.going_back.contains(folder))
                })
                .map(|(id, _)| id.clone())
                .collect();
            if stays.is_empty() {
                break;
            }
            for id in stays {
                back.remove(&id);
            }
        }
        let mut again = vec![];
        for (id, each) in back {
            let Back { change_seq, within, again: given, .. } = each;
            state.moved = true;
            state.looked_at.insert(id.clone(), change_seq);
            state.in_flight.retain(|asked| *asked != id);
            state.asking.retain(|asked| *asked != id);
            state.tried_back.insert((id.clone(), change_seq));
            state.going_back.insert(id.clone());
            if given {
                state.giving.insert(id.clone(), false);
                state.again_at.insert(id.clone(), change_seq);
                state.owed.insert(id.clone(), Owed { change_seq, within, waits: false });
                again.push(id);
            }
        }
        again.sort();
        ComparedStep { again, confirm: fine }
    }

    /// Whether what is found to be put back of an item may go in this walk: its
    /// row is sent with its change number then ([`crate::RotatingNode`]).
    pub fn puts_back(&self, id: String, change_seq: u64) -> bool {
        !self.lock().refused_back.contains(&(id, change_seq))
    }

    /// These were sent with something put back, each at this change number, and
    /// the server took none. Sent so again they would be refused again, and the
    /// change would never end: each goes on as if nothing of it were kept, and
    /// is looked at now. What is kept stays, for a later pass. Those of which
    /// this is the first refusal.
    pub fn back_refused(&self, items: Vec<ItemAt>) -> Vec<String> {
        let mut guard = self.lock();
        let state = &mut *guard;
        let mut first = vec![];
        for ItemAt { id, change_seq } in items {
            if !state.refused_back.insert((id.clone(), change_seq)) {
                continue;
            }
            state.tried_back.insert((id.clone(), change_seq));
            // One given another key is looked at again as such ([`WalkLooks::not_given`]).
            if !state.again.contains_key(&id) {
                state.looked_at.remove(&id);
                if !state.refused && !state.asking.contains(&id) && !state.in_flight.contains(&id) {
                    state.asking.push(id.clone());
                }
            }
            first.push(id);
        }
        first
    }

    /// Not this account's to look at (403), a server without looks (404, 501), or
    /// an answer the core refuses: the walk goes past what doesn't open.
    pub fn refuse(&self) {
        let mut state = self.lock();
        state.refused = true;
        (state.asking, state.in_flight, state.comparing) = Default::default();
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
        state.going_back.clear();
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
            let compared = state.again_at.remove(&id);
            if let Some(at) = state.decided.remove(&id).map(|decided| decided.change_seq).or(compared) {
                state.not_given.insert(id.clone(), at);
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

#[cfg(test)]
mod tests {
    use super::*;

    const TARGET: u64 = 10;

    /* A page of these items, each with the folder it is in and the epoch of its key. */
    fn page(items: &[(&str, &str, u64)], above: &[(&str, &str)], next: Option<&str>) -> String {
        let row = |id: &str, parent: &str, epoch: u64| {
            serde_json::json!({
                "node": { "id": id, "parentId": parent, "keyEpoch": epoch }, "keys": [], "names": [],
            })
        };
        serde_json::json!({
            "items": items.iter().map(|(id, parent, epoch)| row(id, parent, *epoch)).collect::<Vec<_>>(),
            "above": above.iter().map(|(id, parent)| row(id, parent, 1)).collect::<Vec<_>>(),
            "nextCursor": next,
        })
        .to_string()
    }
    fn back(id: &str, change_seq: u64, key: bool) -> ReplacedVerdict {
        let answer = ReplacedAnswer::PutBack { key, name: None, versions: vec![], within: None, by: None };
        ReplacedVerdict { id: id.into(), change_seq, answer, past: false }
    }
    fn walk(failed: &[&str]) -> Arc<WalkLooks> {
        let walk = WalkLooks::new("ws".into(), "root".into(), TARGET);
        for id in failed {
            assert!(walk.failed(id.to_string(), Some(5)));
        }
        assert!(walk.ask().is_some());
        walk
    }
    fn asked(walk: &WalkLooks) -> Vec<String> {
        walk.ask().map(|ask| ask.items).unwrap_or_default()
    }

    #[test]
    fn what_goes_back_is_in_no_look_and_takes_what_is_in_it_along() {
        let walk = walk(&["file", "other"]);
        assert_eq!(walk.ask_compared(), Some(vec!["file".into(), "other".into()]));
        let rows = page(&[("file", "folder", 1)], &[("folder", "root"), ("root", "ws")], None);
        walk.compared(rows, vec![back("file", 5, false)], vec!["folder".into()]).unwrap();
        // The folder above it that opens for nobody is asked for next.
        assert_eq!(walk.ask_compared(), Some(vec!["folder".into()]));
        let rows = page(&[("folder", "root", 1)], &[("root", "ws")], None);
        walk.compared(rows, vec![back("folder", 4, true)], vec![]).unwrap();
        assert_eq!(walk.ask_compared(), None);
        assert_eq!(walk.settle_compared(), ComparedStep::default());
        assert_eq!(asked(&walk), ["other"]);
        assert_eq!(walk.ask_compared(), None);
        // As they are, they had their turn: nothing looks at them twice.
        assert!(!walk.failed("file".into(), Some(5)) && !walk.failed("folder".into(), Some(4)));
        assert!(walk.settle());
    }

    #[test]
    fn one_in_a_folder_that_stays_shut_goes_on_to_the_look() {
        let walk = walk(&["file"]);
        walk.ask_compared();
        let rows = page(&[("file", "folder", 1)], &[("folder", "root"), ("root", "ws")], None);
        walk.compared(rows, vec![back("file", 5, false)], vec!["folder".into()]).unwrap();
        walk.ask_compared();
        walk.compared(page(&[], &[], None), vec![], vec![]).unwrap();
        walk.settle_compared();
        assert_eq!(asked(&walk), ["file"]);
        assert!(!walk.settle());
    }

    #[test]
    fn only_what_the_change_is_of_goes_back_in_it() {
        let walk = walk(&["beside"]);
        walk.ask_compared();
        let rows = page(&[("beside", "elsewhere", 1)], &[("elsewhere", "ws")], None);
        walk.compared(rows, vec![back("beside", 5, false)], vec![]).unwrap();
        walk.settle_compared();
        assert_eq!(asked(&walk), ["beside"]);
    }

    #[test]
    fn one_re_keyed_already_gets_another_key_once_and_only_where_its_own_is_kept() {
        let rows = || page(&[("a", "root", TARGET), ("b", "root", TARGET)], &[("root", "ws")], None);
        let walk = walk(&["a", "b"]);
        walk.ask_compared();
        walk.compared(rows(), vec![back("a", 5, true), back("b", 5, false)], vec![]).unwrap();
        assert_eq!(walk.settle_compared().again, ["a"]);
        walk.given_again(vec!["a".into()], 40);
        assert_eq!(walk.again("a".into()), Some(AgainAt { epoch: 40, before: false }));
        assert_eq!(asked(&walk), ["b"]);
        // It holds the change open until the server has it.
        assert!(walk.from_the_top().is_some());
        // The server took none, and it is as it was: it isn't given another in the same way.
        walk.refuse_compared();
        walk.not_given(vec!["a".into()]);
        assert_eq!(walk.again("a".into()), None);
        assert_eq!(walk.lock().not_given.get("a"), Some(&5));
    }

    #[test]
    fn an_item_that_failed_as_it_was_put_back_is_not_put_back_again() {
        let walk = walk(&["file"]);
        let rows = || page(&[("file", "root", 1)], &[("root", "ws")], None);
        walk.ask_compared();
        walk.compared(rows(), vec![back("file", 5, false)], vec![]).unwrap();
        walk.settle_compared();
        walk.settle();
        // It changed, and didn't open: compared again. As it was then, never a second time.
        assert!(walk.failed("file".into(), Some(6)));
        walk.ask();
        walk.ask_compared();
        walk.compared(rows(), vec![back("file", 5, false)], vec![]).unwrap();
        walk.settle_compared();
        assert_eq!(asked(&walk), ["file"]);
    }

    #[test]
    fn one_the_server_did_not_take_back_has_its_look_and_goes_on_without() {
        let walk = walk(&["file"]);
        let rows = || page(&[("file", "root", 1)], &[("root", "ws")], None);
        walk.ask_compared();
        walk.compared(rows(), vec![back("file", 5, false)], vec![]).unwrap();
        walk.settle_compared();
        assert!(asked(&walk).is_empty() && walk.settle());
        assert!(walk.puts_back("file".into(), 5) && !walk.wanted());
        let sent = || vec![ItemAt { id: "file".into(), change_seq: 5 }];
        assert_eq!(walk.back_refused(sent()), ["file"]);
        // Looked at as it is, with nothing found to go back of it, at that number alone.
        assert!(!walk.puts_back("file".into(), 5) && walk.puts_back("file".into(), 6));
        assert_eq!(asked(&walk), ["file"]);
        walk.ask_compared();
        walk.compared(rows(), vec![back("file", 5, false)], vec![]).unwrap();
        walk.settle_compared();
        assert_eq!(asked(&walk), ["file"]);
        // Refused as anything else after that: once, or the walk would never end.
        walk.refuse();
        assert!(walk.back_refused(sent()).is_empty() && !walk.wanted());
    }

    #[test]
    fn one_refused_in_a_change_of_its_own_is_not_compared_into_going_back() {
        // Put back by a pass, which compared it before this walk began.
        let walk = WalkLooks::new("ws".into(), "root".into(), TARGET);
        walk.back_refused(vec![ItemAt { id: "file".into(), change_seq: 5 }]);
        assert_eq!(asked(&walk), ["file"]);
        walk.ask_compared();
        let rows = page(&[("file", "root", 1)], &[("root", "ws")], None);
        walk.compared(rows, vec![back("file", 5, false)], vec![]).unwrap();
        walk.settle_compared();
        assert_eq!(asked(&walk), ["file"]);
    }

    #[test]
    fn a_page_that_stopped_short_is_gone_on_with() {
        let walk = walk(&["a", "b", "c"]);
        walk.ask_compared();
        walk.compared(page(&[("a", "root", 1)], &[("root", "ws")], Some("b")), vec![], vec![]).unwrap();
        assert_eq!(walk.ask_compared(), Some(vec!["c".into()]));
        let fine =
            ReplacedVerdict { id: "c".into(), change_seq: 7, answer: ReplacedAnswer::Confirm, past: false };
        walk.compared(page(&[("c", "root", 1)], &[("root", "ws")], None), vec![fine], vec![]).unwrap();
        assert_eq!(walk.ask_compared(), None);
        assert_eq!(walk.settle_compared().confirm, [ItemAt { id: "c".into(), change_seq: 7 }]);
        assert_eq!(asked(&walk), ["a", "b", "c"]);
    }
}
