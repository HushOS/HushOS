//! One ML-DSA-87 signature over up to 256 records written together
//! (`docs/identity-v3-design.md`, section 4), twin of the web's `signature-batch.ts`:
//!
//! ```text
//! leaf_i = sha256(0x00 || u16be(i) || sha256(statement_i))
//! node   = sha256(0x01 || left || right), an odd one out goes up as it is
//! signed = ["hushos/drive/sig/batch", 1, writer, count, root]
//! ```
//!
//! A record keeps the count, its place and its path. Those fix how long the path is and on which side each step
//! goes, so a record has one proof only.

use crate::primitives::bytes::encode;
use crate::primitives::envelope::context;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::pq_v3::{ml_dsa_87_sign, ml_dsa_87_verify};
use crate::primitives::signatures::{id, safe_positive};
use crate::primitives::signatures_v3::IDENTITY_V3_SIGNATURE_CONTEXT;
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};

/// Who signs a record: an account by its key version, or a link by its generation. The kinds are a closed list.
#[derive(Debug, Clone)]
pub enum RecordWriter {
    Account { user_id: String, key_version: u64 },
    Link { link_id: String, generation: u64 },
}

pub(crate) const BATCH_MAX: usize = 256;
const HASH: usize = 32;
type Hash = [u8; HASH];

impl RecordWriter {
    /* What the kind signs its lattice half under, so that one kind's signature is never another's, under the same keys too. */
    fn context(&self) -> &'static [u8] {
        match self {
            RecordWriter::Account { .. } => IDENTITY_V3_SIGNATURE_CONTEXT,
            RecordWriter::Link { .. } => b"hushos/drive/link-writer/v1",
        }
    }

    /* The writer as every statement names it. */
    pub(crate) fn parts(&self) -> CoreResult<Value> {
        Ok(match self {
            RecordWriter::Account { user_id, key_version } => {
                json!(["account", id(user_id, "user id")?, safe_positive(*key_version, "key version")?])
            }
            RecordWriter::Link { link_id, generation } => {
                json!(["link", id(link_id, "link id")?, safe_positive(*generation, "generation")?])
            }
        })
    }

    pub(crate) fn same(&self, other: &RecordWriter) -> bool {
        matches!((self.parts(), other.parts()), (Ok(one), Ok(other)) if one == other)
    }
}

/// A writer as it is served, the JSON of its array. A kind this app doesn't know is `None`, and is never tried as a
/// person: HushOS has to be updated to say who it is. Anything else that isn't a writer is refused.
pub fn record_writer_read(json: String) -> CoreResult<Option<RecordWriter>> {
    let refused = || input("Invalid writer.");
    let served: Vec<Value> = serde_json::from_str(&json).map_err(|_| refused())?;
    let kind = served.first().and_then(Value::as_str).ok_or_else(refused)?;
    if !matches!(kind, "account" | "link") {
        return Ok(None);
    }
    let [_, Value::String(id), version] = served.as_slice() else {
        return Err(refused());
    };
    let (id, version) = (id.clone(), version.as_u64().ok_or_else(refused)?);
    let writer = match kind {
        "account" => RecordWriter::Account { user_id: id, key_version: version },
        _ => RecordWriter::Link { link_id: id, generation: version },
    };
    writer.parts()?;
    Ok(Some(writer))
}

/// A record's place in a batch, and the hashes from its leaf up to the root, 32 bytes each.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchPlace {
    pub count: u32,
    pub index: u32,
    pub path: Vec<u8>,
}

/// A record's lattice half as it is served: the batch's signature and the record's place under it.
#[derive(Debug, Clone)]
pub struct BatchProof {
    pub signature: Vec<u8>,
    pub place: BatchPlace,
}

/// What [`batch_sign`] makes: one signature, and the place of each record in their order.
#[derive(Debug, Clone)]
pub struct SignedBatch {
    pub signature: Vec<u8>,
    pub places: Vec<BatchPlace>,
}

fn leaf(index: usize, message: &[u8]) -> Hash {
    let place = u16::try_from(index).expect("under 256").to_be_bytes();
    Sha256::new()
        .chain_update([0])
        .chain_update(place)
        .chain_update(Sha256::digest(message))
        .finalize()
        .into()
}

fn node(left: &[u8], right: &[u8]) -> Hash {
    Sha256::new().chain_update([1]).chain_update(left).chain_update(right).finalize().into()
}

