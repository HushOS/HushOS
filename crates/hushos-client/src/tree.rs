//! The shape of a workspace: what is inside what, what is live, and what has
//! still to be opened. No names and no keys.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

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

#[derive(Debug, Default)]
pub(crate) struct Tree {
    nodes: HashMap<String, Node>,
    /// Kept for a parent that isn't here too, so its children are found when it comes.
    children: HashMap<String, BTreeSet<String>>,
    unopened: BTreeSet<String>,
    gone: BTreeSet<String>,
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
                trashed: node.shape.trashed,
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
    pub(crate) fn replace(&mut self, rows: Vec<RowShape>) -> BTreeMap<String, Option<Place>> {
        let old = std::mem::replace(self, Tree::from_rows(rows));
        let all: BTreeSet<String> = old.nodes.keys().chain(self.nodes.keys()).cloned().collect();
        let was = old.places(&all);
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
            if held.shape == *shape {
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

    pub(crate) fn to_open(&self) -> Vec<OpenRow> {
        self.ordered()
            .into_iter()
            .map(|id| OpenRow { change_seq: self.nodes[&id].shape.change_seq, id })
            .collect()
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
        Some(inside.filter(|id| !self.nodes[*id].shape.trashed).cloned().collect())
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
