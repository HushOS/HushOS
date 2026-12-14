//! The shape of a workspace: what is inside what, what is live, and what has
//! still to be opened. No names and no keys.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use crate::feed::OpenRow;
use crate::mirror::{RowKind, RowShape};

/// Where an item stands, by its own row and every folder above it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum Standing {
    /// Listed, found and recent.
    Live,
    /// In the trash itself.
    Trashed,
    /// Inside a folder that is in the trash.
    InTrash,
    /// Inside a folder deleted for good. Never shown, and never dropped until
    /// the server names it: it may have been moved out first.
    Gone,
    /// Under a folder this device hasn't been told of. Never shown.
    Waiting,
}

impl Standing {
    /// Whether the app may have it at all: in a folder, or in the trash.
    pub fn held(self) -> bool {
        !matches!(self, Standing::Gone | Standing::Waiting)
    }
}

/// An item as the app last heard of it, or hears of it now.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct Place {
    pub parent: Option<String>,
    pub change_seq: u64,
    pub standing: Standing,
    /// The app may have it and opened it. False for one that would not open.
    pub opened: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Opened {
    No,
    Yes,
    /// It would not open. Not tried again until it, or a key above it, changes.
    Failed,
}

#[derive(Clone, Debug)]
struct Node {
    shape: RowShape,
    opened: Opened,
}

/// What climbing from an item finds.
#[derive(Clone, Copy)]
struct Verdict {
    ground: Ground,
    trashed: bool,
    trashed_above: bool,
    depth: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Ground {
    Top,
    Gone,
    Missing,
}

impl Verdict {
    fn standing(self) -> Standing {
        match self.ground {
            Ground::Gone => Standing::Gone,
            Ground::Missing => Standing::Waiting,
            Ground::Top if self.trashed => Standing::Trashed,
            Ground::Top if self.trashed_above => Standing::InTrash,
            Ground::Top => Standing::Live,
        }
    }
}

/// A change to the tree: the row as it is now, or None where a file was
/// deleted for good.
pub(crate) type Edit = Option<RowShape>;

/// What the app wants opened before the rest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Want {
    /// A folder on screen: the folders above it, it, and what is inside it.
    Folder(String),
    /// Rows on screen that aren't one folder's (Recent): the folders above each, and each.
    Rows(Vec<String>),
}

#[derive(Debug, Default)]
pub(crate) struct Tree {
    nodes: HashMap<String, Node>,
    /// Kept for a parent that isn't here too, so its children are found when it comes.
    children: HashMap<String, BTreeSet<String>>,
    unopened: BTreeSet<String>,
    gone: BTreeSet<String>,
    /// Rows a write of this device's put here before the feed brought them. The feed's older rows of
    /// them don't replace them: a page read before the write can land after it.
    noted: HashMap<String, RowShape>,
    /// Rows a write of this device's took out of view, with the change each stood at then, until the
    /// feed brings a later change of them or their deletion. Trashed here: in the trash, with what is
    /// below. Deleted for good or moved to another workspace: gone, with what is below.
    hidden: HashMap<String, Hidden>,
    /// What is left to open, in `ordered`'s order as it was last worked out, so a batch doesn't sort the
    /// whole tree again. What opened since is passed over. Dropped by every change to what stands where.
    queue: Option<VecDeque<String>>,
}

#[derive(Clone, Copy, Debug)]
struct Hidden {
    at: u64,
    trashed: bool,
}

impl Tree {
    pub(crate) fn from_rows(rows: Vec<RowShape>) -> Tree {
        let mut tree = Tree::default();
        for shape in rows {
            tree.put(shape, Opened::No);
        }
        tree
    }

    fn put(&mut self, shape: RowShape, opened: Opened) {
        self.queue = None;
        let id = shape.id.clone();
        self.remove(&id);
        if let Some(parent) = &shape.parent {
            self.children.entry(parent.clone()).or_default().insert(id.clone());
        }
        if shape.kind == RowKind::Gone {
            self.gone.insert(id.clone());
        } else if opened == Opened::No {
            self.unopened.insert(id.clone());
        }
        self.nodes.insert(id, Node { shape, opened });
    }

