//! The cross-reference chain read before lopdf loads a PDF: from `startxref` back through every
//! `/Prev` (and a hybrid file's `/XRefStm`), each section's trailer or cross-reference stream
//! dictionary parsed with its names' `#xx` escapes decoded, and each cross-reference stream
//! unpacked under the document's allowance.
//!
//! lopdf unpacks every cross-reference stream it follows, superseded revisions included, before any
//! object reaches its filter, and it opens a PDF with an empty user password through a loader that
//! ignores the filter. So the chain is read here first: a trailer naming /Encrypt refuses the PDF
//! before lopdf decrypts anything, and the cross-reference streams are charged here, where none can
//! be skipped. This reader is deliberately small: it parses dictionaries only as far as the keys it
//! needs, never recurses on the file's structure, and gives up quietly on a chain it can't follow
//! (lopdf's own reading and recovery then decide, the filter charging what they meet).

use std::collections::HashSet;

use lopdf::{Dictionary, Object, Stream};

/* Sections followed at most: a chain longer than this is damage lopdf can judge for itself. */
const SECTIONS_MAX: usize = 4_096;
/* How far back from the end `startxref` is looked for. */
const TAIL: usize = 4_096;

/// What the chain said.
#[derive(Debug, Default)]
pub(super) struct Chain {
    /// A trailer or cross-reference stream dictionary names /Encrypt.
    pub encrypted: bool,
    /// The object numbers of the cross-reference streams unpacked and charged here.
    pub charged: HashSet<u32>,
    /// Bytes unpacked here.
    pub spent: u64,
    /// One stream passed `max_stream`, or all of them `max_document`.
    pub over: bool,
}

/* A dictionary value as far as the chain needs it. */
#[derive(Debug, Clone, PartialEq)]
enum Value {
    Int(i64),
    Name(Vec<u8>),
    Names(Vec<Vec<u8>>),
    Other,
}

/// Reads the chain of `bytes`, unpacking its cross-reference streams under `max_stream` each and
/// `max_document` together.
pub(super) fn read_chain(bytes: &[u8], max_stream: u64, max_document: u64) -> Chain {
    let mut chain = Chain::default();
    let Some(start) = last_startxref(bytes) else { return chain };
    let mut pending = vec![start];
    let mut seen = HashSet::new();
    while let Some(offset) = pending.pop() {
        if !seen.insert(offset) || seen.len() > SECTIONS_MAX || offset >= bytes.len() {
            continue;
        }
        let at = skip_space(bytes, offset);
        let (dict, number, data) = if bytes[at..].starts_with(b"xref") {
            let Some(trailer) = find(bytes, at, b"trailer") else { continue };
            let Some((dict, _)) = read_dict(bytes, trailer + b"trailer".len()) else { continue };
            (dict, None, None)
        } else {
            let Some((number, after)) = object_header(bytes, at) else { continue };
            let Some((dict, end)) = read_dict(bytes, after) else { continue };
            (dict, Some(number), Some(end))
        };
        let value = |key: &[u8]| dict.iter().find(|(name, _)| name == key).map(|(_, value)| value);
        if value(b"Encrypt").is_some() {
            chain.encrypted = true;
        }
        if let (Some(number), Some(end), Some(Value::Name(kind))) = (number, data, value(b"Type")) {
            if kind == b"XRef" && !chain.over {
                charge(
                    &mut chain,
                    bytes,
                    end,
                    value(b"Length"),
                    value(b"Filter"),
                    number,
                    max_stream,
                    max_document,
                );
            }
        }
        for key in [&b"Prev"[..], b"XRefStm"] {
            if let Some(Value::Int(next)) = value(key) {
                if *next >= 0 {
                    pending.push(*next as usize);
                }
            }
        }
    }
    chain
}

/* Unpacks the stream whose dictionary ends at `end`, counting it; its predictor (/DecodeParms) is not
applied, as the web counts it, so this is never less than what lopdf unpacks. */
#[allow(clippy::too_many_arguments)]
fn charge(
    chain: &mut Chain,
    bytes: &[u8],
    end: usize,
    length: Option<&Value>,
    filter: Option<&Value>,
    number: u32,
    max_stream: u64,
    max_document: u64,
) {
    let Some(start) = stream_start(bytes, end) else { return };
    let stop = match length {
        Some(Value::Int(length)) if *length >= 0 && start.saturating_add(*length as usize) <= bytes.len() => {
            start + *length as usize
        }
        _ => match find(bytes, start, b"endstream") {
            Some(stop) => stop,
            None => return,
        },
    };
    let mut dict = Dictionary::new();
    match filter {
        Some(Value::Name(name)) => dict.set("Filter", Object::Name(name.clone())),
        Some(Value::Names(names)) => {
            dict.set("Filter", Object::Array(names.iter().map(|name| Object::Name(name.clone())).collect()))
        }
        _ => {}
    }
    let stream = Stream::new(dict, bytes[start..stop].to_vec());
    let left = max_document.saturating_sub(chain.spent).min(max_stream);
    match stream.get_plain_content_with_limit(left as usize) {
        Ok(content) => {
            chain.spent += content.len() as u64;
            chain.charged.insert(number);
        }
        Err(lopdf::Error::Decompress(lopdf::DecompressError::MemoryLimitExceeded { .. })) => {
            chain.over = true
        }
        // Damage of another kind: lopdf's own reading decides what it is.
        Err(_) => {}
    }
}

fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n' | b'\x0c' | 0)
}

fn is_delimiter(byte: u8) -> bool {
    matches!(byte, b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%')
}

/* Past white space and comments. */
fn skip_space(bytes: &[u8], mut at: usize) -> usize {
    while at < bytes.len() {
        if is_space(bytes[at]) {
            at += 1;
        } else if bytes[at] == b'%' {
            while at < bytes.len() && bytes[at] != b'\n' && bytes[at] != b'\r' {
                at += 1;
            }
        } else {
            break;
        }
    }
    at
}

fn find(bytes: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    bytes.get(from..)?.windows(needle.len()).position(|window| window == needle).map(|found| from + found)
}

/* The offset the last `startxref` names. */
fn last_startxref(bytes: &[u8]) -> Option<usize> {
    let tail = bytes.len().saturating_sub(TAIL);
    let found = bytes[tail..].windows(9).rposition(|window| window == b"startxref")? + tail;
    let (value, _) = read_int(bytes, skip_space(bytes, found + 9))?;
    usize::try_from(value).ok()
}

fn read_int(bytes: &[u8], at: usize) -> Option<(i64, usize)> {
    let mut end = at;
    if end < bytes.len() && (bytes[end] == b'+' || bytes[end] == b'-') {
        end += 1;
    }
    let digits = end;
    while end < bytes.len() && bytes[end].is_ascii_digit() && end - digits < 18 {
        end += 1;
    }
    if end == digits {
        return None;
    }
    std::str::from_utf8(&bytes[at..end]).ok()?.parse().ok().map(|value| (value, end))
}

/* "12 0 obj": the object number, and where its value starts. */
fn object_header(bytes: &[u8], at: usize) -> Option<(u32, usize)> {
    let (number, end) = read_int(bytes, at)?;
    let (_, end) = read_int(bytes, skip_space(bytes, end))?;
    let at = skip_space(bytes, end);
    bytes[at..].starts_with(b"obj").then_some(())?;
    Some((u32::try_from(number).ok()?, at + 3))
}

/* Where a stream's data starts: after `stream` and its end of line. */
fn stream_start(bytes: &[u8], end: usize) -> Option<usize> {
    let at = skip_space(bytes, end);
    bytes[at..].starts_with(b"stream").then_some(())?;
    let mut at = at + b"stream".len();
    if bytes.get(at) == Some(&b'\r') {
        at += 1;
    }
    if bytes.get(at) == Some(&b'\n') {
        at += 1;
    }
    Some(at)
}

/* A name at `at` (its slash), its #xx escapes decoded, and where it ends. */
fn read_name(bytes: &[u8], at: usize) -> (Vec<u8>, usize) {
    let mut name = Vec::new();
    let mut at = at + 1;
    while at < bytes.len() && !is_space(bytes[at]) && !is_delimiter(bytes[at]) {
        if bytes[at] == b'#' && at + 2 < bytes.len() {
            if let Ok(byte) =
                u8::from_str_radix(std::str::from_utf8(&bytes[at + 1..at + 3]).unwrap_or(""), 16)
            {
                name.push(byte);
                at += 3;
                continue;
            }
        }
        name.push(bytes[at]);
        at += 1;
    }
    (name, at)
}

/* Past a literal string `(...)` at `at`, its escapes and balanced parentheses included. */
fn skip_string(bytes: &[u8], mut at: usize) -> usize {
    let mut depth = 0usize;
    while at < bytes.len() {
        match bytes[at] {
            b'\\' => at += 1,
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return at + 1;
                }
            }
            _ => {}
        }
        at += 1;
    }
    at
}

/* Past any value at `at`: nested arrays and dictionaries counted, never recursed into. */
fn skip_value(bytes: &[u8], at: usize) -> usize {
    let mut depth = 0usize;
    let mut at = at;
    loop {
        at = skip_space(bytes, at);
        if at >= bytes.len() {
            return at;
        }
        match bytes[at] {
            b'(' => at = skip_string(bytes, at),
            b'<' if bytes.get(at + 1) == Some(&b'<') => {
                depth += 1;
                at += 2;
            }
            b'>' if bytes.get(at + 1) == Some(&b'>') => {
                depth = depth.saturating_sub(1);
                at += 2;
            }
            b'<' => at = find(bytes, at, b">").map_or(bytes.len(), |end| end + 1),
            b'[' => {
                depth += 1;
                at += 1;
            }
            b']' => {
                depth = depth.saturating_sub(1);
                at += 1;
            }
            b'/' => at = read_name(bytes, at).1,
            _ => {
                while at < bytes.len() && !is_space(bytes[at]) && !is_delimiter(bytes[at]) {
                    at += 1;
                }
            }
        }
        if depth == 0 {
            return at;
        }
    }
}

