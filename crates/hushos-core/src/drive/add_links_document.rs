//! What opens the files sent through a family's links, kept in the family's folder
//! (docs/editable-links-design.md 19): a sealed document of its own beside the folder's tags, so that any
//! member's device takes the files in, whoever made the link. As
//! `packages/crypto/src/drive/add-links-document.ts` has it, held to one set of cases
//! (`fixtures/add-links-document-cases.json`).
//!
//! `{"format":1,"links":{"<link>":["<folder>","<seed>","<blind>","<token>","<pin>"]}}`
//!
//! No app is handed any of it: the calls of `add_links.rs` take the sealed row and give the next one, an
//! opened file or an address, never a seed.

use crate::drive::add_files::LinkSeed;
use crate::drive::drive::ambiguous_json;
use crate::primitives::bytes::{decode, encode, KEY_BYTES};
use crate::primitives::canonical::{uuid, MAX_STATEMENT_INTEGER};
use crate::primitives::error::{input, CoreResult};
use serde_json::Value;
use std::collections::BTreeMap;
use zeroize::Zeroizing;

pub(crate) const ADD_LINKS_DOCUMENT: &str = "add-links";
/// How a key change writes one that opens for nobody (`groups/roster_calls/removal.rs`).
pub(crate) const EMPTY_ADD_LINKS: &str = r#"{"format":1,"links":{}}"#;
/// A folder's: past it no link is made. What is above is for new addresses, which a manager may need.
pub(crate) const ADD_LINKS_MAX: usize = 900;
pub(crate) const ADD_LINKS_MAX_BYTES: usize = 256 * 1024;

const TOO_MANY: &str = "Turn off a link first.";
const NO_ROOM: &str = "Add the waiting files first.";
const ALREADY_HERE: &str = "This link is already in the family’s folder.";

/// One link's: the folder it is on, and its keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AddLinkEntry {
    pub node_id: String,
    pub link: LinkSeed,
}

/// By the link's id, in whose order it is written: two devices write the same document.
pub(crate) type AddLinks = BTreeMap<String, AddLinkEntry>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ReadAddLinks {
    Here(AddLinks),
    /// A newer app's, which is left as it is.
    Later,
    /// It opens nothing for anybody, and the next write replaces it.
    Unreadable,
}

/// The document's text as it opened. An entry that isn't one is as if it weren't there, and keeps none
/// beside it from opening.
pub(crate) fn read_add_links(text: &str) -> ReadAddLinks {
    // What the web would read differently is refused alike.
    let Ok(Value::Object(said)) = serde_json::from_str::<Value>(text) else {
        return ReadAddLinks::Unreadable;
    };
    if ambiguous_json(text) {
        return ReadAddLinks::Unreadable;
    }
    // As the web's one kind of number: 1 and 1.0 are the same there.
    let format = said.get("format").and_then(Value::as_f64).unwrap_or_default();
    if format > 1.0 && format.fract() == 0.0 && format <= MAX_STATEMENT_INTEGER as f64 {
        return ReadAddLinks::Later;
    }
    let Some(Value::Object(links)) = said.get("links").filter(|_| format == 1.0) else {
        return ReadAddLinks::Unreadable;
    };
    ReadAddLinks::Here(
        links
            .iter()
            .filter(|(link_id, _)| uuid(link_id, "id").is_ok())
            .filter_map(|(link_id, entry)| Some((link_id.clone(), entry_of(entry)?)))
            .collect(),
    )
}

fn entry_of(entry: &Value) -> Option<AddLinkEntry> {
    let [node_id, seed, blind, token, pin] = entry.as_array()?.as_slice() else { return None };
    let key = |value: &Value| decode("link key", value.as_str()?, Some(KEY_BYTES)).ok();
    Some(AddLinkEntry {
        node_id: uuid(node_id.as_str()?, "id").ok()?.into(),
        link: LinkSeed {
            seed: key(seed)?.into(),
            blind: key(blind)?.into(),
            token: key(token)?.into(),
            pin: key(pin)?,
        },
    })
}

