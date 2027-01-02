//! Reading a stored file of content suite 4: every chunk is held to a list of hashes, and the list to the root its
//! writer signed, before anything is opened.
//!
//! The list comes with the file's address ([`content_checked`]). Where the server has none, the whole stored file is
//! read through once and its list made of it ([`crate::HashReader`]); the file is opened on a second time through, each chunk
//! held to that list, as the bytes may be others by then. Either way the list ends up in [`Content::hashes`], and
//! every reader of the crate takes it from there: none opens a chunk without it.
//!
//! What the root says of the list, no server and nobody else with the file's key can say in its place, so long as the
//! root is **the one the version's signature was checked with**, never one that only stands in the server's answer. So
//! it comes as a [`JudgedRoot`], which only the judging of that version gives.

use crate::drive::content_root::{CheckedHashes, StoredObject, CHUNK_HASH_BYTES};
use crate::drive::content_v4::SIGNED_CONTENT_SUITE;
use crate::drive::drive::{layout_of, Content, ContentLayout};
use crate::groups::group_verdicts::RecordStatement;
use crate::primitives::error::{changed, input, unknown_suite, CoreResult};
use std::sync::Arc;

/// The root of a stored file in content suite 4, out of the statement its version's signature was checked over. Only the
/// core makes one, while it judges that version's record, or opens the card it was kept on ([`crate::CopyCard`]), so an
/// app can't check a file by a root that no signature was held to.
///
/// **It doesn't say that the root is good.** The verdict beside it does. One comes with a bad signature too, and with one
/// in version 1, which says nothing of the bytes: such a file opens, under the mark its verdict has in any other suite.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct JudgedRoot {
    pub(crate) version_id: String,
    pub(crate) object_id: String,
    pub(crate) root: String,
}

impl JudgedRoot {
    /* Of the statement a record was judged by, and of nothing else. */
    pub(crate) fn of(judged: &RecordStatement) -> Option<Arc<JudgedRoot>> {
        let (RecordStatement::Version { statement, .. }, Some(root)) = (judged, judged.root()) else {
            return None;
        };
        let (version_id, object_id) = (statement.version_id.clone(), statement.object_id.clone());
        Some(Arc::new(JudgedRoot { version_id, object_id, root: root.to_string() }))
    }
}

/// Whether this version of the app reads a stored file of `suite`. Where it doesn't, nothing is known of the file: it
/// is neither damaged nor missing.
///
/// ```
/// assert!(hushos_core::content_suite_known(4));
/// assert!(!hushos_core::content_suite_known(5));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn content_suite_known(suite: u32) -> bool {
    (1..=SIGNED_CONTENT_SUITE).contains(&suite)
}

pub(crate) fn object_of(content: &Content, layout: &ContentLayout) -> CoreResult<StoredObject> {
    if content.suite != SIGNED_CONTENT_SUITE {
        return Err(input("Only content suite 4 has a list of hashes."));
    }
    Ok(StoredObject {
        object_id: content.object_id.clone(),
        content_nonce: content.nonce.clone(),
        object_bytes: layout.ciphertext_size,
    })
}