type Entries = Vec<(Vec<u8>, Value)>;

/* The dictionary starting at `at` (after white space): its keys and the values the chain reads, and
where it ends. */
fn read_dict(bytes: &[u8], at: usize) -> Option<(Entries, usize)> {
    let mut at = skip_space(bytes, at);
    bytes[at..].starts_with(b"<<").then_some(())?;
    at += 2;
    let mut entries = Vec::new();
    loop {
        at = skip_space(bytes, at);
        if at >= bytes.len() {
            return None;
        }
        if bytes[at..].starts_with(b">>") {
            return Some((entries, at + 2));
        }
        if bytes[at] != b'/' {
            return None;
        }
        let (key, after) = read_name(bytes, at);
        let start = skip_space(bytes, after);
        let (value, end) = read_value(bytes, start);
        entries.push((key, value));
        at = end;
    }
}

fn read_value(bytes: &[u8], at: usize) -> (Value, usize) {
    match bytes.get(at) {
        Some(b'/') => {
            let (name, end) = read_name(bytes, at);
            (Value::Name(name), end)
        }
        Some(b'[') => {
            let end = skip_value(bytes, at);
            let mut names = Vec::new();
            let mut inner = skip_space(bytes, at + 1);
            while inner < end && bytes.get(inner) == Some(&b'/') {
                let (name, next) = read_name(bytes, inner);
                names.push(name);
                inner = skip_space(bytes, next);
            }
            if bytes.get(inner) == Some(&b']') {
                (Value::Names(names), end)
            } else {
                (Value::Other, end)
            }
        }
        Some(byte) if byte.is_ascii_digit() || *byte == b'-' || *byte == b'+' => {
            let Some((value, end)) = read_int(bytes, at) else {
                return (Value::Other, skip_value(bytes, at));
            };
            // "5 0 R": a reference, not a number.
            let next = skip_space(bytes, end);
            if let Some((_, after)) = read_int(bytes, next) {
                let r = skip_space(bytes, after);
                if bytes.get(r) == Some(&b'R') {
                    return (Value::Other, r + 1);
                }
            }
            if bytes.get(end) == Some(&b'.') {
                return (Value::Other, skip_value(bytes, at));
            }
            (Value::Int(value), end)
        }
        _ => (Value::Other, skip_value(bytes, at)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_trailer_is_read_with_its_names_unescaped_and_its_strings_skipped() {
        let bytes = b"<< /Root 1 0 R /ID [<00ff> (a>>b\\) (c))] /Encr#79pt 9 0 R /Prev 120 /W [1 2 1] >>";
        let (entries, end) = read_dict(bytes, 0).unwrap();
        assert_eq!(end, bytes.len());
        let keys: Vec<&[u8]> = entries.iter().map(|(key, _)| key.as_slice()).collect();
        assert_eq!(keys, vec![&b"Root"[..], b"ID", b"Encrypt", b"Prev", b"W"]);
        assert_eq!(entries[3].1, Value::Int(120));
        assert_eq!(entries[0].1, Value::Other);
    }

    #[test]
    fn a_chain_that_loops_or_points_nowhere_ends() {
        let looping = b"%PDF-1.7\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 /Prev 9 >>\nstartxref\n9\n%%EOF\n";
        let chain = read_chain(looping, 64, 128);
        assert!(!chain.encrypted && !chain.over);
        let nowhere = b"%PDF-1.7\nstartxref\n999999\n%%EOF\n";
        assert!(!read_chain(nowhere, 64, 128).encrypted);
    }

    fn fixture(name: &str) -> Vec<u8> {
        std::fs::read(
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/pdfs").join(name),
        )
        .unwrap()
    }

    #[test]
    fn the_chain_finds_a_password_however_it_is_spelled_and_wherever_the_trailer_is() {
        // Before lopdf runs: the escaped name in a classic trailer, and /Encrypt in a cross-reference stream.
        for name in ["encrypted.pdf", "encrypted-escaped.pdf", "encrypted-xref-inflating.pdf"] {
            assert!(read_chain(&fixture(name), 64 << 20, 128 << 20).encrypted, "{name}");
        }
        assert!(!read_chain(&fixture("plain.pdf"), 64 << 20, 128 << 20).encrypted);
    }

    #[test]
    fn every_revision_of_the_chain_is_charged_superseded_ones_included() {
        // Three cross-reference streams of 50 MiB, each object 20: one shows in the final table, all three are read.
        let chain = read_chain(&fixture("inflate-superseded.pdf"), 64 << 20, 128 << 20);
        assert!(chain.over);
        let roomy = read_chain(&fixture("inflate-superseded.pdf"), 64 << 20, 256 << 20);
        assert!(!roomy.over);
        assert_eq!(roomy.spent, 3 * (50 << 20));
        assert_eq!(roomy.charged, HashSet::from([20]));
        // A file with object and cross-reference streams: its one cross-reference stream charged.
        let streams = read_chain(&fixture("object-streams.pdf"), 64 << 20, 128 << 20);
        assert_eq!(streams.charged, HashSet::from([21]));
    }
}
