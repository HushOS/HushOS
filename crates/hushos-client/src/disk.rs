//! What becomes of a change the person made in their computer's file manager:
//! whether it goes to HushOS at all, whether a save may replace the file that
//! is there, and what a copy is called when both are kept.
//!
//! The app sends the bytes and asks the server. Nothing here is sent.

use unicode_normalization::UnicodeNormalization;

/// The longest name a file system takes, in bytes. HushOS takes 255 characters,
/// which can be more.
const NAME_BYTES: usize = 255;

/// What a save of a file HushOS already has may do.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum SaveOver {
    /// Publish it as the file's next version. The server is told which version
    /// it replaces, and refuses it if another came meanwhile.
    Replace { expected: String },
    /// Someone else saved the file since this copy of it was read. Theirs stays
    /// the file, and this one goes beside it ([`conflict_name`]).
    KeepBoth,
}

/// A version this computer published, kept until the app knows that whoever asked
/// for the save heard it arrived.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct Published {
    /// The version the person had when they saved.
    pub from: String,
    pub version: String,
}

/// Whether a save that started from version `base` may replace `current`.
///
/// `published` is what this computer published for the file. One of those from
/// the same `base` being current is no conflict: it is this very save, whose
/// answer was lost. From another base it may be one somebody went back to, and
/// is theirs. `base` is None when the app can't say what the person had, and
/// then both are kept.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn save_over(base: Option<String>, current: String, published: Vec<Published>) -> SaveOver {
    let Some(base) = base else { return SaveOver::KeepBoth };
    if base == current || published.iter().any(|one| one.from == base && one.version == current) {
        SaveOver::Replace { expected: current }
    } else {
        SaveOver::KeepBoth
    }
}

/// Whether something in the folder is the computer's or an app's own, and stays
/// on this computer: how a folder is shown, a document's lock while it is open,
/// what is half written or half downloaded.
///
/// A name that a person might give their own file is never one of these. A file
/// left out by mistake is one that isn't backed up, and nobody notices.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn stays_on_disk(name: String, folder: bool) -> bool {
    let lower = name.to_lowercase();
    if folder {
        // macOS's own, at the top of a disk or beside a document it is saving.
        return [".temporaryitems", ".trashes", ".fseventsd", ".spotlight-v100", ".documentrevisions-v100"]
            .contains(&lower.as_str())
            || (name.starts_with("(A Document Being Saved By ") && name.ends_with(')'));
    }
    // How a folder is shown, and what a Mac keeps beside a file on a disk that has no place for it.
    [".ds_store", ".localized", "icon\r", "thumbs.db", "desktop.ini"].contains(&lower.as_str())
        || name.starts_with("._")
        // Microsoft Office's and LibreOffice's locks, and Word's own working copies.
        || name.starts_with("~$")
        || (name.starts_with(".~lock.") && name.ends_with('#'))
        || (name.starts_with("~WR") && lower.ends_with(".tmp"))
        || lower.ends_with(".crdownload")
        || is_sandbox_save(&name)
}

/// `Name.txt.sb-1a2b3c4d-AbCdEf`: where a sandboxed Mac app writes before it
/// puts the file in the document's place.
fn is_sandbox_save(name: &str) -> bool {
    let Some((before, after)) = name.rsplit_once(".sb-") else { return false };
    let Some((hex, rest)) = after.split_once('-') else { return false };
    !before.is_empty()
        && hex.len() == 8
        && hex.chars().all(|c| c.is_ascii_hexdigit())
        && rest.len() == 6
        && rest.chars().all(|c| c.is_ascii_alphanumeric())
}

/// The name of the copy kept beside a file someone else saved meanwhile, with
/// the computer it came from and the day (`2026-12-04`):
/// `Budget (conflicted copy, Mac 2026-12-04).xlsx`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn conflict_name(name: String, device: String, day: String, taken: Vec<String>) -> String {
    first_free(&name, &taken, |n| match n {
        1 => format!(" (conflicted copy, {device} {day})"),
        n => format!(" (conflicted copy {n}, {device} {day})"),
    })
}

