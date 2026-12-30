//! Where a stored file's bytes are when it is stored in several pieces, each with an address of its own: which bytes of
//! which piece a chunk, a thumbnail or a range of the plain file is.
//!
//! The twin of `packages/crypto/src/drive/stored-pieces.ts`; `fixtures/stored-pieces-cases.json` holds both to one
//! answer. The server says how it cut the file, and a reader takes any cut that is one: the pieces in order from the
//! first byte to the last, nothing missing or twice, and no chunk in two of them. How large a piece is and how many
//! there are is the server's own matter, and may be another the next time it is asked. So an app keeps its place in
//! the whole file, never in a piece.

use crate::drive::drive::{
    chunk_length, chunk_range, content_layout, thumbnail_range, ByteRange, CHUNK_BYTES,
};
use crate::primitives::bytes::TAG_BYTES;
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::signatures::MAX_SAFE_INTEGER;
use std::sync::Arc;

/// A piece as the server's answer has it, without its address: decimal numbers as text.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct StoredPiece {
    pub from: String,
    pub bytes: String,
}

/// Bytes of one piece, counted from the piece's own beginning: what to ask its address for.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PieceRange {
    /// Which of the pieces, in the answer's order.
    pub piece: u32,
    pub range: ByteRange,
}

/// The chunk that a byte of the plain file is in, and what of it to use once it is opened.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PlainPart {
    pub index: u64,
    /// The whole sealed chunk: no less of it can be checked.
    pub stored: PieceRange,
    /// Of the opened chunk: so many bytes passed over, then so many taken.
    pub skip: u64,
    pub take: u64,
}

/// Why a file came without its list of hashes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum HashesLeftOut {
    /// Too long to come with others: the server has it, for this file asked for by itself.
    AskAlone,
    /// The server has none. The whole file is read through first ([`crate::HashReader`]).
    NotThere,
}

/// The server's word for it. One this release doesn't know says no more than that there is no list here.
///
/// ```
/// use hushos_core::{hashes_left_out, HashesLeftOut};
/// assert_eq!(hashes_left_out("ask-alone".into()), HashesLeftOut::AskAlone);
/// assert_eq!(hashes_left_out("none".into()), HashesLeftOut::NotThere);
/// assert_eq!(hashes_left_out("later".into()), HashesLeftOut::NotThere);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn hashes_left_out(word: String) -> HashesLeftOut {
    if word == "ask-alone" {
        HashesLeftOut::AskAlone
    } else {
        HashesLeftOut::NotThere
    }
}

/// How a stored file is cut into pieces, held to the file's own layout.
///
/// ```
/// use hushos_core::*;
/// let (chunk, size) = (8 * 1024 * 1024u64, 20_000_000);
/// let stored = content_layout(4, size, 0)?.ciphertext_size;
/// // Two chunks in the first piece, the rest in the second.
/// let first = 2 * (chunk + 16);
/// let piece = |from: u64, bytes: u64| StoredPiece { from: from.to_string(), bytes: bytes.to_string() };
/// let pieces = StoredPieces::new(4, size, 0, vec![piece(0, first), piece(first, stored - first)])?;
/// let last = pieces.chunk(2)?;
/// assert_eq!((last.piece, last.range.start, last.range.end), (1, 0, stored - first - 1));
/// // A range of the plain file, a chunk at a time.
/// let part = pieces.plain(chunk - 10, 500)?;
/// assert_eq!((part.index, part.stored.piece, part.skip, part.take), (0, 0, chunk - 10, 10));
/// let part = pieces.plain(chunk - 10 + part.take, 500 - part.take)?;
/// assert_eq!((part.index, part.skip, part.take), (1, 0, 490));
/// // A chunk in two pieces, or a byte in none.
/// assert!(StoredPieces::new(4, size, 0, vec![piece(0, 100), piece(100, stored - 100)]).is_err());
/// assert!(StoredPieces::new(4, size, 0, vec![piece(0, first)]).is_err());
/// # Ok::<(), CoreError>(())
/// ```
#[derive(Debug)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct StoredPieces {
    suite: u32,
    plaintext_size: u64,
    thumbnail_bytes: u32,
    /* Where each piece begins, and after the last where the file ends. */
    starts: Vec<u64>,
}

fn unreadable() -> CoreError {
    input("HushOS answered with something this app can’t read.")
}