/// `content` with its list, ready to open: `hashes` are 32 bytes for each chunk, as they came with the file's
/// address. Refused with [`crate::CoreError::Changed`] unless they are this file's, all of them, in order.
///
/// `root` came with the verdict on the version that is opened ([`crate::JudgedRecord`], [`crate::VersionRead`]). One of
/// another file is refused.
///
/// ```
/// use hushos_core::*;
/// let file = b"hello";
/// let content = Content {
///     workspace_id: "11111111-1111-4111-8111-111111111111".into(),
///     object_id: "44444444-4444-4444-8444-444444444444".into(),
///     suite: 4,
///     key: random_bytes(32)?.into(),
///     nonce: random_bytes(16)?,
///     plaintext_size: file.len() as u64,
///     thumbnail_bytes: 0,
///     thumbnail_hash: None,
///     hashes: None,
/// };
/// let stored = signed_chunk_encrypt(content.clone(), 0, file.to_vec())?;
/// // What the writer signed, and what the server keeps beside the file.
/// let object = StoredObject { object_id: content.object_id.clone(), content_nonce: content.nonce.clone(), object_bytes: stored.len() as u64 };
/// let list = chunk_hash(stored.clone());
/// let root = content_root(object, list.clone())?;
/// // Its record, judged. Nobody signed this one, and it opens as one in any suite does.
/// let statement = VersionStatement {
///     workspace_id: content.workspace_id.clone(), node_id: "22222222-2222-4222-8222-222222222222".into(),
///     version_id: "33333333-3333-4333-8333-333333333333".into(), object_id: content.object_id.clone(), content_suite: 4,
/// };
/// let record = ServedRecord {
///     statement: RecordStatement::Version { statement, content_root: Some(root) },
///     key_epoch: None, envelope: b"sealed".to_vec(), signer: None, signature: None, rekey: None,
/// };
/// let keys = TrustedKeys { current: signing_public_key(random_bytes(32)?)?, retired: vec![], seen: false, only_version2: vec![] };
/// let me = RecordReader { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), keys, identities: vec![] };
/// let judged = drive_record_verdicts(me, vec![], vec![record], None).remove(0);
/// let root = judged.root.unwrap();
///
/// assert!(matches!(chunk_decrypt(content.clone(), 0, stored.clone()), Err(CoreError::UnknownSuite(_))));
/// let checked = content_checked(content.clone(), list.clone(), root.clone())?;
/// assert_eq!(chunk_decrypt(checked.clone(), 0, stored.clone())?, file);
///
/// let mut other = stored.clone();
/// other[2] ^= 1;
/// assert!(matches!(chunk_decrypt(checked, 0, other.clone()), Err(CoreError::Changed(_))));
/// assert!(matches!(content_checked(content.clone(), chunk_hash(other), root.clone()), Err(CoreError::Changed(_))));
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn content_checked(content: Content, hashes: Vec<u8>, root: Arc<JudgedRoot>) -> CoreResult<Content> {
    let layout = layout_of(&content)?;
    let object = object_of(&content, &layout)?;
    if !root.object_id.eq_ignore_ascii_case(&content.object_id) {
        return Err(input("This root is another file's."));
    }
    if (hashes.len() / CHUNK_HASH_BYTES) as u64 != layout.chunk_count {
        return Err(changed());
    }
    let hashes = CheckedHashes::new(object, hashes, root.root.clone())?;
    Ok(Content { hashes: Some(Arc::new(hashes)), ..content })
}