/* The root over `messages`, and the path of each. */
fn tree(messages: &[Vec<u8>]) -> CoreResult<(Hash, Vec<BatchPlace>)> {
    if messages.is_empty() || messages.len() > BATCH_MAX {
        return Err(input("Invalid batch."));
    }
    let mut row: Vec<Hash> =
        messages.iter().enumerate().map(|(index, message)| leaf(index, message)).collect();
    let mut paths = vec![Vec::new(); messages.len()];
    let mut level = 0;
    while row.len() > 1 {
        for (index, path) in paths.iter_mut().enumerate() {
            if let Some(beside) = row.get((index >> level) ^ 1) {
                path.extend_from_slice(beside);
            }
        }
        row = row
            .chunks(2)
            .map(|pair| match pair {
                [left, right] => node(left, right),
                odd => odd[0],
            })
            .collect();
        level += 1;
    }
    let count = messages.len() as u32;
    let places =
        paths.into_iter().enumerate().map(|(index, path)| BatchPlace { count, index: index as u32, path });
    Ok((row[0], places.collect()))
}

/* The root a record's place leads to; None for a place no batch has, or a path of another length. */
fn root_of(message: &[u8], place: &BatchPlace) -> Option<Hash> {
    let (mut index, mut width) = (place.index as usize, place.count as usize);
    if width > BATCH_MAX || index >= width {
        return None;
    }
    let mut hash = leaf(index, message);
    let mut path = place.path.as_slice();
    while width > 1 {
        // The odd one out has nobody beside it, and goes up as it is.
        if index ^ 1 < width {
            let (beside, rest) = path.split_at_checked(HASH)?;
            path = rest;
            hash = if index & 1 == 1 { node(beside, &hash) } else { node(&hash, beside) };
        }
        index >>= 1;
        width = width.div_ceil(2);
    }
    path.is_empty().then_some(hash)
}

fn statement(writer: &RecordWriter, count: u32, root: &Hash) -> CoreResult<Vec<u8>> {
    Ok(context(&[
        json!("hushos/drive/sig/batch"),
        json!(1),
        writer.parts()?,
        json!(count),
        json!(encode(root)),
    ]))
}

/// The writer's lattice half over all of `statements`, and each one's place under it. `ml_dsa_seed` is the 32-byte
/// seed of their ML-DSA-87 key.
pub fn batch_sign(
    writer: RecordWriter,
    ml_dsa_seed: Vec<u8>,
    statements: Vec<Vec<u8>>,
) -> CoreResult<SignedBatch> {
    let seed = zeroize::Zeroizing::new(ml_dsa_seed);
    let (root, places) = tree(&statements)?;
    let message = statement(&writer, places.len() as u32, &root)?;
    Ok(SignedBatch { signature: ml_dsa_87_sign(&seed, &message, writer.context())?, places })
}