pub(crate) fn write_add_links(links: &AddLinks) -> Zeroizing<String> {
    // Ids and base64url: nothing in it needs an escape.
    let entries: Vec<String> = links
        .iter()
        .map(|(link_id, AddLinkEntry { node_id, link })| {
            let [seed, blind, token, pin] = [&link.seed[..], &link.blind, &link.token, &link.pin].map(encode);
            format!(r#""{link_id}":["{node_id}","{seed}","{blind}","{token}","{pin}"]"#)
        })
        .collect();
    let text = Zeroizing::new(format!(r#"{{"format":1,"links":{{{}}}}}"#, entries.join(",")));
    entries.into_iter().for_each(|entry| drop(Zeroizing::new(entry)));
    text
}

/// Puts a new link in. The one held under an id stays what it is: refused when another is given for it.
/// `new_address`: it takes the place of a link that is ended with it, whose files may still wait, so
/// only the room counts.
pub(crate) fn add_link(
    links: &mut AddLinks,
    link_id: String,
    entry: AddLinkEntry,
    new_address: bool,
) -> CoreResult<()> {
    match links.get(&link_id) {
        Some(held) if *held == entry => return Ok(()),
        Some(_) => return Err(input(ALREADY_HERE)),
        None if !new_address && links.len() >= ADD_LINKS_MAX => return Err(input(TOO_MANY)),
        None => {}
    }
    links.insert(link_id.clone(), entry);
    if write_add_links(links).len() > ADD_LINKS_MAX_BYTES {
        links.remove(&link_id);
        return Err(input(NO_ROOM));
    }
    Ok(())
}

/// Leaves out links that need it no more, as the server lists them. Never refused: it only gets shorter.
pub(crate) fn prune_links(links: &mut AddLinks, over: &[String]) {
    for link_id in over {
        links.remove(&link_id.to_lowercase());
    }
}

/// Puts back what its maker's own record says of a link: missing here, or not what it was. Only that
/// record may change an entry. One the document has no room for stays out, and is put back once it has.
pub(crate) fn put_link_back(links: &mut AddLinks, link_id: String, entry: AddLinkEntry) {
    let new = links.insert(link_id.clone(), entry).is_none();
    if new && write_add_links(links).len() > ADD_LINKS_MAX_BYTES {
        links.remove(&link_id);
    }
}

/// Both at once, as whoever tidies the list does: what goes leaves its room to what comes back, and
/// nothing that goes comes back.
pub(crate) fn tidy_links(links: &mut AddLinks, over: &[String], back: Vec<(String, AddLinkEntry)>) {
    prune_links(links, over);
    for (link_id, entry) in back {
        if !over.iter().any(|gone| gone.to_lowercase() == link_id) {
            put_link_back(links, link_id, entry);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: usize) -> String {
        format!("0190a8c0-0000-4000-8000-{n:012}")
    }
    fn entry(n: usize) -> AddLinkEntry {
        let key = |byte| vec![byte; 32];
        AddLinkEntry {
            node_id: id(n),
            link: LinkSeed { seed: key(1).into(), blind: key(2).into(), token: key(3).into(), pin: key(4) },
        }
    }
    fn wrong(n: usize) -> AddLinkEntry {
        let AddLinkEntry { node_id, link } = entry(n);
        AddLinkEntry { node_id, link: LinkSeed { seed: vec![7; 32].into(), ..link } }
    }
    fn full(count: usize) -> AddLinks {
        (0..count).map(|n| (id(n), entry(n))).collect()
    }

    #[test]
    fn it_is_read_and_written_as_the_web_does() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../fixtures/add-links-document-cases.json")).unwrap();
        for case in cases {
            let (why, text) = (&case["why"], case["text"].as_str().unwrap());
            let Some(said) = case["links"].as_array() else {
                let other =
                    if case["later"] == true { ReadAddLinks::Later } else { ReadAddLinks::Unreadable };
                assert_eq!(read_add_links(text), other, "{why}");
                continue;
            };
            let ReadAddLinks::Here(links) = read_add_links(text) else { panic!("{why}") };
            let read: Vec<Value> = links
                .iter()
                .map(|(link_id, AddLinkEntry { node_id, link })| {
                    serde_json::json!({
                        "linkId": link_id, "nodeId": node_id, "seed": encode(&link.seed),
                        "blind": encode(&link.blind), "token": encode(&link.token), "pin": encode(&link.pin),
                    })
                })
                .collect();
            assert_eq!(&read, said, "{why}");
            if case["written"] == true {
                assert_eq!(*write_add_links(&links), text, "{why}");
            }
        }
        assert_eq!(*write_add_links(&AddLinks::new()), EMPTY_ADD_LINKS);
    }

    #[test]
    fn a_link_goes_in_once_and_only_its_maker_s_record_changes_it() {
        let mut links = full(3);
        add_link(&mut links, id(9), entry(9), false).unwrap();
        add_link(&mut links, id(9), entry(9), false).unwrap();
        assert!(add_link(&mut links, id(9), wrong(9), false).unwrap_err().to_string().contains("already"));
        assert_eq!((links.len(), &links[&id(9)]), (4, &entry(9)));

        links.insert(id(1), wrong(1));
        put_link_back(&mut links, id(1), entry(1));
        prune_links(&mut links, &[id(9).to_uppercase(), id(7), id(2)]);
        put_link_back(&mut links, id(2), entry(2));
        assert_eq!(links, full(3));
    }

    /* Links by number, stated by hand, and the web is held to the same. */
    #[test]
    fn what_goes_makes_room_for_what_comes_back_and_never_comes_back_itself() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../fixtures/add-links-tidy-cases.json")).unwrap();
        for case in cases {
            let numbers = |name: &str| -> Vec<usize> { serde_json::from_value(case[name].clone()).unwrap() };
            let why = &case["why"];
            let held = full(case["held"].as_u64().unwrap() as usize);
            let mut links = held.clone();
            let over: Vec<String> = numbers("over").into_iter().map(id).collect();
            tidy_links(&mut links, &over, numbers("back").into_iter().map(|n| (id(n), entry(n))).collect());
            assert_eq!(links.len() as u64, case["size"].as_u64().unwrap(), "{why}");
            assert!(numbers("in").into_iter().all(|n| links.contains_key(&id(n))), "{why}");
            assert!(!numbers("out").into_iter().any(|n| links.contains_key(&id(n))), "{why}");
            assert_eq!(links == held, case["same"] == true, "{why}");
        }
    }

    #[test]
    fn a_full_one_takes_a_new_address_and_every_removal_and_one_with_no_room_the_removal_alone() {
        let mut links = full(ADD_LINKS_MAX);
        assert_eq!(add_link(&mut links, id(5000), entry(1), false).unwrap_err().to_string(), TOO_MANY);
        add_link(&mut links, id(5000), entry(1), true).unwrap();
        prune_links(&mut links, &[id(5000), id(3)]);
        add_link(&mut links, id(5000), entry(1), false).unwrap();

        let size = |count| write_add_links(&full(count)).len();
        let brim = (ADD_LINKS_MAX_BYTES - size(0) + 1) / (size(2) - size(1));
        let mut links = full(brim);
        assert!(size(brim) <= ADD_LINKS_MAX_BYTES);
        assert_eq!(add_link(&mut links, id(5000), entry(1), true).unwrap_err().to_string(), NO_ROOM);
        put_link_back(&mut links, id(5000), entry(1));
        assert_eq!(links, full(brim), "what didn’t go in left something behind");
        links.insert(id(1), wrong(1));
        put_link_back(&mut links, id(1), entry(1));
        assert_eq!(links, full(brim));
        prune_links(&mut links, &[id(1)]);
        assert_eq!(links.len(), brim - 1);
    }
}