/* The list a reader of `content` goes by. Without one, whoever asks doesn't know that there is something to check. */
pub(crate) fn list_of(content: &Content) -> CoreResult<Arc<CheckedHashes>> {
    let hashes = content.hashes.clone().ok_or_else(unknown_suite)?;
    let layout = layout_of(content)?;
    if !hashes.is_of(&object_of(content, &layout)?, layout.chunk_count) {
        return Err(input("This list of hashes is another file's."));
    }
    Ok(hashes)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::primitives::bytes::random;
    use crate::*;

    pub(crate) const VERSION: &str = "33333333-3333-4333-8333-333333333333";

    /* A file in suite 4 as it is stored, with what its writer signed. */
    pub(crate) struct Signed {
        pub(crate) content: Content,
        pub(crate) plain: Vec<u8>,
        pub(crate) parts: Vec<Vec<u8>>,
        pub(crate) list: Vec<u8>,
        pub(crate) root: Arc<JudgedRoot>,
    }

    /* The list and the root of `parts`, as whoever has them signs them. */
    pub(crate) fn listed(content: &Content, parts: &[Vec<u8>]) -> (Vec<u8>, Arc<JudgedRoot>) {
        let list: Vec<u8> = parts.iter().flat_map(|part| chunk_hash(part.clone())).collect();
        let object = StoredObject {
            object_id: content.object_id.clone(),
            content_nonce: content.nonce.clone(),
            object_bytes: parts.iter().map(|part| part.len() as u64).sum(),
        };
        let root = content_root(object, list.clone()).unwrap();
        let (version_id, object_id) = (VERSION.to_string(), content.object_id.clone());
        (list, Arc::new(JudgedRoot { version_id, object_id, root }))
    }

    pub(crate) fn signed(size: u64, thumbnail: u32) -> Signed {
        let mut content = Content {
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            object_id: "44444444-4444-4444-8444-444444444444".into(),
            suite: 4,
            key: random(32).into(),
            nonce: random(16),
            plaintext_size: size,
            thumbnail_bytes: thumbnail,
            thumbnail_hash: None,
            hashes: None,
        };
        let plain = random(size as usize);
        let mut parts: Vec<Vec<u8>> = (0..layout_of(&content).unwrap().chunk_count)
            .map(|index| {
                let start = (index * CHUNK as u64).min(size) as usize;
                let end = start + chunk_length(size, index) as usize;
                signed_chunk_encrypt(content.clone(), index, plain[start..end].to_vec()).unwrap()
            })
            .collect();
        if thumbnail > 0 {
            let sealed = signed_thumbnail_encrypt(content.clone(), vec![7; thumbnail as usize]).unwrap();
            parts.last_mut().unwrap().extend(sealed.sealed);
            content.thumbnail_hash = Some(sealed.hash);
        }
        let (list, root) = listed(&content, &parts);
        Signed { content, plain, parts, list, root }
    }
    pub(crate) const CHUNK: usize = 8 << 20;

    /* What a reader gives out of the stored parts: in one go, or a chunk in pieces. */
    pub(crate) fn whole(content: &Content, parts: &[Vec<u8>]) -> CoreResult<Vec<u8>> {
        let mut out = vec![];
        for (index, part) in parts.iter().enumerate() {
            out.extend(chunk_decrypt(content.clone(), index as u64, part.clone())?);
        }
        Ok(out)
    }

    #[test]
    fn a_file_opens_only_with_the_list_its_writer_signed() {
        let file = signed(CHUNK as u64 + 5000, 500);
        let Signed { content, plain, parts, list, root } = &file;
        let checked = content_checked(content.clone(), list.clone(), root.clone()).unwrap();
        assert!(whole(&checked, parts).unwrap() == *plain);
        assert_eq!(thumbnail_decrypt(content.clone(), parts[1].clone()).unwrap(), vec![7; 500]);

        // Without its check it isn't opened, and isn't called damaged either.
        let blind = Content { thumbnail_hash: None, ..content.clone() };
        for refused in
            [chunk_decrypt(content.clone(), 0, parts[0].clone()), thumbnail_decrypt(blind, parts[1].clone())]
        {
            assert!(matches!(refused, Err(CoreError::UnknownSuite(_))));
        }

        // Another file under the same key, its own list and root in order: whoever has the key can make one.
        let mut other = parts.clone();
        other[0] = signed_chunk_encrypt(content.clone(), 0, vec![1; CHUNK]).unwrap();
        let (other_list, other_root) = listed(content, &other);
        let swapped = [&list[32..], &list[..32]].concat();
        let longer = [&list[..], &[0; 32]].concat();
        for list in [list[..32].to_vec(), list[..63].to_vec(), vec![], swapped, longer, other_list.clone()] {
            let refused = content_checked(content.clone(), list, root.clone());
            assert!(matches!(refused, Err(CoreError::Changed(_))));
        }
        let refused = content_checked(content.clone(), list.clone(), other_root);
        assert!(matches!(refused, Err(CoreError::Changed(_))));
        assert!(matches!(whole(&checked, &other), Err(CoreError::Changed(_))));
        assert!(whole(&Content { hashes: None, ..checked.clone() }, parts).is_err());

        // A root goes with the file its record was judged for, though its server said the same of another.
        let elsewhere = JudgedRoot { object_id: VERSION.into(), ..(**root).clone() };
        assert!(content_checked(content.clone(), list.clone(), elsewhere.into()).is_err());

        // A checked list goes with its own file alone.
        for elsewhere in [
            Content { object_id: "55555555-5555-4555-8555-555555555555".into(), ..checked.clone() },
            Content { nonce: vec![0; 16], ..checked.clone() },
            Content { plaintext_size: 5000, ..checked.clone() },
        ] {
            assert!(list_of(&elsewhere).is_err());
        }
        assert!(content_checked(Content { suite: 3, ..content.clone() }, list.clone(), root.clone()).is_err());
    }

    /* Suite 4 is read, not written: a file sealed the old way under its number would have no list and no signature over it. */
    #[test]
    fn nothing_that_saves_a_file_seals_it_in_suite_4() {
        let Signed { content, plain, .. } = signed(100, 10);
        assert!(chunk_encrypt(content.clone(), 0, plain).is_err());
        assert!(thumbnail_encrypt(content.clone(), vec![7; 10]).is_err());
        assert!(ChunkSealer::new(content.clone(), 0).is_err());
        assert_eq!(content_suite(), 3);

        // Nor is a picture's draft written in it, which would never open again.
        let draft = |suite| {
            let id = || "5f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f".to_string();
            let changes = PictureChanges { operations: vec![], remove_details: false };
            let draft = PictureDraft {
                base_version_id: id(),
                source_version_id: None,
                parent_id: None,
                saved_at: 1,
                content: Content { suite, thumbnail_bytes: 0, ..content.clone() },
                photo: "a.jpg".into(),
                apart: false,
                changes: changes.clone(),
                saved: changes,
                known: vec![],
            };
            picture_draft_seal(random(32), id(), content.workspace_id.clone(), id(), draft)
        };
        assert!(draft(3).is_ok());
        assert!(draft(4).is_err());
    }
}