    fn remove(&mut self, id: &str) {
        let Some(node) = self.nodes.remove(id) else {
            return;
        };
        self.queue = None;
        self.unopened.remove(id);
        self.gone.remove(id);
        if let Some(parent) = &node.shape.parent {
            if let Some(siblings) = self.children.get_mut(parent) {
                siblings.remove(id);
                if siblings.is_empty() {
                    self.children.remove(parent);
                }
            }
        }
    }

    fn close(&mut self, id: &str) {
        if let Some(node) = self.nodes.get_mut(id) {
            if node.shape.kind != RowKind::Gone {
                self.queue = None;
                node.opened = Opened::No;
                self.unopened.insert(id.to_owned());
            }
        }
    }

    pub(crate) fn kind(&self, id: &str) -> Option<RowKind> {
        self.nodes.get(id).map(|node| node.shape.kind)
    }

    /// Climbs to the top, to something gone, or to a parent that isn't here.
    /// Each folder is climbed past once per `seen`. Never a loop: rows from two
    /// pages can name each other as parents until the next page comes.
    fn verdict<'a>(&'a self, id: &'a str, seen: &mut HashMap<&'a str, Verdict>) -> Verdict {
        let top = |ground| Verdict { ground, trashed: false, trashed_above: false, depth: 0 };
        let mut path: Vec<(&str, &Node)> = Vec::new();
        let mut on_path: HashSet<&str> = HashSet::new();
        let mut at = id;
        let mut above = loop {
            let Some(node) = self.nodes.get(at) else {
                break top(Ground::Missing);
            };
            if self.hidden.get(at).is_some_and(|hidden| !hidden.trashed) {
                break top(Ground::Gone);
            }
            // A file holds nothing: what names one as its folder is missing its own.
            if node.shape.kind == RowKind::File && !path.is_empty() {
                break top(Ground::Missing);
            }
            if let Some(found) = seen.get(at) {
                break *found;
            }
            if node.shape.kind == RowKind::Gone {
                break top(Ground::Gone);
            }
            if !on_path.insert(at) {
                break top(Ground::Missing);
            }
            path.push((at, node));
            match &node.shape.parent {
                Some(parent) => at = parent,
                None => break top(Ground::Top),
            }
        };
        for (id, node) in path.into_iter().rev() {
            above = Verdict {
                ground: above.ground,
                trashed: node.shape.trashed || self.hidden.get(id).is_some_and(|hidden| hidden.trashed),
                trashed_above: above.trashed || above.trashed_above,
                depth: above.depth + 1,
            };
            seen.insert(id, above);
        }
        above
    }

    /// None for what isn't here, and for what stands where something was.
    fn place<'a>(&'a self, id: &'a str, seen: &mut HashMap<&'a str, Verdict>) -> Option<Place> {
        let (id, node) = self.nodes.get_key_value(id)?;
        if node.shape.kind == RowKind::Gone {
            return None;
        }
        let standing = self.verdict(id, seen).standing();
        Some(Place {
            parent: node.shape.parent.clone(),
            change_seq: node.shape.change_seq,
            standing,
            opened: standing.held() && node.opened == Opened::Yes,
        })
    }

    pub(crate) fn places<'a>(
        &'a self,
        ids: impl IntoIterator<Item = &'a String>,
    ) -> BTreeMap<String, Option<Place>> {
        let mut seen = HashMap::new();
        ids.into_iter().map(|id| (id.clone(), self.place(id, &mut seen))).collect()
    }

    /// These and everything below them, at any depth.
    fn with_below(&self, ids: impl IntoIterator<Item = String>) -> BTreeSet<String> {
        let mut found = BTreeSet::new();
        let mut queue: Vec<String> = ids.into_iter().collect();
        while let Some(id) = queue.pop() {
            if let Some(children) = self.children.get(&id) {
                queue.extend(children.iter().filter(|child| !found.contains(*child)).cloned());
            }
            found.insert(id);
        }
        found
    }

    /// Files these changes; returns what they can have moved, as it was.
    pub(crate) fn apply(&mut self, edits: BTreeMap<String, Edit>) -> BTreeMap<String, Option<Place>> {
        // What a change reaches now and couldn't before was below something else that changed.
        let reach = self.with_below(edits.keys().cloned());
        let was = self.places(&reach);
        let mut rekeyed = Vec::new();
        for (id, edit) in edits {
            // An older row of what a write here put in: the write's stays until the feed catches up with it.
            if let Some(noted) = self.noted.get(&id) {
                if edit.as_ref().is_some_and(|shape| shape.change_seq < noted.change_seq) {
                    continue;
                }
                self.noted.remove(&id);
            }
            if let Some(&Hidden { at, .. }) = self.hidden.get(&id) {
                if edit.as_ref().is_none_or(|shape| shape.change_seq > at) {
                    self.hidden.remove(&id);
                }
            }
            let Some(shape) = edit else {
                self.remove(&id);
                continue;
            };
            // Its children's keys are sealed under this one's: a new key, or the first that opens.
            let same_key = self
                .nodes
                .get(&id)
                .is_some_and(|held| held.shape.key_epoch == shape.key_epoch && held.opened == Opened::Yes);
            if shape.kind == RowKind::Folder && !same_key {
                rekeyed.push(id);
            }
            self.put(shape, Opened::No);
        }
        for id in self.with_below(rekeyed) {
            self.close(&id);
        }
        was
    }

    /// Takes this tree's place with one read whole from the mirror; returns
    /// everything either holds, as it was. What didn't change stays open.
    /// `cursor`: where the mirror read stands. A write noted here that it lacks stays only while the
    /// write is past it; one it has passed was deleted since.
    pub(crate) fn replace(&mut self, rows: Vec<RowShape>, cursor: u64) -> BTreeMap<String, Option<Place>> {
        let old = std::mem::replace(self, Tree::from_rows(rows));
        let all: BTreeSet<String> = old.nodes.keys().chain(self.nodes.keys()).cloned().collect();
        let was = old.places(&all);
        // What writes here put in or took out stands until the mirror has caught up with it.
        for (id, shape) in &old.noted {
            let ahead = match self.nodes.get(id) {
                Some(node) => node.shape.change_seq < shape.change_seq,
                None => shape.change_seq > cursor,
            };
            if ahead {
                self.noted.insert(id.clone(), shape.clone());
                self.put(shape.clone(), Opened::Yes);
            }
        }
        for (id, hidden) in &old.hidden {
            if self.nodes.get(id).is_some_and(|node| node.shape.change_seq <= hidden.at) {
                self.hidden.insert(id.clone(), *hidden);
            }
        }
        // Parents come first in this order, so each one's answer is here for its children.
        let mut keys_kept: HashSet<String> = HashSet::new();
        for id in self.ordered() {
            let Some(held) = old.nodes.get(&id) else {
                continue;
            };
            let shape = &self.nodes[&id].shape;
            let above_kept = shape.parent.as_ref().is_none_or(|parent| keys_kept.contains(parent));
            if held.opened != Opened::Yes || held.shape.key_epoch != shape.key_epoch || !above_kept {
                continue;
            }
            // A row noted from a write's answer is opened again from the feed's body once the mirror has it:
            // the answer may lack what the feed's row carries (a restore's has no current version).
            if held.shape == *shape && !old.noted.contains_key(&id) {
                self.settle(&id, Opened::Yes);
            }
            keys_kept.insert(id);
        }
        was
    }

    fn settle(&mut self, id: &str, opened: Opened) {
        if let Some(node) = self.nodes.get_mut(id) {
            node.opened = opened;
            self.unopened.remove(id);
        }
    }

    /// Every unopened row the app may have, each after the folder it is in.
    fn ordered(&self) -> Vec<String> {
        let mut seen = HashMap::new();
        let mut found: Vec<(usize, &String)> = self
            .unopened
            .iter()
            .filter_map(|id| {
                let verdict = self.verdict(id, &mut seen);
                verdict.standing().held().then_some((verdict.depth, id))
            })
            .collect();
        found.sort();
        found.into_iter().map(|(_, id)| id.clone()).collect()
    }

    /// The folders above an item, from the top down, and the item: as far up as this tree holds them.
    fn chain<'a>(&'a self, id: &'a str) -> Vec<&'a str> {
        let mut chain = Vec::new();
        let mut on_path = HashSet::new();
        let mut at = Some(id);
        while let Some(here) = at {
            let Some(node) = self.nodes.get(here) else {
                break;
            };
            if !on_path.insert(here) {
                break;
            }
            chain.push(here);
            at = node.shape.parent.as_deref();
        }
        chain.reverse();
        chain
    }

    /// The next rows to open, each after the folder it is in. What `wanted` names comes first and alone, newest want
    /// first, so the app can draw it before anything else opens. Then the rest, a level at a time, at most `most`.
    pub(crate) fn next_to_open(&mut self, wanted: &[Want], most: usize) -> Vec<OpenRow> {
        let first = self.wanted_first(wanted);
        let ids = if first.is_empty() { self.rest(most.max(1)) } else { first };
        ids.into_iter().map(|id| OpenRow { change_seq: self.nodes[&id].shape.change_seq, id }).collect()
    }

    /// What `wanted` names that is still to open, each after its folder. Only the chains and folders named
    /// are climbed: the first rows go out before the rest of the tree is put in order.
    fn wanted_first(&self, wanted: &[Want]) -> Vec<String> {
        let mut seen = HashMap::new();
        let mut first: Vec<&str> = Vec::new();
        let mut picked: HashSet<&str> = HashSet::new();
        for want in wanted {
            let (tops, inside): (Vec<&str>, bool) = match want {
                Want::Folder(id) => (vec![id.as_str()], true),
                Want::Rows(ids) => (ids.iter().map(String::as_str).collect(), false),
            };
            for top in tops {
                let children = self.children.get(top).filter(|_| inside).into_iter().flatten();
                for id in self.chain(top).into_iter().chain(children.map(String::as_str)) {
                    let Some((id, _)) = self.nodes.get_key_value(id) else {
                        continue;
                    };
                    if self.unopened.contains(id)
                        && !picked.contains(id.as_str())
                        && self.verdict(id, &mut seen).standing().held()
                    {
                        picked.insert(id);
                        first.push(id);
                    }
                }
            }
        }
        first.into_iter().map(str::to_owned).collect()
    }

    /// The next `most` of what is left, a level at a time. Rows handed and not answered yet stay at the front, so a
    /// session given up between two steps leaves nothing out of the next.
    fn rest(&mut self, most: usize) -> Vec<String> {
        if self.queue.is_none() {
            self.queue = Some(self.ordered().into());
        }
        let unopened = &self.unopened;
        let queue = self.queue.as_mut().expect("just made");
        while queue.front().is_some_and(|id| !unopened.contains(id)) {
            queue.pop_front();
        }
        queue.iter().filter(|id| unopened.contains(*id)).take(most).cloned().collect()
    }

    pub(crate) fn opened(&mut self, ids: &[String], failed: &[String]) {
        let failed: HashSet<&String> = failed.iter().collect();
        for id in ids {
            let opened = if failed.contains(id) { Opened::Failed } else { Opened::Yes };
            self.settle(id, opened);
        }
    }

    /// Rows whose folder never came. `among` narrows it to what may have changed.
    pub(crate) fn waiting<'a>(&'a self, among: Option<&'a BTreeSet<String>>) -> BTreeSet<String> {
        let mut seen = HashMap::new();
        let mut check = |id: &'a String| {
            self.place(id, &mut seen).is_some_and(|place| place.standing == Standing::Waiting)
        };
        match among {
            Some(ids) => ids.iter().filter(|id| check(id)).cloned().collect(),
            None => self.nodes.keys().filter(|id| check(id)).cloned().collect(),
        }
    }

    /// What stands where a folder was, with nothing under it any more.
    pub(crate) fn empty_markers(&self) -> Vec<String> {
        self.gone.iter().filter(|id| !self.children.contains_key(*id)).cloned().collect()
    }

    pub(crate) fn drop_markers(&mut self, ids: &[String]) {
        self.queue = None;
        for id in ids {
            self.remove(id);
        }
    }

    pub(crate) fn place_of(&self, id: &str) -> Option<Place> {
        let (id, _) = self.nodes.get_key_value(id)?;
        self.place(id, &mut HashMap::new())
    }

    pub(crate) fn children(&self, folder: &str) -> Option<Vec<String>> {
        if !self.place_of(folder)?.standing.held() || self.kind(folder) != Some(RowKind::Folder) {
            return None;
        }
        let inside = self.children.get(folder).into_iter().flatten();
        Some(
            inside
                .filter(|id| !self.nodes[*id].shape.trashed && !self.hidden.contains_key(*id))
                .cloned()
                .collect(),
        )
    }

    /// A row a write of this device's got back, opened by the app: in the tree at once, over any older
    /// one. Refused (false) when the tree holds it at that change or a later one, or doesn't hold it
    /// though the feed is past that change (`cursor`): it was deleted since, and a late answer must not
    /// bring it back.
    pub(crate) fn note(&mut self, shape: RowShape, cursor: u64) -> bool {
        match self.nodes.get(&shape.id) {
            Some(held) if held.shape.change_seq >= shape.change_seq => return false,
            None if shape.change_seq <= cursor => return false,
            _ => {}
        }
        self.hidden.remove(&shape.id);
        self.noted.insert(shape.id.clone(), shape.clone());
        self.put(shape, Opened::Yes);
        true
    }

    /// Out of view, until the feed brings a later change of it or its deletion. `trashed`: in the trash,
    /// with what is below it. Otherwise gone, with what is below it.
    pub(crate) fn hide(&mut self, id: &str, trashed: bool) {
        self.queue = None;
        let at = self.nodes.get(id).map_or(0, |node| node.shape.change_seq);
        self.noted.remove(id);
        self.hidden.insert(id.to_owned(), Hidden { at, trashed });
    }

    /// The app no longer holds these opened (a key change dropped them): opened again in the next session.
    pub(crate) fn reopen(&mut self, ids: &[String]) {
        for id in ids {
            self.close(id);
        }
    }

    /// A write that took it out of view was undone here (a restore) before the feed said anything.
    pub(crate) fn unhide(&mut self, id: &str) {
        self.queue = None;
        self.hidden.remove(id);
    }

    pub(crate) fn all(&self, standing: Standing) -> Vec<String> {
        let mut seen = HashMap::new();
        let mut found: Vec<String> = self
            .nodes
            .keys()
            .filter(|id| self.place(id, &mut seen).is_some_and(|place| place.standing == standing))
            .cloned()
            .collect();
        found.sort();
        found
    }
}

