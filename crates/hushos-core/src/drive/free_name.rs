//! The name an item takes where its own is taken: a number before its ending. The web's twin is
//! `apps/web/src/lib/drive/free-name.ts`; both are held to `fixtures/free-name-cases.json`.

use std::collections::{HashMap, HashSet};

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

fn lowered(names: Vec<String>) -> HashSet<String> {
    names.iter().map(|name| name.to_lowercase()).collect()
}

/*
 * `name` with a mark before its ending, for the first number from `from` on that is free, and that number:
 * the name itself is cut where the two would be longer than a name may be. `held`: what is taken, in lower
 * case. Taken with one of `endings` is taken with all of them. 0 stands for the name as it is.
 */
fn free(name: &str, held: &HashSet<String>, endings: &[String], mark: &Mark, from: usize) -> (String, usize) {
    let (base, ending) = split_name(name);
    let room = NAME_MAX - ending.chars().count();
    let mut n = from;
    loop {
        let stem = match n {
            0 => base.to_owned(),
            _ => {
                let end = mark.1(n);
                base.chars().take(room - end.len()).collect::<String>() + &end
            }
        };
        let lower = stem.to_lowercase();
        if !endings.iter().any(|other| held.contains(&format!("{lower}{other}"))) {
            return (stem + ending, n);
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
    let mut held = lowered(taken);
    // A number that was taken isn't tried again: tens of thousands may be named in one go.
    let mut reached: HashMap<String, usize> = HashMap::new();
    let mut given = Vec::with_capacity(names.len());
    while let Some(first) = names.get(given.len()) {
        let first = first.to_lowercase();
        let (base, ending) = split_name(&first);
        let mut endings = vec![ending.to_owned()];
        for next in &names[given.len() + 1..] {
            let next = next.to_lowercase();
            let (stem, end) = split_name(&next);
            if stem != base || endings.iter().any(|other| other == end) {
                break;
            }
            endings.push(end.to_owned());
        }
        // Each by what was taken before them all.
        let run: Vec<String> = names[given.len()..given.len() + endings.len()]
            .iter()
            .map(|name| {
                let key = format!("{}/{}", name.to_lowercase(), endings.join("/"));
                let from = reached.get(&key).copied().unwrap_or(0);
                let (name, n) = free(name, &held, &endings, &COPY, from);
                reached.insert(key, n);
                name
            })
            .collect();
        held.extend(run.iter().map(|name| name.to_lowercase()));
        given.extend(run);
    }
    given
}

/// The name a second item takes beside an existing one: its own where that is free, else "name (2).ext",
/// "name (3).ext", and so on.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn next_name(name: String, taken: Vec<String>) -> String {
    let ending = split_name(&name).1.to_lowercase();
    free(&name, &lowered(taken), &[ending], &NEXT, 0).0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn texts(value: &Value) -> Vec<String> {
        serde_json::from_value(value.clone()).unwrap()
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
    }

    // All of a large folder selected and copied beside itself: gone through once.
    #[test]
    fn thousands_are_named_without_a_wait() {
        let same = vec!["Scan.pdf".to_owned(); 20_000];
        let given = copy_names(same.clone(), vec!["Scan.pdf".into()]);
        assert_eq!(given.last().unwrap(), "Scan (copy 20000).pdf");
        assert_eq!(copy_names(same, given).len(), 20_000);
    }
}