/// Whether `writer`'s signature over the batch covers `statement` at the place the proof names.
pub(crate) fn batch_verify(
    writer: &RecordWriter,
    ml_dsa_public_key: &[u8],
    message: &[u8],
    proof: &BatchProof,
) -> bool {
    let Some(root) = root_of(message, &proof.place) else {
        return false;
    };
    let Ok(signed) = statement(writer, proof.place.count, &root) else {
        return false;
    };
    ml_dsa_87_verify(ml_dsa_public_key, &signed, &proof.signature, writer.context())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::pq_v3::ml_dsa_87_public_key;

    const ID: &str = "11111111-1111-4111-8111-111111111111";
    const SEED: [u8; 32] = [7; 32];

    fn sam() -> RecordWriter {
        RecordWriter::Account { user_id: ID.into(), key_version: 3 }
    }
    fn link() -> RecordWriter {
        RecordWriter::Link { link_id: ID.into(), generation: 3 }
    }
    fn records(count: usize) -> Vec<Vec<u8>> {
        (0..count).map(|index| format!("record {index}").into_bytes()).collect()
    }

    #[test]
    fn the_odd_record_out_goes_up_as_it_is() {
        let leaf = |index: u8, message: &[u8]| {
            Sha256::digest([&[0, 0, index][..], &Sha256::digest(message)].concat()).to_vec()
        };
        let messages = records(3);
        let [a, b, c] = [0u8, 1, 2].map(|index| leaf(index, &messages[index as usize]));
        let pair = Sha256::digest([&[1][..], &a, &b].concat()).to_vec();
        let (root, places) = tree(&messages).unwrap();
        assert_eq!(root.to_vec(), Sha256::digest([&[1][..], &pair, &c].concat()).to_vec());
        assert_eq!(places[0].path, [b, c].concat());
        assert_eq!(places[2].path, pair);
    }

    #[test]
    fn every_record_leads_to_the_root_from_its_own_place_alone() {
        for count in [1, 2, 3, 5, 255, 256] {
            let messages = records(count);
            let (root, places) = tree(&messages).unwrap();
            for (message, place) in messages.iter().zip(&places) {
                assert_eq!(root_of(message, place), Some(root), "{} of {count}", place.index);
                assert!(place.path.len() <= 256);
            }
        }
        assert!(tree(&[]).is_err());
        assert!(tree(&records(257)).is_err());

        let messages = records(5);
        let (root, places) = tree(&messages).unwrap();
        let at = |change: fn(&mut BatchPlace)| {
            let mut place = places[1].clone();
            change(&mut place);
            root_of(&messages[1], &place)
        };
        assert_ne!(at(|place| place.index = 0), Some(root));
        assert_eq!(at(|place| place.index = 5), None);
        assert_eq!(at(|place| place.count = 257), None);
        assert_eq!(at(|place| place.count = 0), None);
        assert_eq!(at(|place| place.path.truncate(64)), None);
        assert_eq!(at(|place| place.path.truncate(90)), None);
        assert_eq!(at(|place| place.path.extend([0; 32])), None);
    }

    #[test]
    fn a_node_is_never_taken_for_a_record() {
        let messages = records(4);
        let (root, places) = tree(&messages).unwrap();
        let left = [&places[1].path[..32], &places[0].path[..32]].concat();
        let place = BatchPlace { count: 2, index: 0, path: places[0].path[32..].to_vec() };
        assert_ne!(root_of(&left, &place), Some(root));
    }

    #[test]
    fn the_signature_covers_each_record_for_that_writer_and_that_many() {
        let messages = records(3);
        let key = ml_dsa_87_public_key(&SEED).unwrap();
        let batch = batch_sign(sam(), SEED.to_vec(), messages.clone()).unwrap();
        let proof = BatchProof { signature: batch.signature.clone(), place: batch.places[2].clone() };
        assert!(batch_verify(&sam(), &key, &messages[2], &proof));
        assert!(!batch_verify(&sam(), &key, &messages[1], &proof));
        // In a batch of two, the last record's path has the same length.
        let place = BatchPlace { count: 2, index: 1, ..proof.place.clone() };
        assert!(!batch_verify(&sam(), &key, &messages[2], &BatchProof { place, ..proof.clone() }));
        let later = RecordWriter::Account { user_id: ID.into(), key_version: 4 };
        assert!(!batch_verify(&later, &key, &messages[2], &proof));

        // Another count over the very same root.
        let (root, places) = tree(&messages[..1]).unwrap();
        let signature =
            ml_dsa_87_sign(&SEED, &statement(&sam(), 2, &root).unwrap(), b"hushos/identity/v3").unwrap();
        let proof = BatchProof { signature, place: places[0].clone() };
        assert!(!batch_verify(&sam(), &key, &messages[0], &proof));
    }

    #[test]
    fn a_link_signs_under_a_context_of_its_own() {
        let messages = records(1);
        let key = ml_dsa_87_public_key(&SEED).unwrap();
        let batch = batch_sign(link(), SEED.to_vec(), messages.clone()).unwrap();
        let place = batch.places[0].clone();
        let proof = BatchProof { signature: batch.signature, place: place.clone() };
        assert!(batch_verify(&link(), &key, &messages[0], &proof));
        let (root, _) = tree(&messages).unwrap();
        let signed = statement(&link(), 1, &root).unwrap();
        let signature = ml_dsa_87_sign(&SEED, &signed, b"hushos/identity/v3").unwrap();
        assert!(!batch_verify(&link(), &key, &messages[0], &BatchProof { signature, place }));
    }

    #[test]
    fn a_served_writer_is_a_kind_this_app_knows_or_nobody() {
        let read = |json: String| record_writer_read(json).unwrap();
        assert!(read(format!(r#"["account","{ID}",3]"#)).unwrap().same(&sam()));
        assert!(read(format!(r#"["link","{ID}",3]"#)).unwrap().same(&link()));
        assert!(!sam().same(&link()));
        assert!(read(format!(r#"["device","{ID}",3,"more"]"#)).is_none());
        for wrong in [
            format!(r#"["account","{ID}",0]"#),
            r#"["account","",1]"#.into(),
            format!(r#"["account","{ID}"]"#),
            format!(r#"["account","{ID}",3,"more"]"#),
            format!(r#"["link","{ID}",1.5]"#),
            r#"{"kind":"account"}"#.into(),
            "null".into(),
        ] {
            assert!(record_writer_read(wrong.clone()).is_err(), "{wrong}");
        }
    }
}