#[cfg(test)]
mod tests {
    //! What a write of this device's tells the tree before the feed does. Each test fails on what a
    //! person would see go wrong: a moved file back where it was, a trashed folder still listed.

    use std::collections::BTreeMap;

    use super::{Standing, Tree};
    use crate::mirror::{RowKind, RowShape};

    fn row(id: &str, parent: Option<&str>, folder: bool, change_seq: u64) -> RowShape {
        RowShape {
            id: id.to_owned(),
            parent: parent.map(str::to_owned),
            kind: if folder { RowKind::Folder } else { RowKind::File },
            change_seq,
            trashed: false,
            key_epoch: 1,
        }
    }

    fn drive() -> Tree {
        let mut tree = Tree::from_rows(vec![
            row("root", None, true, 1),
            row("docs", Some("root"), true, 2),
            row("photos", Some("root"), true, 3),
            row("letter", Some("docs"), false, 4),
        ]);
        let ids: Vec<String> = tree.next_to_open(&[], usize::MAX).into_iter().map(|row| row.id).collect();
        tree.opened(&ids, &[]);
        tree
    }

    fn edit(shape: RowShape) -> BTreeMap<String, Option<RowShape>> {
        BTreeMap::from([(shape.id.clone(), Some(shape))])
    }

    #[test]
    fn a_move_made_here_shows_at_once_and_an_older_page_never_takes_it_back() {
        let mut tree = drive();
        tree.note(row("letter", Some("photos"), false, 6), 0);
        assert_eq!(tree.children("photos"), Some(vec!["letter".to_owned()]));
        assert_eq!(tree.children("docs"), Some(vec![]));
        // A page read before the move lands after it.
        tree.apply(edit(row("letter", Some("docs"), false, 5)));
        assert_eq!(tree.children("photos"), Some(vec!["letter".to_owned()]));
        assert!(tree.place_of("letter").unwrap().opened, "the write's row was taken for unopened");
        // The feed's own later change wins, and the note is done with.
        tree.apply(edit(row("letter", Some("docs"), false, 7)));
        assert_eq!(tree.children("docs"), Some(vec!["letter".to_owned()]));
        assert!(tree.noted.is_empty());
    }

