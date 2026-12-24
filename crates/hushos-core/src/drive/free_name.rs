//! The name an item takes where its own is taken: a number before its ending. The web's twin is
//! `apps/web/src/lib/drive/free-name.ts`; both are held to `fixtures/free-name-cases.json`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use unicode_normalization::UnicodeNormalization as _;

/* The most code points a name may have. */
const NAME_MAX: usize = 255;

/// A name before its ending, and the ending with its dot. One so long that little would be left of the
/// name is none.
pub(crate) fn split_name(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(dot) if dot > 0 && name[dot..].chars().count() * 2 < NAME_MAX => name.split_at(dot),
        _ => (name, ""),
    }
}

/* The number a mark begins with, and the mark. */
struct Mark(usize, fn(usize) -> String);
const COPY: Mark = Mark(1, |n| if n > 1 { format!(" (copy {n})") } else { " (copy)".into() });
const NEXT: Mark = Mark(2, |n| format!(" ({n})"));
const EDITED: Mark = Mark(1, |n| if n > 1 { format!(" (edited {n})") } else { " (edited)".into() });

/// What two names in a folder are compared by, everywhere: no matter their case, nor whether "é" is written
/// as one letter or, as Macs write it, as two. Of the whole name: a letter may be written another way at the
/// end of a word (Σ). Names themselves stay as they were written.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn name_key(name: &str) -> String {
    if name.is_ascii() {
        return name.to_ascii_lowercase();
    }
    name.nfc().collect::<String>().to_lowercase().nfc().collect()
}
fn keys(names: Vec<String>) -> HashSet<String> {
    names.iter().map(|name| name_key(name)).collect()
}

/* How long a name with its mark may be, before the longest of these endings. */
fn room_for<'a>(endings: impl Iterator<Item = &'a str>) -> usize {
    NAME_MAX - endings.map(|ending| ending.chars().count()).max().unwrap_or(0)
}
/* `base` with the mark for `n`, cut to fit. 0 stands for the name as it is. */
fn marked(base: &str, mark: &Mark, n: usize, room: usize) -> String {
    if n == 0 {
        return base.to_owned();
    }
    let end = mark.1(n);
    base.chars().take(room - end.len()).collect::<String>() + &end
}
/*
 * The first number from `from` on whose name is free. `held`: the keys of what is taken. Taken with one of
 * `endings` is taken with all of them.
 */
fn free(base: &str, endings: &[&str], held: &HashSet<String>, mark: &Mark, from: usize) -> usize {
    let room = room_for(endings.iter().copied());
    let mut n = from;
    loop {
        let stem = marked(base, mark, n, room);
        if !endings.iter().any(|ending| held.contains(&name_key(&format!("{stem}{ending}")))) {
            return n;
        }
        n = (n + 1).max(mark.0);
    }
}

/// The names copies of these take in a folder that holds `taken`, in that order: the original, else
/// "name (copy)", "name (copy 2)", and so on. Neighbours that differ in their ending alone (a Live Photo's
/// picture and video) go on doing so: their name is how a folder tells whose video it is.
///
/// ```
/// use hushos_core::copy_names;
/// let given = copy_names(vec!["Lease.pdf".into()], vec!["lease.pdf".into()]);
/// assert_eq!(given, ["Lease (copy).pdf"]);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn copy_names(names: Vec<String>, taken: Vec<String>) -> Vec<String> {
    let mut held = keys(taken);
    // A number that was taken isn't tried again: tens of thousands may be named in one go.
    let mut reached: HashMap<String, usize> = HashMap::new();
    let mut given: Vec<String> = Vec::with_capacity(names.len());
    while let Some(first) = names.get(given.len()) {
        let base = name_key(split_name(first).0);
        let mut seen = HashSet::new();
        let run: Vec<(&str, &str)> = names[given.len()..]
            .iter()
            .map(|name| split_name(name))
            .take_while(|(stem, ending)| name_key(stem) == base && seen.insert(name_key(ending)))
            .collect();
        let endings: Vec<&str> = run.iter().map(|(_, ending)| *ending).collect();
        // One number, and one cut, for all of them.
        let from = reached.entry(name_key(&format!("{base}/{}", endings.join("/")))).or_default();
        *from = free(run[0].0, &endings, &held, &COPY, *from);
        let room = room_for(endings.iter().copied());
        for (stem, ending) in run {
            given.push(marked(stem, &COPY, *from, room) + ending);
        }
        held.extend(given[given.len() - endings.len()..].iter().map(|name| name_key(name)));
    }
    given
}

/// The name a second item takes beside an existing one: its own where that is free, else "name (2).ext",
/// "name (3).ext", and so on. For more than one, [`FreeNames`] goes through what is taken once.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn next_name(name: String, taken: Vec<String>) -> String {
    Names::of(taken).next(&name, None)
}

/// What an edit of a photo goes up as, beside the photo as it was: "IMG_4021 (edited).HEIC", then
/// "(edited 2)". Taken with any ending is taken: what stands before the ending is the name of all files of one
/// edit, a Live Photo's picture and video, and says which belong together.
///
/// ```
/// use hushos_core::edited_name;
/// let taken = vec!["IMG_4021.HEIC".into(), "img_4021 (Edited).mov".into()];
/// assert_eq!(edited_name("IMG_4021.HEIC".into(), taken), "IMG_4021 (edited 2).HEIC");
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn edited_name(name: String, taken: Vec<String>) -> String {
    let (base, ending) = split_name(&name);
    let held: HashSet<String> = taken.iter().map(|name| name_key(split_name(name).0)).collect();
    let room = room_for([ending].into_iter());
    let mut n = EDITED.0;
    loop {
        let stem = marked(base, &EDITED, n, room);
        if !held.contains(&name_key(&stem)) {
            return stem + ending;
        }
        n += 1;
    }
}

