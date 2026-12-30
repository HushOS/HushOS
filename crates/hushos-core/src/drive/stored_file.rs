//! Which of two records of one file version is the stored file's, by opening
//! some of the file: what [`crate::ReplacedAsk`] asks where a signature
//! doesn't say. Only bytes that open decide, so a wrong answer from the store
//! can make neither right, never the wrong one.
//!
//! The twin of `whichOpens` in `packages/crypto/src/drive/stored-file.ts`.
//! The thumbnail at the file's end is asked first, a window of 64 KiB: it is
//! sealed under a key derived from the content key, for this file. It says
//! nothing of the file's size, so where both records have one content key, and
//! wherever there is no thumbnail or it doesn't open, the last chunk is asked:
//! every chunk is bound to the size as well as the key, and the last is the
//! shortest.
//!
//! In content suite 4 the thumbnail is held to the hash in the record that is
//! asked about, and the last chunk to its tag alone: the file's list hangs on a
//! root that only one of the two records may have signed. So the answer says
//! which record the file goes by, never that the file is whole or whose it is.
//!
//! The app reads the store, so the proof goes a step at a time: a range to
//! fetch, then what came of it.

use crate::drive::content_v4::{unlisted_chunk_open, SIGNED_CONTENT_SUITE};
use crate::drive::drive::{
    chunk_decrypt, chunk_range, content_layout, thumbnail_decrypt, thumbnail_range, ByteRange, Content,
    ContentKey,
};
use crate::drive::replaced::ReplacedFile;
use zeroize::Zeroizing;

/// The next step of a proof.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum FileStep {
    /// These bytes of the stored file, and then the answer.
    Read {
        range: ByteRange,
    },
    Settled {
        file: ReplacedFile,
    },
}

/// The stored file of a version, as every record of it names it.
pub(crate) struct StoredFile {
    pub(crate) workspace_id: String,
    pub(crate) object_id: String,
    pub(crate) suite: u32,
    pub(crate) nonce: Vec<u8>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    Thumbnail,
    LastChunk,
}
/* One question to the store: whether a record opens a part of the file. */
#[derive(Clone, Copy, PartialEq, Eq)]
struct Try {
    kept: bool,
    part: Part,
}

pub(crate) struct FileProof {
    /* None where the version's own record doesn't open: then it is the kept one or neither. */
    present: Option<Content>,
    kept: Content,
    tried: Vec<(Try, bool)>,
}

impl FileProof {
    pub(crate) fn new(file: &StoredFile, present: Option<ContentKey>, kept: ContentKey) -> FileProof {
        let of = |record: ContentKey| Content {
            workspace_id: file.workspace_id.clone(),
            object_id: file.object_id.clone(),
            suite: file.suite,
            key: record.key,
            nonce: file.nonce.clone(),
            plaintext_size: record.plaintext_size,
            thumbnail_bytes: record.thumbnail_bytes,
            thumbnail_hash: record.thumbnail_hash,
            hashes: None,
        };
        FileProof { present: present.map(of), kept: of(kept), tried: vec![] }
    }

    fn record(&self, kept: bool) -> Option<&Content> {
        if kept {
            Some(&self.kept)
        } else {
            self.present.as_ref()
        }
    }

    fn range(&self, asked: Try) -> Option<ByteRange> {
        let Content { suite, plaintext_size, thumbnail_bytes, .. } = self.record(asked.kept)?;
        match asked.part {
            Part::Thumbnail => thumbnail_range(*suite, *plaintext_size, *thumbnail_bytes).ok(),
            Part::LastChunk => {
                let count = content_layout(*suite, *plaintext_size, *thumbnail_bytes).ok()?.chunk_count;
                chunk_range(*suite, *plaintext_size, *thumbnail_bytes, count - 1).ok()
            }
        }
    }

    /* Whether it opens, or, as the error, the question to ask first. One the record has no range for doesn't. */
    fn opens(&self, kept: bool, part: Part) -> Result<bool, Try> {
        let asked = Try { kept, part };
        match self.tried.iter().find(|(tried, _)| *tried == asked) {
            Some((_, opened)) => Ok(*opened),
            None if self.range(asked).is_none() => Ok(false),
            None => Err(asked),
        }
    }

    fn has_thumbnail(&self, kept: bool) -> bool {
        self.record(kept).is_some_and(|record| record.thumbnail_bytes > 0)
    }

    /*
     * In suite 4 a chunk is sealed with the file's size but not with its thumbnail's: unless the padding differs, it
     * opens with either of two records that agree but for that, and says of neither that it is the file's.
     */
    fn thumbnails_differ(&self) -> bool {
        let of = |record: &Content| (record.thumbnail_bytes, record.thumbnail_hash.clone());
        self.present.as_ref().is_some_and(|present| {
            present.suite == SIGNED_CONTENT_SUITE
                && present.plaintext_size == self.kept.plaintext_size
                && of(present) != of(&self.kept)
        })
    }