    #[test]
    fn a_row_the_tree_holds_newer_is_never_noted_over() {
        let mut tree = drive();
        tree.note(row("letter", Some("photos"), false, 3), 0);
        assert_eq!(tree.children("docs"), Some(vec!["letter".to_owned()]));
        assert!(tree.noted.is_empty());
    }

    #[test]
    fn a_new_file_made_here_is_listed_before_the_feed_brings_it() {
        let mut tree = drive();
        tree.note(row("scan", Some("photos"), false, 6), 0);
        assert_eq!(tree.children("photos"), Some(vec!["scan".to_owned()]));
        assert_eq!(tree.place_of("scan").map(|place| place.standing), Some(Standing::Live));
        assert!(
            tree.next_to_open(&[], usize::MAX).iter().all(|row| row.id != "scan"),
            "asked to open what the app opened"
        );
    }

    #[test]
    fn a_folder_deleted_here_takes_what_is_inside_out_of_view_until_the_feed_says_more() {
        let mut tree = drive();
        tree.hide("docs", false);
        assert_eq!(tree.children("root"), Some(vec!["photos".to_owned()]));
        assert_eq!(tree.children("docs"), None);
        assert!(!tree.all(Standing::Live).contains(&"letter".to_owned()));
        // The same change again (a page from before the trash) keeps it hidden.
        tree.apply(edit(row("docs", Some("root"), true, 2)));
        assert_eq!(tree.place_of("docs").map(|place| place.standing), Some(Standing::Gone));
        // The trash itself arrives: in the Trash, and what is inside with it.
        let mut trashed = row("docs", Some("root"), true, 5);
        trashed.trashed = true;
        tree.apply(edit(trashed));
        assert_eq!(tree.place_of("docs").map(|place| place.standing), Some(Standing::Trashed));
        assert_eq!(tree.place_of("letter").map(|place| place.standing), Some(Standing::InTrash));
    }