/// `name`, cut to what a disk takes, or the next one nothing in the folder has:
/// `Budget (2).xlsx`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn free_name(name: String, taken: Vec<String>) -> String {
    first_free(&name, &taken, |n| if n == 1 { String::new() } else { format!(" ({n})") })
}

/// The first name nothing in the folder has, with `mark(1)`, `mark(2)` and so on before its ending.
fn first_free(name: &str, taken: &[String], mark: impl Fn(usize) -> String) -> String {
    let taken: std::collections::HashSet<String> = taken.iter().map(|name| same(name)).collect();
    let (stem, ending) = split(name);
    // Cut to fit, two numbers can give one name: counted on until one is free.
    (1..)
        .map(|n| {
            let mark = mark(n);
            format!("{}{mark}{ending}", cut(stem, NAME_BYTES.saturating_sub(mark.len() + ending.len())))
        })
        .find(|candidate| !taken.contains(&same(candidate)))
        .expect("numbers don't run out")
}

/// Whether a Mac's or Windows's folder takes two names for one: whatever the
/// case, and however an accent is written.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn same_name(one: String, other: String) -> bool {
    same(&one) == same(&other)
}

/// Unicode's own folding, as a disk does it. Lowercasing keeps `ς` and `σ`
/// apart, which are one letter, and up and down again makes `ı` an `i`, which
/// it isn't.
fn same(name: &str) -> String {
    caseless::default_case_fold_str(&name.nfd().collect::<String>()).nfc().collect()
}

/// The name and its ending, dot included. `.env` has none, and neither has an
/// "ending" so long that it is part of the name.
fn split(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(at) if at > 0 && name.len() - at <= 32 => name.split_at(at),
        _ => (name, ""),
    }
}

