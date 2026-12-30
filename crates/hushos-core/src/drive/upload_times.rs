//! How long this device takes to seal a part, to be read off a real phone. No app calls it but to measure.

use crate::content_new;
use crate::drive::drive::{chunk_encrypt, CHUNK_BYTES};
use crate::drive::upload_sealing::{UploadFile, UploadSealer};
use crate::primitives::error::CoreResult;
use std::hint::black_box;
use std::time::{Duration, Instant};

/// Microseconds for one whole part of 8 MiB, the fastest of the rounds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PartTimes {
    /// Content suite 3, sealed and nothing else.
    pub sealed: u64,
    /// Content suite 4 whole: sealed, opened again and hashed.
    pub checked: u64,
    /// The same in pieces of 256 KiB, without the disk they would go through.
    pub in_pieces: u64,
}

/// ```
/// assert!(hushos_core::part_times(1)?.checked > 0);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn part_times(rounds: u32) -> CoreResult<PartTimes> {
    let plain = vec![7u8; CHUNK_BYTES as usize];
    let workspace_id = "11111111-1111-4111-8111-111111111111".to_string();
    let content = content_new(workspace_id.clone(), CHUNK_BYTES, 0)?;
    let file = UploadFile {
        workspace_id,
        object_id: content.object_id.clone(),
        plaintext_size: CHUNK_BYTES,
        thumbnail: None,
        part_hashes: None,
    };
    let mut fastest = [Duration::MAX; 3];
    for _ in 0..rounds.max(1) {
        // Each gets its own copy before the clock starts: a phone hands the bytes over the same way for all.
        let copy = plain.clone();
        let from = Instant::now();
        black_box(chunk_encrypt(content.clone(), 0, copy)?);
        let sealed = from.elapsed();

        let (upload, copy) = (UploadSealer::new(file.clone())?, plain.clone());
        let from = Instant::now();
        black_box(upload.part(0, copy)?);
        let checked = from.elapsed();

        let upload = UploadSealer::new(file.clone())?;
        let pieces: Vec<_> = plain.chunks(256 << 10).map(<[u8]>::to_vec).collect();
        let from = Instant::now();
        let writer = upload.part_writer(0)?;
        let mut written = vec![];
        for piece in pieces {
            written.push(writer.seal(piece)?);
        }
        while let Some(more) = Some(writer.rest()?).filter(|more| !more.is_empty()) {
            written.push(more);
        }
        let check = writer.check()?;
        written.into_iter().try_for_each(|piece| check.take(piece))?;
        check.finish()?;
        let in_pieces = from.elapsed();
        for (fastest, took) in fastest.iter_mut().zip([sealed, checked, in_pieces]) {
            *fastest = took.min(*fastest);
        }
    }
    let [sealed, checked, in_pieces] = fastest.map(|took| took.as_micros() as u64);
    Ok(PartTimes { sealed, checked, in_pieces })
}