    #[test]
    fn a_folder_trashed_here_is_in_the_trash_and_a_file_trashed_by_itself_in_it_stays_there() {
        let mut tree = drive();
        let mut alone = row("scan", Some("docs"), false, 5);
        alone.trashed = true;
        tree.apply(edit(alone));
        tree.opened(&["scan".to_owned()], &[]);
        tree.hide("docs", true);
        assert_eq!(tree.children("root"), Some(vec!["photos".to_owned()]));
        assert_eq!(tree.all(Standing::Trashed), ["docs", "scan"]);
        assert_eq!(tree.place_of("letter").map(|place| place.standing), Some(Standing::InTrash));
    }

    #[test]
    fn a_deletion_ends_what_was_hidden_and_a_restore_here_brings_it_back() {
        let mut tree = drive();
        tree.hide("letter", false);
        tree.apply(BTreeMap::from([("letter".to_owned(), None)]));
        assert!(tree.hidden.is_empty());
        assert_eq!(tree.place_of("letter"), None);

        let mut tree = drive();
        tree.hide("docs", false);
        tree.unhide("docs");
        assert_eq!(tree.children("docs"), Some(vec!["letter".to_owned()]));
    }

    #[test]
    fn a_file_renamed_here_and_deleted_elsewhere_is_not_brought_back_by_a_refill() {
        let mut tree = drive();
        tree.note(row("letter", Some("docs"), false, 6), 0);
        // The mirror filled again past the rename: the file was deleted for good since, and its deletion dropped.
        tree.replace(
            vec![
                row("root", None, true, 1),
                row("docs", Some("root"), true, 2),
                row("photos", Some("root"), true, 3),
            ],
            9,
        );
        assert_eq!(tree.place_of("letter"), None);
        assert_eq!(tree.children("docs"), Some(vec![]));
    }