    fn settle(&self) -> Result<ReplacedFile, Try> {
        let same_key = self.present.as_ref().is_some_and(|present| *present.key == *self.kept.key);
        if same_key && self.thumbnails_differ() {
            for (kept, file) in [(false, ReplacedFile::Present), (true, ReplacedFile::Kept)] {
                if self.has_thumbnail(kept) && self.opens(kept, Part::Thumbnail)? {
                    return Ok(file);
                }
            }
            if self.opens(false, Part::LastChunk)? && self.opens(true, Part::LastChunk)? {
                return Ok(ReplacedFile::Unreachable);
            }
        } else if same_key {
            // They differ in the sizes alone.
            for (kept, file) in [(false, ReplacedFile::Present), (true, ReplacedFile::Kept)] {
                if self.opens(kept, Part::LastChunk)?
                    && (!self.has_thumbnail(kept) || self.opens(kept, Part::Thumbnail)?)
                {
                    return Ok(file);
                }
            }
        } else {
            for (kept, file) in [(false, ReplacedFile::Present), (true, ReplacedFile::Kept)] {
                if self.has_thumbnail(kept) && self.opens(kept, Part::Thumbnail)? {
                    return Ok(file);
                }
            }
        }
        for (kept, file) in [(false, ReplacedFile::Present), (true, ReplacedFile::Kept)] {
            if self.opens(kept, Part::LastChunk)? {
                return Ok(file);
            }
        }
        Ok(ReplacedFile::Neither)
    }

    pub(crate) fn step(&self) -> FileStep {
        match self.settle() {
            Ok(file) => FileStep::Settled { file },
            Err(asked) => FileStep::Read { range: self.range(asked).expect("asked only with a range") },
        }
    }