fn cut(text: &str, bytes: usize) -> &str {
    let mut end = text.len().min(bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn a_save_replaces_only_the_version_it_started_from() {
        let replace = |expected: &str| SaveOver::Replace { expected: expected.into() };
        assert_eq!(save_over(Some("a".into()), "a".into(), vec![]), replace("a"));
        assert_eq!(save_over(Some("a".into()), "b".into(), vec![]), SaveOver::KeepBoth);
        // Nothing says what the person had: never over what is there.
        assert_eq!(save_over(None, "b".into(), vec![]), SaveOver::KeepBoth);
    }

    #[test]
    fn a_save_whose_answer_was_lost_is_no_conflict() {
        let published =
            |from: &str, version: &str| vec![Published { from: from.into(), version: version.into() }];
        // This computer published b from a, and never heard. Saving again goes over b.
        assert_eq!(
            save_over(Some("a".into()), "b".into(), published("a", "b")),
            SaveOver::Replace { expected: "b".into() }
        );
        // Somebody saved c after it: that one is theirs.
        assert_eq!(save_over(Some("a".into()), "c".into(), published("a", "b")), SaveOver::KeepBoth);
        // The person had c, and somebody went back to b meanwhile: theirs too, though this computer once made it.
        assert_eq!(save_over(Some("c".into()), "b".into(), published("a", "b")), SaveOver::KeepBoth);
    }

    #[test]
    fn what_the_computer_and_its_apps_leave_behind_stays_here() {
        for name in [
            ".DS_Store",
            "._Budget.xlsx",
            "Icon\r",
            ".localized",
            "Thumbs.db",
            "~$Budget.xlsx",
            ".~lock.Budget.ods#",
            "~WRL0003.tmp",
            "film.mov.crdownload",
            "Notes.txt.sb-1a2b3c4d-AbCdEf",
        ] {
            assert!(stays_on_disk(name.into(), false), "{name}");
        }
        for name in [".TemporaryItems", "(A Document Being Saved By TextEdit)"] {
            assert!(stays_on_disk(name.into(), true), "{name}");
        }
    }

    #[test]
    fn a_persons_own_file_is_never_left_out() {
        for name in [
            "Budget.xlsx",
            ".env",
            ".gitignore",
            "notes.tmp",
            "~notes.txt",
            "~",
            "$",
            "archive.part",
            "Icon",
            "icon.png",
            "old.sb-plan",
            "a.sb-1a2b3c4d-AbCdEfG",
            ".sb-1a2b3c4d-AbCdEf",
            "my.download",
            "lock.Budget#",
            "desktop.ini.bak",
            // A folder's, as a file.
            ".TemporaryItems",
        ] {
            assert!(!stays_on_disk(name.into(), false), "{name}");
        }
        for name in [
            "Photos",
            ".config",
            "~$folder",
            "Holiday (A Document Being Saved By me)",
            "(A Document Being Saved) research",
            "downloads",
            "research.download",
            "desktop.ini",
            "._folder",
        ] {
            assert!(!stays_on_disk(name.into(), true), "{name}");
        }
    }

    #[test]
    fn a_kept_copy_says_where_it_came_from_and_keeps_its_ending() {
        let copy = |name: &str, taken: &[&str]| {
            conflict_name(name.into(), "Mac".into(), "2026-12-04".into(), names(taken))
        };
        assert_eq!(copy("Budget.xlsx", &["Budget.xlsx"]), "Budget (conflicted copy, Mac 2026-12-04).xlsx");
        assert_eq!(copy(".env", &[]), ".env (conflicted copy, Mac 2026-12-04)");
        // The second of a day, whatever the case of the first.
        assert_eq!(
            copy("Budget.xlsx", &["budget (CONFLICTED copy, Mac 2026-12-04).xlsx"]),
            "Budget (conflicted copy 2, Mac 2026-12-04).xlsx"
        );
    }

    #[test]
    fn a_free_name_is_the_next_number() {
        let free = |name: &str, taken: &[&str]| free_name(name.into(), names(taken));
        assert_eq!(free("Budget.xlsx", &["Other.xlsx"]), "Budget.xlsx");
        assert_eq!(free("Budget.xlsx", &["BUDGET.XLSX"]), "Budget (2).xlsx");
        assert_eq!(free("Budget.xlsx", &["Budget.xlsx", "Budget (2).xlsx"]), "Budget (3).xlsx");
        // An accent in one letter and in two is one name to a Mac.
        assert_eq!(free("Caf\u{e9}.txt", &["Cafe\u{301}.txt", "CAFE\u{301} (2).txt"]), "Caf\u{e9} (3).txt");
        // A letter with two small forms.
        assert_eq!(free("\u{3a3}.txt", &["\u{3c2}.txt"]), "\u{3a3} (2).txt");
        assert!(same_name("\u{3c3}".into(), "\u{3c2}".into()) && !same_name("\u{131}".into(), "i".into()));
    }

    #[test]
    fn a_long_name_still_fits_the_disk() {
        // 125 letters of two bytes each, and an ending: room for no mark unless the name gives way.
        let name = format!("{}.xlsx", "é".repeat(125));
        for kept in [
            conflict_name(name.clone(), "Mac".into(), "2026-12-04".into(), vec![]),
            free_name(name.clone(), vec![name.clone()]),
        ] {
            assert!(kept.len() <= 255, "{} bytes", kept.len());
            assert!(kept.starts_with("ééé") && kept.ends_with(").xlsx"), "{kept}");
        }
        // Cut short, its second name is the first again, so it is the third.
        let cut = format!("{} (2)", "a".repeat(251));
        assert_eq!(free_name(cut.clone(), vec![cut]), format!("{} (3)", "a".repeat(251)));
        // With nothing in its way, too: HushOS takes 200 of those letters, a disk doesn't.
        let alone = free_name(format!("{}.xlsx", "é".repeat(200)), vec![]);
        assert!(alone.len() <= 255 && alone.ends_with("é.xlsx"), "{} bytes", alone.len());
    }
}