    #[test]
    fn a_noted_row_is_opened_again_from_the_feeds_body_once_the_mirror_has_it() {
        let mut tree = drive();
        tree.note(row("letter", Some("docs"), false, 6), 0);
        tree.replace(
            vec![
                row("root", None, true, 1),
                row("docs", Some("root"), true, 2),
                row("photos", Some("root"), true, 3),
                row("letter", Some("docs"), false, 6),
            ],
            6,
        );
        assert_eq!(
            tree.next_to_open(&[], usize::MAX).into_iter().map(|row| row.id).collect::<Vec<_>>(),
            ["letter"]
        );
    }

    #[test]
    fn a_late_answer_for_a_file_the_feed_has_since_deleted_never_brings_it_back() {
        let mut tree = drive();
        tree.apply(BTreeMap::from([("letter".to_owned(), None)]));
        assert!(!tree.note(row("letter", Some("docs"), false, 5), 6));
        assert_eq!(tree.children("docs"), Some(vec![]));
        // A new file made here, past where the feed is: listed at once.
        assert!(tree.note(row("scan", Some("docs"), false, 7), 6));
    }

    #[test]
    fn opening_in_small_steps_does_not_put_the_whole_tree_in_order_each_time() {
        // Five thousand files in one folder, a row a step: sorting what is left before each step took minutes.
        let mut rows = vec![row("root", None, true, 1), row("big", Some("root"), true, 2)];
        rows.extend((0..5_000).map(|n| row(&format!("file-{n:04}"), Some("big"), false, 3 + n)));
        let mut tree = Tree::from_rows(rows);
        let started = std::time::Instant::now();
        let mut order = Vec::new();
        loop {
            let next = tree.next_to_open(&[], 1);
            let Some(step) = next.first() else { break };
            order.push(step.id.clone());
            tree.opened(std::slice::from_ref(&step.id), &[]);
        }
        assert_eq!(order.len(), 5_002);
        assert_eq!(order[..3], ["root", "big", "file-0000"]);
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
    }