/* A decimal number written the one way it is written. */
fn decimal(text: &str) -> CoreResult<u64> {
    text.parse()
        .ok()
        .filter(|number: &u64| *number <= MAX_SAFE_INTEGER && number.to_string() == text)
        .ok_or_else(unreadable)
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl StoredPieces {
    /// Refused unless they are the whole file, in order, and no chunk is in two.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(
        suite: u32,
        plaintext_size: u64,
        thumbnail_bytes: u32,
        pieces: Vec<StoredPiece>,
    ) -> CoreResult<Arc<StoredPieces>> {
        let layout = content_layout(suite, plaintext_size, thumbnail_bytes)?;
        let sealed = CHUNK_BYTES + TAG_BYTES as u64;
        let mut starts = vec![0];
        for piece in &pieces {
            let (from, bytes) = (decimal(&piece.from)?, decimal(&piece.bytes)?);
            let at = *starts.last().expect("begins with one");
            // The thumbnail belongs to the last chunk: no piece begins behind that one.
            let on_a_chunk = from.is_multiple_of(sealed) && from / sealed < layout.chunk_count;
            if from != at || bytes == 0 || !on_a_chunk {
                return Err(unreadable());
            }
            starts.push(from + bytes);
        }
        if starts.last() != Some(&layout.ciphertext_size) {
            return Err(unreadable());
        }
        Ok(Arc::new(StoredPieces { suite, plaintext_size, thumbnail_bytes, starts }))
    }

    /// A file that is one object with one address, as every one of suites 1 to 3 is.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn whole(suite: u32, plaintext_size: u64, thumbnail_bytes: u32) -> CoreResult<Arc<StoredPieces>> {
        let end = content_layout(suite, plaintext_size, thumbnail_bytes)?.ciphertext_size;
        Ok(Arc::new(StoredPieces { suite, plaintext_size, thumbnail_bytes, starts: vec![0, end] }))
    }

    /// Where bytes of the stored file are, given as [`chunk_range`] and [`thumbnail_range`] count them: what an
    /// [`crate::ObjectSource`] is asked for. Refused where they aren't in one piece, which those always are: from suite
    /// 3 on, the last chunk of several is longer than a thumbnail's window.
    pub fn locate(&self, range: ByteRange) -> CoreResult<PieceRange> {
        let after = self.starts.partition_point(|start| *start <= range.start);
        match (self.starts.get(after - 1), self.starts.get(after)) {
            (Some(from), Some(end)) if range.start <= range.end && range.end < *end => Ok(PieceRange {
                piece: (after - 1) as u32,
                range: ByteRange { start: range.start - from, end: range.end - from },
            }),
            _ => Err(input("These bytes aren't in the file.")),
        }
    }

    /// Where a sealed chunk is, the last with the thumbnail behind it: always in one piece.
    pub fn chunk(&self, index: u64) -> CoreResult<PieceRange> {
        self.locate(chunk_range(self.suite, self.plaintext_size, self.thumbnail_bytes, index)?)
    }

    /// Where the window [`crate::thumbnail_decrypt`] reads is.
    pub fn thumbnail(&self) -> CoreResult<PieceRange> {
        self.locate(thumbnail_range(self.suite, self.plaintext_size, self.thumbnail_bytes)?)
    }

    /// The first chunk of a range of the plain file, `length` bytes from `offset`. Where the range goes on past it, ask
    /// again for what is left, from `offset + take`.
    pub fn plain(&self, offset: u64, length: u64) -> CoreResult<PlainPart> {
        if length == 0 || offset.checked_add(length).is_none_or(|end| end > self.plaintext_size) {
            return Err(input("These bytes aren't in the file."));
        }
        let (index, skip) = (offset / CHUNK_BYTES, offset % CHUNK_BYTES);
        let take = length.min(chunk_length(self.plaintext_size, index) - skip);
        Ok(PlainPart { index, stored: self.chunk(index)?, skip, take })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn number(value: &Value) -> u64 {
        value.as_u64().unwrap()
    }
    /* The cases `stored-pieces.test.ts` reads too (`fixtures/make_stored_pieces_cases.py`). */
    #[test]
    fn a_stored_file_is_found_in_its_pieces_as_the_cases_say() {
        let cases: Value =
            serde_json::from_str(include_str!("../../fixtures/stored-pieces-cases.json")).unwrap();
        let stored_at = |value: &Value| PieceRange {
            piece: number(&value["piece"]) as u32,
            range: ByteRange { start: number(&value["start"]), end: number(&value["end"]) },
        };
        for case in cases["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let text = |value: &Value| value.as_str().unwrap().to_owned();
            let given = case["pieces"].as_array().unwrap().iter();
            let given =
                given.map(|piece| StoredPiece { from: text(&piece["from"]), bytes: text(&piece["bytes"]) });
            let pieces = StoredPieces::new(
                number(&case["suite"]) as u32,
                number(&case["plaintextSize"]),
                number(&case["thumbnailBytes"]) as u32,
                given.collect(),
            );
            let Some(asks) = case["asks"].as_array() else {
                assert!(pieces.is_err(), "{name}");
                continue;
            };
            let pieces = pieces.unwrap_or_else(|error| panic!("{name}: {error}"));
            for ask in asks {
                let expected = &ask["is"];
                let refused = expected.is_null();
                if let Some(index) = ask["chunk"].as_u64() {
                    let found = pieces.chunk(index).ok();
                    assert_eq!(found, (!refused).then(|| stored_at(expected)), "{name}: {ask}");
                } else if ask["thumbnail"].is_boolean() {
                    assert_eq!(pieces.thumbnail().unwrap(), stored_at(expected), "{name}: {ask}");
                } else {
                    let found = pieces.plain(number(&ask["offset"]), number(&ask["length"])).ok();
                    let expected = (!refused).then(|| PlainPart {
                        index: number(&expected["index"]),
                        stored: stored_at(expected),
                        skip: number(&expected["skip"]),
                        take: number(&expected["take"]),
                    });
                    assert_eq!(found, expected, "{name}: {ask}");
                }
            }
        }
    }
}