struct Names {
    held: HashSet<String>,
    /* The number each name got to: one that was taken isn't tried again. */
    reached: HashMap<String, usize>,
}
impl Names {
    fn of(taken: Vec<String>) -> Self {
        Self { held: keys(taken), reached: HashMap::new() }
    }
    /* `other`: another ending that is to be free with the same number, and is taken with it. */
    fn next(&mut self, name: &str, other: Option<&str>) -> String {
        let (base, ending) = split_name(name);
        let endings: Vec<&str> = std::iter::once(ending).chain(other).collect();
        let from =
            self.reached.entry(format!("{}/{}", name_key(name), other.unwrap_or_default())).or_default();
        *from = free(base, &endings, &self.held, &NEXT, *from);
        let stem = marked(base, &NEXT, *from, room_for(endings.iter().copied()));
        self.held.extend(endings.iter().map(|ending| name_key(&format!("{stem}{ending}"))));
        stem + ending
    }
}

/// The names in a folder that things go into one after another, each beside what is there: an archive's
/// files, a save of many. Thousands are named without what is taken being handed over again for each.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct FreeNames(Mutex<Names>);

impl std::fmt::Debug for FreeNames {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FreeNames").finish_non_exhaustive()
    }
}

impl FreeNames {
    fn names(&self) -> MutexGuard<'_, Names> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl FreeNames {
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(taken: Vec<String>) -> Arc<Self> {
        Arc::new(Self(Mutex::new(Names::of(taken))))
    }
    /// The name this one goes under, as [`next_name`] says it; it is taken from now on.
    pub fn next(&self, name: String) -> String {
        self.names().next(&name, None)
    }
    /// The same, free with this ending in its own's place as well: a Live Photo's picture and its video.
    pub fn next_with(&self, name: String, ending: &str) -> String {
        self.names().next(&name, Some(ending))
    }
    /// These are taken too.
    pub fn hold(&self, names: Vec<String>) {
        self.names().held.extend(keys(names));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn texts(value: &Value) -> Vec<String> {
        serde_json::from_value(value.clone()).unwrap()
    }

    /* A name too long for "(edited 2)" is cut, and still each edit has a name no other file has, ending included. */
    #[test]
    fn every_edit_has_a_name_of_its_own() {
        for base in ["IMG_4021", &"a long name ".repeat(40), "Ünï (edited)", &"é".repeat(200)] {
            let name = format!("{base}.HEIC");
            let mut taken = vec![next_name(name.clone(), Vec::new())];
            for _ in 0..12 {
                let edit = edited_name(name.clone(), taken.clone());
                let stem = name_key(edit.strip_suffix(".HEIC").expect("its ending"));
                assert!(taken.iter().all(|one| name_key(split_name(one).0) != stem), "{edit}");
                assert!(edit.chars().count() <= NAME_MAX, "{edit}");
                // The next one finds it with another ending and in other letters.
                taken.push(format!("{}.MOV", stem.to_uppercase()));
            }
        }
        assert_eq!(edited_name("a.HEIC".into(), vec!["b (edited).HEIC".into()]), "a (edited).HEIC");
    }

    #[test]
    fn names_are_the_cases() {
        let cases: Value = serde_json::from_str(include_str!("../../fixtures/free-name-cases.json")).unwrap();
        for case in cases["copies"].as_array().unwrap() {
            let given = copy_names(texts(&case["names"]), texts(&case["taken"]));
            assert_eq!(given, texts(&case["given"]), "{}", case["name"]);
        }
        for case in cases["next"].as_array().unwrap() {
            let one = case["one"].as_str().unwrap();
            assert_eq!(next_name(one.into(), texts(&case["taken"])), case["given"], "{}", case["name"]);
        }
        for case in cases["each"].as_array().unwrap() {
            let names = FreeNames::new(texts(&case["taken"]));
            let mut given = Vec::new();
            for (at, name) in texts(&case["names"]).into_iter().enumerate() {
                if at == 1 {
                    names.hold(texts(&case["later"]));
                }
                given.push(names.next(name));
            }
            assert_eq!(given, texts(&case["given"]), "{}", case["name"]);
        }
    }

    // All of a large folder selected and copied beside itself: gone through once.
    #[test]
    fn thousands_are_named_without_a_wait() {
        let same = vec!["Scan.pdf".to_owned(); 20_000];
        let given = copy_names(same.clone(), vec!["Scan.pdf".into()]);
        assert_eq!(given.last().unwrap(), "Scan (copy 20000).pdf");
        assert_eq!(copy_names(same.clone(), given).len(), 20_000);
        let parts: Vec<String> = (0..20_000).map(|n| format!("Film.{n:05}")).collect();
        assert_eq!(copy_names(parts.clone(), parts).last().unwrap(), "Film (copy).19999");
        let names = FreeNames::new(vec!["Scan.pdf".into()]);
        let given: Vec<String> = same.into_iter().map(|name| names.next(name)).collect();
        assert_eq!(given.last().unwrap(), "Scan (20001).pdf");
    }
}