    /* What the store answered to the last step: none where the file has no bytes there. */
    pub(crate) fn answered(&mut self, bytes: Option<Vec<u8>>) -> FileStep {
        if let Err(asked) = self.settle() {
            let record = self.record(asked.kept).expect("asked of a record").clone();
            let opened = bytes.and_then(|bytes| match asked.part {
                Part::Thumbnail => thumbnail_decrypt(record, bytes).ok(),
                Part::LastChunk => {
                    let Content { suite, plaintext_size, thumbnail_bytes, .. } = record;
                    let count = content_layout(suite, plaintext_size, thumbnail_bytes).ok()?.chunk_count;
                    if suite == SIGNED_CONTENT_SUITE {
                        return unlisted_chunk_open(&record, count - 1, &bytes).ok();
                    }
                    chunk_decrypt(record, count - 1, bytes).ok()
                }
            });
            self.tried.push((asked, opened.map(Zeroizing::new).is_some()));
        }
        self.step()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::bytes::random;
    use crate::{chunk_encrypt, chunk_length, thumbnail_encrypt};

    const CHUNK: u64 = 8 * 1024 * 1024;

    struct Stored {
        file: StoredFile,
        record: ContentKey,
        bytes: Vec<u8>,
    }
    fn stored(plaintext_size: u64, thumbnail_bytes: u32, suite: u32) -> Stored {
        let file = StoredFile {
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            object_id: "66666666-6666-4666-8666-666666666666".into(),
            suite,
            nonce: random(16),
        };
        let record =
            ContentKey { key: random(32).into(), plaintext_size, thumbnail_bytes, thumbnail_hash: None };
        let content = FileProof::new(&file, None, record.clone()).kept.clone();
        let mut bytes = vec![];
        for index in 0..content_layout(suite, plaintext_size, thumbnail_bytes).unwrap().chunk_count {
            let length = chunk_length(plaintext_size, index);
            bytes.extend(chunk_encrypt(content.clone(), index, vec![0; length as usize]).unwrap());
        }
        if thumbnail_bytes > 0 {
            bytes.extend(thumbnail_encrypt(content, vec![0; thumbnail_bytes as usize]).unwrap());
        }
        Stored { file, record, bytes }
    }
    impl Stored {
        /* The answer, and how many bytes each read of the store took. */
        fn asked(&self, present: Option<&ContentKey>, kept: &ContentKey) -> (ReplacedFile, Vec<usize>) {
            let mut proof = FileProof::new(&self.file, present.cloned(), kept.clone());
            let mut reads = vec![];
            let mut step = proof.step();
            loop {
                match step {
                    FileStep::Settled { file } => return (file, reads),
                    FileStep::Read { range } => {
                        assert!(reads.len() < 4, "every question once");
                        let end = self.bytes.len().min(range.end as usize + 1);
                        let some = self.bytes.get(range.start as usize..end).filter(|some| !some.is_empty());
                        reads.push(some.map_or(0, <[u8]>::len));
                        step = proof.answered(some.map(<[u8]>::to_vec));
                    }
                }
            }
        }
        fn is(&self, present: Option<&ContentKey>, kept: &ContentKey) -> ReplacedFile {
            self.asked(present, kept).0
        }
    }
    fn other(record: &ContentKey) -> ContentKey {
        ContentKey { key: random(32).into(), ..record.clone() }
    }

    #[test]
    fn the_record_whose_key_opens_the_file_is_the_file_s_whichever_that_is() {
        for (size, thumbnail, suite) in
            [(300_000, 20_000, 3), (300_000, 0, 3), (0, 0, 3), (CHUNK + 5_000, 0, 3)]
        {
            let stored = stored(size, thumbnail, suite);
            let own = &stored.record;
            assert_eq!(stored.is(Some(own), &other(own)), ReplacedFile::Present, "{size}");
            assert_eq!(stored.is(Some(&other(own)), own), ReplacedFile::Kept, "{size}");
            assert_eq!(stored.is(None, own), ReplacedFile::Kept, "{size}");
            assert_eq!(stored.is(Some(&other(own)), &other(own)), ReplacedFile::Neither, "{size}");
            assert_eq!(stored.is(None, &other(own)), ReplacedFile::Neither, "{size}");
        }
    }

    #[test]
    fn of_one_key_and_two_sizes_it_is_the_one_the_file_was_stored_with() {
        // Within one step of the padding, so that the stored length can't say.
        let stored = stored(300_000, 20_000, 3);
        let own = &stored.record;
        for wrong in [
            ContentKey { plaintext_size: 300_001, ..own.clone() },
            ContentKey { plaintext_size: 40 * CHUNK, ..own.clone() },
            ContentKey { thumbnail_bytes: 20_001, ..own.clone() },
        ] {
            assert_eq!(stored.is(Some(&wrong), own), ReplacedFile::Kept);
            assert_eq!(stored.is(Some(own), &wrong), ReplacedFile::Present);
        }
    }

    #[test]
    fn in_suite_4_a_record_is_told_by_its_key_its_size_and_its_thumbnails_hash() {
        let signed = crate::drive::content_reading::tests::signed(300_000, 500);
        let content = signed.content;
        let file = StoredFile {
            workspace_id: content.workspace_id,
            object_id: content.object_id,
            suite: 4,
            nonce: content.nonce,
        };
        let own = ContentKey {
            key: content.key,
            plaintext_size: 300_000,
            thumbnail_bytes: 500,
            thumbnail_hash: content.thumbnail_hash,
        };
        let mut stored = Stored { file, record: own.clone(), bytes: signed.parts.concat() };
        let unhashed = ContentKey { thumbnail_bytes: 0, thumbnail_hash: None, ..own.clone() };
        let hashed = ContentKey { thumbnail_hash: Some(vec![0; 32]), ..own.clone() };
        for wrong in [
            other(&own),
            ContentKey { plaintext_size: 300_001, ..own.clone() },
            unhashed.clone(),
            hashed.clone(),
        ] {
            assert_eq!(stored.is(Some(&wrong), &own), ReplacedFile::Kept);
            assert_eq!(stored.is(Some(&own), &wrong), ReplacedFile::Present);
        }
        assert_eq!(stored.is(None, &other(&own)), ReplacedFile::Neither);

        // The thumbnail can't be read: the chunk opens with both, so it isn't said whose the file is.
        *stored.bytes.last_mut().unwrap() ^= 1;
        assert_eq!(stored.is(Some(&hashed), &own), ReplacedFile::Unreachable);
        assert_eq!(stored.is(Some(&own), &hashed), ReplacedFile::Unreachable);
        // One whose padding would be another's is told by the chunk.
        assert_eq!(stored.is(Some(&unhashed), &own), ReplacedFile::Kept);
        assert_eq!(stored.is(Some(&own), &unhashed), ReplacedFile::Present);
        assert_eq!(stored.is(Some(&own), &own), ReplacedFile::Present);
    }

    #[test]
    fn a_thumbnail_is_enough_and_a_damaged_one_does_not_make_the_file_s_key_wrong() {
        let mut long = stored(5_000_000, 20_000, 3);
        let own = long.record.clone();
        let (file, reads) = long.asked(None, &own);
        assert_eq!((file, reads.len()), (ReplacedFile::Kept, 1));
        assert!(reads[0] <= 64 * 1024 + 16);
        // The version's own record is asked first: where it is right, the kept one costs nothing.
        let (file, reads) = long.asked(Some(&own), &other(&own));
        assert_eq!((file, reads.len()), (ReplacedFile::Present, 1));
        *long.bytes.last_mut().unwrap() ^= 1;
        assert_eq!(long.is(None, &own), ReplacedFile::Kept);
    }
}