    #[test]
    fn a_row_handed_and_never_answered_is_handed_again() {
        let mut tree = Tree::from_rows(vec![
            row("root", None, true, 1),
            row("docs", Some("root"), true, 2),
            row("photos", Some("root"), true, 3),
        ]);
        assert_eq!(tree.next_to_open(&[], 1).into_iter().map(|row| row.id).collect::<Vec<_>>(), ["root"]);
        // The session was given up: the same row comes first again.
        assert_eq!(
            tree.next_to_open(&[], 2).into_iter().map(|row| row.id).collect::<Vec<_>>(),
            ["root", "docs"]
        );
        tree.opened(&["root".to_owned()], &[]);
        // A row wanted and opened out of turn is passed over.
        tree.opened(&["photos".to_owned()], &[]);
        assert_eq!(tree.next_to_open(&[], 2).into_iter().map(|row| row.id).collect::<Vec<_>>(), ["docs"]);
    }

    #[test]
    fn a_row_the_app_dropped_is_asked_for_again() {
        let mut tree = drive();
        assert!(tree.next_to_open(&[], usize::MAX).is_empty());
        tree.reopen(&["letter".to_owned()]);
        assert_eq!(
            tree.next_to_open(&[], usize::MAX).into_iter().map(|row| row.id).collect::<Vec<_>>(),
            ["letter"]
        );
        assert!(!tree.place_of("letter").unwrap().opened);
    }

    #[test]
    fn a_rebuild_from_the_mirror_keeps_what_was_written_here_until_the_mirror_has_it() {
        let mut tree = drive();
        tree.note(row("letter", Some("photos"), false, 6), 0);
        tree.hide("photos", false);
        // The mirror read again, from before either write.
        let before = vec![
            row("root", None, true, 1),
            row("docs", Some("root"), true, 2),
            row("photos", Some("root"), true, 3),
            row("letter", Some("docs"), false, 4),
        ];
        tree.replace(before, 4);
        assert_eq!(tree.children("root"), Some(vec!["docs".to_owned()]));
        assert_eq!(tree.place_of("letter").map(|place| place.parent), Some(Some("photos".to_owned())));
        // Read again once it has both: the feed's rows answer, and nothing is held over them.
        let mut gone = row("photos", Some("root"), true, 7);
        gone.trashed = true;
        tree.replace(
            vec![
                row("root", None, true, 1),
                row("docs", Some("root"), true, 2),
                gone,
                row("letter", Some("photos"), false, 6),
            ],
            7,
        );
        assert!(tree.noted.is_empty() && tree.hidden.is_empty());
        assert_eq!(tree.place_of("photos").map(|place| place.standing), Some(Standing::Trashed));
    }
}
