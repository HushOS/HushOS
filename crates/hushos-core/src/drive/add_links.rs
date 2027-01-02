//! Links that let people add files, as their maker's device uses them: making and changing one, its
//! address, its title, and opening what was sent through it. The formats are [`add_files`](super::add_files)'s;
//! this is what `packages/crypto/src/drive/session-add-links.ts` does in the web's worker, so that no app
//! puts the pieces together by itself. Nothing here holds a key between two calls.
//!
//! In a family's folder what opens the files is the folder's too, in a sealed list that any member's device
//! reads (`add_links_document.rs`). It is opened and written here alone; an app is given what it says of the
//! links, never a key out of it.

use crate::drive::add_files::{
    add_files_box_seal, add_files_keys, add_files_pass, add_files_pin, add_files_secret, drop_open,
    link_title_open, link_title_seal, maker_record_open, maker_record_seal, records_seed, sent_file_ids,
    sent_suite_known, AddFilesContext, AddFilesKeys, DropContext, DropDetails, DropFile, FamilyKey, LinkSeed,
    MakerContext, MakerRecord, SealedDrop,
};
use crate::drive::add_links_document::{
    add_link, prune_links, read_add_links, tidy_links, write_add_links, AddLinkEntry, AddLinks, ReadAddLinks,
};
use crate::drive::drive::{
    content_layout, metadata_open, node_open_checked, ContentKey, MetadataContext, NodeKeyContext,
    CONTENT_SUITE, ENVELOPE_SUITE,
};
use crate::drive::links::{
    check_link_password, link_key, link_password_key, LINK_SALT_BYTES, LINK_SECRET_BYTES, LINK_TOKEN_BYTES,
};
use crate::drive::past::VersionToRead;
use crate::primitives::bytes::{decode, encode, random, KEY_BYTES};
use crate::primitives::error::{input, unknown_suite, CoreError, CoreResult};
use crate::primitives::ids::NewId;
use crate::AreaLedger;
use sha2::{Digest as _, Sha256};
use zeroize::Zeroizing;

/// One's own link, as the server gives it to its maker.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MyAddLink {
    pub user_id: String,
    pub workspace_id: String,
    pub node_id: String,
    pub link_id: String,
    pub generation: u64,
    /// `maker.record`, in base64url.
    pub record: String,
}

/// Everything a password goes into, as the server takes it (`seal`), in base64url.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AddLinkSeal {
    pub salt: String,
    /// `box` on the wire, which Rust keeps for itself.
    pub key_box: String,
    pub title: String,
    pub maker_record: String,
    pub pass_hash: String,
    pub has_password: bool,
}

/// A new link: what the server is sent, and the secret, which it never is.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MadeAddLink {
    pub seal: AddLinkSeal,
    pub token: String,
    pub secret: String,
    /// The folder's list with the link in it, where one was given.
    pub links: Option<AddLinksWrite>,
}

/// A family folder's list of its links that opened here, at its version.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LinksRead {
    pub workspace_id: String,
    pub version: u64,
}

/// A family folder's list of its links, as the server has it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AddLinksAt {
    pub workspace_id: String,
    /// None where there is none yet.
    pub row: Option<AddLinksRow>,
    /// The highest version of it this device ever read, 0 before the first. The core keeps what it reads
    /// itself too, and refuses an older one: an entry taken out since would be there again.
    pub seen: u64,
}

#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AddLinksRow {
    pub version: u64,
    pub workspace_key_version: u64,
    /// In base64url.
    pub envelope: String,
}

/// The next list, to be stored over version `over` alone. Where another device was first the change is asked
/// for again on its list: what was made on an older one is never stored, nor put together with it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AddLinksWrite {
    pub over: u64,
    pub envelope: String,
    pub workspace_key_version: u64,
}

/// The list a new link goes into: without the links in `gone`. `new_address`: this one takes the place of
/// another, which counts towards no limit but the room.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct NewLinkIn {
    pub at: AddLinksAt,
    pub gone: Vec<String>,
    pub new_address: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum AddLinksState {
    /// There is none yet.
    Absent,
    Here,
    /// It opens nothing for anybody, and the next write replaces it.
    Unreadable,
    /// A newer app's, which this one leaves alone.
    Later,
}

/// Which links a family folder's list has, and on which folder each.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AddLinksListed {
    pub state: AddLinksState,
    /// The highest version read here, for this device to keep.
    pub seen: u64,
    pub links: Vec<LinkPlace>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LinkPlace {
    pub link_id: String,
    pub node_id: String,
}

/// A file that waits, as the server lists it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SentFile {
    /// Its `id`, the drop's.
    pub id: String,
    pub object_id: String,
    pub key_envelope: String,
    pub body: String,
    pub content_suite: u32,
    pub chunk_count: u64,
    pub ciphertext_size: u64,
}

/// What became of one that waits.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum OpenedSentFile {
    /// Its sizes are the object's as far as the server lists it. Only its last chunk, opened, proves them.
    /// `node` and `version` are the ids it has in the drive, whoever takes it in.
    Opened { content: ContentKey, details: DropDetails, node: NewId, version: NewId },
    /// Only a later version of the app can open it, which says nothing of the file: never deleted by itself, and never
    /// closed as taken in.
    UnknownSuite,
    /// It is no file its link's page sent, or it is damaged.
    Damaged,
}

/// A file this device made of what was sent, or another one did: the ids it has in the drive, and what was sent.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct TakenFile {
    pub workspace_id: String,
    pub node_id: String,
    pub version_id: String,
    pub object_id: String,
    pub content: ContentKey,
    /// What this device called it, where it was this one: compared while nobody has renamed it since.
    pub name: Option<String>,
}

/// Its row as the server has it now, envelopes in base64url as served. `version` is the one the file was made
/// with, its current one or an earlier one, which may be under a past key of the file.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct TakenRow {
    pub node_id: String,
    pub parent_id: String,
    pub parent_key_epoch: u64,
    pub key_epoch: u64,
    pub envelope_suite: u32,
    pub key_envelope: String,
    pub metadata_version: u64,
    pub metadata_envelope: String,
    pub metadata_unopened: bool,
    pub version: Option<VersionToRead>,
}

/// What a file read back is, against what was sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ReadBack {
    /// Any device with the folder's key opens what was sent. Only for this is what was sent let go of.
    Same,
    /// It opens, as something else.
    Other,
    /// It opens for nobody.
    Shut,
    /// This device can't tell: **nothing was found out about the file**, which is neither closed nor sealed anew.
    Unknown,
}

struct Own {
    ctx: AddFilesContext,
    record: MakerRecord,
    keys: AddFilesKeys,
    secret: Zeroizing<Vec<u8>>,
}

fn own(link: &MyAddLink, settings_key: Vec<u8>) -> CoreResult<Own> {
    let settings_key = Zeroizing::new(settings_key);
    let sealed = decode("link record", &link.record, None)?;
    let record = maker_record_open(maker(link, link.generation), settings_key.to_vec(), sealed)?;
    let keys = add_files_keys(record.seed.to_vec(), link.link_id.clone())?;
    let ctx = AddFilesContext { workspace_id: link.workspace_id.clone(), link_id: link.link_id.clone() };
    owned(ctx, record, keys)
}

fn owned(ctx: AddFilesContext, record: MakerRecord, keys: AddFilesKeys) -> CoreResult<Own> {
    let (blind, pin) = (record.blind.to_vec(), record.pin.clone());
    let secret = Zeroizing::new(add_files_secret(ctx.clone(), blind, pin, keys.public_keys.clone())?);
    Ok(Own { ctx, record, keys, secret })
}

fn maker(link: &MyAddLink, generation: u64) -> MakerContext {
    MakerContext {
        user_id: link.user_id.clone(),
        workspace_id: link.workspace_id.clone(),
        node_id: link.node_id.clone(),
        link_id: link.link_id.clone(),
        generation,
    }
}

/* A link's box, title and record under a password. */
fn seal_all(
    own: &Own,
    maker: MakerContext,
    settings_key: Vec<u8>,
    password: Option<String>,
    title: String,
) -> CoreResult<AddLinkSeal> {
    check_link_password(&password)?;
    let has_password = password.is_some();
    let salt = random(LINK_SALT_BYTES);
    let from_password = Zeroizing::new(link_password_key(password, salt.clone())?);
    let key = link_key(&own.secret, &from_password)?.to_vec();
    let pass = Zeroizing::new(add_files_pass(key.clone(), own.ctx.link_id.clone())?);
    let record = MakerRecord { from_password: from_password.to_vec().into(), ..own.record.clone() };
    Ok(AddLinkSeal {
        salt: encode(&salt),
        key_box: encode(&add_files_box_seal(
            own.ctx.clone(),
            key.clone(),
            own.record.blind.to_vec(),
            own.record.pin.clone(),
            own.keys.public_keys.clone(),
        )?),
        title: encode(&link_title_seal(own.ctx.clone(), key, title)?),
        maker_record: encode(&maker_record_seal(maker, settings_key, record)?),
        pass_hash: encode(&Sha256::digest(pass.as_slice())),
        has_password,
    })
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// A new link to the folder `node_id`, in this account's own drive (once
    /// [`open_personal_workspace`](AreaLedger::open_personal_workspace) had it) or a family folder that is
    /// open here: the ledger says whose it is, and its address names that. `link_id` is a minted id of the
    /// workspace; `title` may be empty. `links`: the family folder's list, to be stored with the link.
    ///
    /// ```
    /// use hushos_core::*;
    /// let id = |n: u8| format!("{n:08}-2222-4222-8222-222222222222");
    /// let ledger = AreaLedger::new();
    /// ledger.open_personal_workspace(id(2), 1, random_bytes(32)?)?;
    /// let key = random_bytes(32)?;
    /// let title = "Photos from Friday".to_string();
    /// let made = ledger.add_link_create(id(1), id(2), id(3), id(4), key.clone(), None, title.clone(), None)?;
    /// let link = MyAddLink { user_id: id(1), workspace_id: id(2), node_id: id(3), link_id: id(4), generation: 1, record: made.seal.maker_record };
    /// let url = add_link_url(link.clone(), key.clone(), "https://hushos.com".into())?;
    /// assert_eq!(url, format!("https://hushos.com/add/{}#{}", made.token, made.secret));
    /// assert_eq!(add_link_title(link, key.clone(), made.seal.title)?, title);
    /// // A folder this session doesn't know is nobody's yet.
    /// assert!(ledger.add_link_create(id(1), id(5), id(3), id(4), key, None, title, None).is_err());
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    #[allow(clippy::too_many_arguments)]
    pub fn add_link_create(
        &self,
        user_id: String,
        workspace_id: String,
        node_id: String,
        link_id: String,
        settings_key: Vec<u8>,
        password: Option<String>,
        title: String,
        links: Option<NewLinkIn>,
    ) -> CoreResult<MadeAddLink> {
        let settings_key = Zeroizing::new(settings_key);
        let family = self.links_family(&workspace_id)?.map(|chain| FamilyKey {
            group_id: chain.group_id.clone(),
            group_key_version: chain.group_key_version,
            group_key_digest: chain.group_key_digest.clone(),
        });
        let ctx = AddFilesContext { workspace_id: workspace_id.clone(), link_id: link_id.clone() };
        let record = MakerRecord {
            seed: random(KEY_BYTES).into(),
            blind: random(KEY_BYTES).into(),
            token: random(LINK_TOKEN_BYTES).into(),
            from_password: vec![0; KEY_BYTES].into(),
            pin: add_files_pin(link_id.clone(), family)?,
        };
        let keys = add_files_keys(record.seed.to_vec(), link_id.clone())?;
        let own = owned(ctx, record, keys)?;
        let maker = MakerContext {
            user_id,
            workspace_id: workspace_id.clone(),
            node_id: node_id.clone(),
            link_id,
            generation: 1,
        };
        let seal = seal_all(&own, maker, settings_key.to_vec(), password, title)?;
        let links = match links {
            None => None,
            Some(NewLinkIn { at, .. }) if at.workspace_id != workspace_id => {
                return Err(input("This list belongs to another folder."))
            }
            Some(NewLinkIn { at, gone, new_address }) => self.links_changed(&at, |links| {
                let MakerRecord { seed, blind, token, pin, .. } = own.record.clone();
                let entry = AddLinkEntry {
                    node_id: node_id.to_lowercase(),
                    link: LinkSeed { seed, blind, token, pin },
                };
                prune_links(links, &gone);
                add_link(links, own.ctx.link_id.to_lowercase(), entry, new_address)
            })?,
        };
        Ok(MadeAddLink { seal, token: encode(&own.record.token), secret: encode(&own.secret), links })
    }

    /// What a family folder's list says, without any of its keys.
    pub fn add_links_read(&self, at: AddLinksAt) -> CoreResult<AddLinksListed> {
        let (state, links) = self.links_read(&at)?;
        let seen = self.links_seen(&at.workspace_id, 0);
        let links =
            links.into_iter().map(|(link_id, entry)| LinkPlace { link_id, node_id: entry.node_id }).collect();
        Ok(AddLinksListed { state, seen, links })
    }

    /// Leaves out the links in `gone`, and puts back what this account's records (`own`) say of links that
    /// are missing or aren't what they were. A record that doesn't open here changes nothing. None where
    /// nothing changes; `settings_key` is read for `own` alone.
    pub fn add_links_write(
        &self,
        at: AddLinksAt,
        gone: Vec<String>,
        own: Vec<MyAddLink>,
        settings_key: Vec<u8>,
    ) -> CoreResult<Option<AddLinksWrite>> {
        let settings_key = Zeroizing::new(settings_key);
        let here = at.workspace_id.to_lowercase();
        self.links_changed(&at, |links| {
            let own = own.iter().filter(|link| link.workspace_id.to_lowercase() == here);
            let back = own.filter_map(|link| {
                let entry = AddLinkEntry {
                    node_id: link.node_id.to_lowercase(),
                    link: seed_of(link, &settings_key).ok()?,
                };
                Some((link.link_id.to_lowercase(), entry))
            });
            tidy_links(links, &gone, back.collect());
            Ok(())
        })
    }

    /// The whole address of any link in a family folder's list, for whoever may give it out.
    pub fn add_link_address(
        &self,
        at: AddLinksAt,
        link_id: String,
        node_id: String,
        origin: String,
    ) -> CoreResult<String> {
        let LinkSeed { seed, blind, token, pin } = self.link_at(&at, &link_id, &node_id)?;
        // From before there were pins: its address is of a form that no page opens any more.
        if pin.iter().all(|byte| *byte == 0) {
            return Err(input(NOT_IN_LIST));
        }
        let keys = add_files_keys(seed.to_vec(), link_id.clone())?;
        let ctx = AddFilesContext { workspace_id: at.workspace_id, link_id };
        let secret = Zeroizing::new(add_files_secret(ctx, blind.to_vec(), pin, keys.public_keys.clone())?);
        add_page_url(origin, encode(&token), encode(&secret))
    }

    /// What was sent through one link of a family folder, opened with the folder's list rather than its
    /// maker's record ([`sent_files_open`]): only as a link on the folder the server says it is on.
    pub fn family_files_open(
        &self,
        at: AddLinksAt,
        link_id: String,
        node_id: String,
        files: Vec<SentFile>,
    ) -> CoreResult<Vec<OpenedSentFile>> {
        let link = self.link_at(&at, &link_id, &node_id)?;
        files_open(AddFilesContext { workspace_id: at.workspace_id, link_id }, &link.seed, files)
    }

    /// The folders' lists of their links read since the unlock, each at the highest version that opened: for
    /// the app to keep ([`AddLinksAt::seen`]) after every call that may have read one, one that failed too.
    pub fn links_read_here(&self) -> Vec<LinksRead> {
        let read = self.all_links_seen().into_iter().filter(|(_, version)| *version > 0);
        read.map(|(workspace_id, version)| LinksRead { workspace_id, version }).collect()
    }

    /// Holds a file as the server has it now against what was sent, as any member's device gets it: opened
    /// with its folder's key, never with a key held here for the file, and nothing of it is kept. Who signed
    /// the row isn't judged, so a form of signature this app doesn't know changes no answer.
    pub fn read_back(&self, sent: TakenFile, row: TakenRow) -> ReadBack {
        self.read_back_as(&sent, &row).unwrap_or_else(|error| match error {
            CoreError::UnknownSuite(_) => ReadBack::Unknown,
            _ => ReadBack::Shut,
        })
    }
}

const OLDER_LINKS: &str = "The server answered with an older list of links. Try again.";
const NOT_IN_LIST: &str = "This link’s keys aren’t in the family’s folder.";
/// What a list of a newer app's is answered with, by whatever would write it.
pub(crate) const LINKS_LATER: &str = "Update HushOS to use this folder’s links.";

impl AreaLedger {
    fn links_read(&self, at: &AddLinksAt) -> CoreResult<(AddLinksState, AddLinks)> {
        let AddLinksAt { workspace_id, row, seen } = at;
        if self.links_family(workspace_id)?.is_none() {
            return Err(input("Only a family’s folder keeps its links’ keys."));
        }
        let version = row.as_ref().map_or(0, |row| row.version);
        // What the app kept from before this session counts here too, for a key change as well.
        if version < self.links_seen(workspace_id, *seen) {
            return Err(input(OLDER_LINKS));
        }
        let Some(row) = row else { return Ok((AddLinksState::Absent, AddLinks::new())) };
        let sealed = decode("links", &row.envelope, None).unwrap_or_default();
        let text = self.open_links(workspace_id, version, row.workspace_key_version, &sealed)?;
        let Some(text) = text else { return Ok((AddLinksState::Unreadable, AddLinks::new())) };
        // Only what a member sealed for that version says that there is one; another call may have read a
        // newer one meanwhile.
        if version < self.links_seen(workspace_id, version) {
            return Err(input(OLDER_LINKS));
        }
        Ok(match read_add_links(&text) {
            ReadAddLinks::Here(links) => (AddLinksState::Here, links),
            ReadAddLinks::Later => (AddLinksState::Later, AddLinks::new()),
            ReadAddLinks::Unreadable => (AddLinksState::Unreadable, AddLinks::new()),
        })
    }

    /* The list with a change made to it, sealed for the next version. None where nothing changes. */
    fn links_changed(
        &self,
        at: &AddLinksAt,
        change: impl FnOnce(&mut AddLinks) -> CoreResult<()>,
    ) -> CoreResult<Option<AddLinksWrite>> {
        let (state, links) = self.links_read(at)?;
        if state == AddLinksState::Later {
            return Err(input(LINKS_LATER));
        }
        let mut next = links.clone();
        change(&mut next)?;
        if next == links {
            return Ok(None);
        }
        let over = at.row.as_ref().map_or(0, |row| row.version);
        let version = over.checked_add(1).ok_or_else(|| input("Invalid document version."))?;
        let sealed = self.seal_links(&at.workspace_id, version, &write_add_links(&next))?;
        Ok(Some(AddLinksWrite {
            over,
            envelope: encode(&sealed.envelope),
            workspace_key_version: sealed.key_version,
        }))
    }

    /* An error is a row that doesn't open though this device has what opens it. */
    fn read_back_as(&self, sent: &TakenFile, row: &TakenRow) -> CoreResult<ReadBack> {
        let TakenFile { workspace_id, node_id, version_id, object_id, content, name } = sent;
        let asked = |read: &&VersionToRead| {
            (&read.workspace_id, &read.node_id, &read.version.version_id)
                == (workspace_id, node_id, version_id)
        };
        let Some(read) = row.version.as_ref().filter(asked).filter(|_| row.node_id == *node_id) else {
            return Ok(ReadBack::Unknown);
        };
        let version = &read.version;
        // A later app's. What was sent is stored in `CONTENT_SUITE` as long as `sent_files_open` opens no other.
        if row.envelope_suite != ENVELOPE_SUITE || version.content_suite > CONTENT_SUITE {
            return Ok(ReadBack::Unknown);
        }
        let Some(parent) = self.folder_key_at(workspace_id, &row.parent_id, row.parent_key_epoch) else {
            return Ok(ReadBack::Unknown);
        };
        if version.object_id != *object_id {
            return Ok(ReadBack::Other);
        }
        if row.metadata_unopened {
            return Ok(ReadBack::Shut);
        }
        let under = NodeKeyContext {
            workspace_id: workspace_id.clone(),
            node_id: node_id.clone(),
            parent_id: row.parent_id.clone(),
            parent_key_epoch: row.parent_key_epoch,
            key_epoch: row.key_epoch,
        };
        let sealed = decode("node key", &row.key_envelope, None)?;
        let key = Zeroizing::new(node_open_checked(&under, &parent, &sealed)?);
        let named = MetadataContext {
            workspace_id: workspace_id.clone(),
            node_id: node_id.clone(),
            metadata_version: row.metadata_version,
        };
        let metadata = metadata_open(named, key.to_vec(), decode("name", &row.metadata_envelope, None)?)?;
        let opened = match read.open(&key) {
            // Under a past key that whoever changed the file's keys didn't have, which a device that does may put
            // there; or one whose entry is for another key of the file than this row's, read before or after it.
            Err(_)
                if read
                    .past_key
                    .as_ref()
                    .is_some_and(|past| past.key_envelope.is_none() || past.key_epoch != row.key_epoch) =>
            {
                return Ok(ReadBack::Unknown);
            }
            opened => opened?,
        };
        let named_so = row.metadata_version != 1 || name.as_ref().is_none_or(|name| *name == metadata.name);
        let same = version.content_suite == CONTENT_SUITE
            && opened.key == content.key
            && opened.plaintext_size == content.plaintext_size
            && opened.thumbnail_bytes == content.thumbnail_bytes
            && named_so;
        Ok(if same { ReadBack::Same } else { ReadBack::Other })
    }

    /* The folder is the server's word until the entry says the same. */
    fn link_at(&self, at: &AddLinksAt, link_id: &str, node_id: &str) -> CoreResult<LinkSeed> {
        let (_, mut links) = self.links_read(at)?;
        links
            .remove(&link_id.to_lowercase())
            .filter(|entry| entry.node_id == node_id.to_lowercase())
            .map(|entry| entry.link)
            .ok_or_else(|| input(NOT_IN_LIST))
    }
}

/* What this account's record says of what was sent, also one from before there were pins. */
fn seed_of(link: &MyAddLink, settings_key: &[u8]) -> CoreResult<LinkSeed> {
    let sealed = decode("link record", &link.record, None)?;
    records_seed(maker(link, link.generation), settings_key.to_vec(), sealed)
}

/// The whole address of one's own link. Not `/s/`: released apps open every address there themselves.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn add_link_url(link: MyAddLink, settings_key: Vec<u8>, origin: String) -> CoreResult<String> {
    let own = own(&link, settings_key)?;
    add_page_url(origin, encode(&own.record.token), encode(&own.secret))
}

/// The address of a link just made, from [`add_link_create`](AreaLedger::add_link_create).
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn add_page_url(origin: String, token: String, secret: String) -> CoreResult<String> {
    decode("token", &token, Some(LINK_TOKEN_BYTES))?;
    decode("secret", &secret, Some(LINK_SECRET_BYTES))?;
    Ok(format!("{}/add/{token}#{secret}", origin.trim_end_matches('/')))
}

/// The title of one's own link, `''` for none and for one that doesn't open: the link is there all the
/// same. `Sealed` where the link's record doesn't open here.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn add_link_title(link: MyAddLink, settings_key: Vec<u8>, title: String) -> CoreResult<String> {
    title_of(&own(&link, settings_key)?, &title)
}

fn title_of(own: &Own, title: &str) -> CoreResult<String> {
    let key = link_key(&own.secret, &own.record.from_password)?.to_vec();
    match decode("title", title, None).and_then(|sealed| link_title_open(own.ctx.clone(), key, sealed)) {
        Ok(title) => Ok(title),
        Err(CoreError::Sealed(_) | CoreError::Input(_)) => Ok(String::new()),
        Err(error) => Err(error),
    }
}

/// Another title, sealed under the password the link has.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn add_link_retitle(link: MyAddLink, settings_key: Vec<u8>, title: String) -> CoreResult<String> {
    let own = own(&link, settings_key)?;
    let key = link_key(&own.secret, &own.record.from_password)?.to_vec();
    Ok(encode(&link_title_seal(own.ctx, key, title)?))
}

/// Another password, or none: everything is sealed again, for the next generation, with `title` or the
/// one in `sealed_title`. The address stays, and what was sent before still opens.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn add_link_reseal(
    link: MyAddLink,
    settings_key: Vec<u8>,
    password: Option<String>,
    title: Option<String>,
    sealed_title: String,
) -> CoreResult<AddLinkSeal> {
    let settings_key = Zeroizing::new(settings_key);
    let own = own(&link, settings_key.to_vec())?;
    let title = match title {
        Some(title) => title,
        None => title_of(&own, &sealed_title)?,
    };
    let next = link.generation.checked_add(1).ok_or_else(|| input("Invalid link generation."))?;
    seal_all(&own, maker(&link, next), settings_key.to_vec(), password, title)
}

/// What was sent through one link of this account's, in the order given. `Sealed` where the link's record
/// doesn't open here, which says nothing of the files. A record of an ended link from before addresses had
/// a pin is read here too.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn sent_files_open(
    link: MyAddLink,
    settings_key: Vec<u8>,
    files: Vec<SentFile>,
) -> CoreResult<Vec<OpenedSentFile>> {
    let LinkSeed { seed, .. } = seed_of(&link, &Zeroizing::new(settings_key))?;
    files_open(AddFilesContext { workspace_id: link.workspace_id, link_id: link.link_id }, &seed, files)
}

fn files_open(ctx: AddFilesContext, seed: &[u8], files: Vec<SentFile>) -> CoreResult<Vec<OpenedSentFile>> {
    let keys = add_files_keys(seed.to_vec(), ctx.link_id.clone())?;
    Ok(files
        .iter()
        .map(|file| match sent_open(&ctx, seed, &keys, file) {
            Ok(opened) => opened,
            Err(CoreError::UnknownSuite(_)) => OpenedSentFile::UnknownSuite,
            Err(_) => OpenedSentFile::Damaged,
        })
        .collect())
}

fn sent_open(
    ctx: &AddFilesContext,
    seed: &[u8],
    keys: &AddFilesKeys,
    file: &SentFile,
) -> CoreResult<OpenedSentFile> {
    sent_suite_known(file.content_suite)?;
    let at = DropContext {
        workspace_id: ctx.workspace_id.clone(),
        link_id: ctx.link_id.clone(),
        drop_id: file.id.clone(),
        object_id: file.object_id.clone(),
    };
    let sealed = SealedDrop {
        key_envelope: decode("file key", &file.key_envelope, None)?,
        body_envelope: decode("file details", &file.body, None)?,
    };
    let opened = drop_open(at, keys.clone(), sealed, file.content_suite)?;
    // Suite 4 is taken in once the apps hold its stored bytes to the root in the box.
    let DropFile::Padded(content) = opened.file else { return Err(unknown_suite()) };
    // They decide how the object is read, so they must be the object's.
    let layout = content_layout(CONTENT_SUITE, content.plaintext_size, content.thumbnail_bytes)?;
    if layout.chunk_count != file.chunk_count || layout.ciphertext_size != file.ciphertext_size {
        return Ok(OpenedSentFile::Damaged);
    }
    let [node, version] = sent_file_ids(seed, ctx, &file.object_id)?;
    Ok(OpenedSentFile::Opened { content, details: opened.details, node, version })
}

/* What a computer runs when it is opened, or a phone installs; and documents that carry macros. */
const RUNS: &str =
    "exe msi msix appx bat cmd com scr pif cpl ps1 psm1 vbs vbe js jse wsf wsh hta jar jnlp reg \
    lnk url scf inf gadget app dmg pkg mpkg command workflow scpt terminal sh bash zsh run bin \
    deb rpm appimage desktop apk aab iso img vhd vhdx docm dotm xlsm xltm xlam pptm potm ppam ppsm";

/// Whether a file with this name can run, or be installed: what a stranger sent asks before it is
/// saved then. The web's list is `apps/web/src/lib/drive/sent-by.ts`.
///
/// ```
/// assert!(hushos_core::name_can_run("Holiday photos.EXE. ".into()));
/// assert!(!hushos_core::name_can_run("exe".into()));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn name_can_run(name: String) -> bool {
    // Windows leaves the dots and spaces at the end of a name out.
    let name = name.trim_end_matches(['.', ' ']);
    name.rsplit_once('.').is_some_and(|(_, end)| {
        let end = end.to_lowercase();
        RUNS.split_whitespace().any(|known| known == end)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::add_files::{add_files_box_open, drop_seal};

    const USER: &str = "0190a8c0-3333-4333-8333-333333333333";
    const SPACE: &str = "0190a8c0-1111-4111-8111-111111111111";
    const FOLDER: &str = "0190a8c0-4444-4444-8444-444444444444";
    const LINK: &str = "0190a8c0-2222-4222-8222-222222222222";
    const OTHER: &str = "0190a8c0-9999-4999-8999-999999999999";

    fn drive() -> std::sync::Arc<AreaLedger> {
        let ledger = AreaLedger::new();
        ledger.open_personal_workspace(SPACE.into(), 1, random(32)).unwrap();
        ledger
    }
    fn make(key: &[u8], password: Option<&str>) -> (MyAddLink, MadeAddLink) {
        let made = drive()
            .add_link_create(
                USER.into(),
                SPACE.into(),
                FOLDER.into(),
                LINK.into(),
                key.to_vec(),
                password.map(str::to_string),
                "Photos from Friday".into(),
                None,
            )
            .unwrap();
        (served(&made.seal, 1), made)
    }
    fn served(seal: &AddLinkSeal, generation: u64) -> MyAddLink {
        MyAddLink {
            user_id: USER.into(),
            workspace_id: SPACE.into(),
            node_id: FOLDER.into(),
            link_id: LINK.into(),
            generation,
            record: seal.maker_record.clone(),
        }
    }
    fn ctx() -> AddFilesContext {
        AddFilesContext { workspace_id: SPACE.into(), link_id: LINK.into() }
    }
    /* What a visitor's page does with the address and a password: the public keys, the title and the pass. */
    fn visit(seal: &AddLinkSeal, secret: &str, password: Option<&str>) -> CoreResult<(Vec<u8>, String)> {
        let bytes = |value: &str| decode("v", value, None).unwrap();
        let stretched = link_password_key(password.map(str::to_string), bytes(&seal.salt))?;
        let key = link_key(&bytes(secret), &stretched)?.to_vec();
        let keys = add_files_box_open(ctx(), key.clone(), bytes(secret), bytes(&seal.key_box))?;
        let pass = add_files_pass(key.clone(), LINK.into())?;
        assert_eq!(encode(&Sha256::digest(&pass)), seal.pass_hash, "the server takes no files from the page");
        Ok((keys, link_title_open(ctx(), key, bytes(&seal.title))?))
    }
    fn unopened<T>(result: CoreResult<T>) -> bool {
        matches!(result, Err(CoreError::Sealed(_)))
    }

    #[test]
    fn a_link_opens_with_its_address_and_password_and_nothing_less() {
        let key = random(32);
        let (link, made) = make(&key, Some("open sesame"));
        assert!(made.seal.has_password);
        let (_, title) = visit(&made.seal, &made.secret, Some("open sesame")).unwrap();
        assert_eq!(title, "Photos from Friday");
        for password in [None, Some("open sesame!")] {
            assert!(unopened(visit(&made.seal, &made.secret, password)));
        }
        assert_eq!(
            add_link_url(link.clone(), key.clone(), "https://hushos.com/".into()).unwrap(),
            format!("https://hushos.com/add/{}#{}", made.token, made.secret)
        );
        // Another account, folder or generation, or another key: not this record.
        for wrong in [
            MyAddLink { user_id: OTHER.into(), ..link.clone() },
            MyAddLink { node_id: OTHER.into(), ..link.clone() },
            MyAddLink { generation: 2, ..link.clone() },
        ] {
            assert!(unopened(add_link_url(wrong, key.clone(), "https://hushos.com".into())));
        }
        assert!(unopened(add_link_title(link, random(32), made.seal.title)));
    }

    #[test]
    fn a_new_password_keeps_the_address_the_title_and_what_was_sent() {
        let key = random(32);
        let (link, made) = make(&key, None);
        let (keys, _) = visit(&made.seal, &made.secret, None).unwrap();
        let sent = send(&keys, 1000, "tax.pdf");

        let seal = add_link_reseal(
            link.clone(),
            key.clone(),
            Some("open sesame".into()),
            None,
            made.seal.title.clone(),
        )
        .unwrap();
        assert!(unopened(visit(&seal, &made.secret, None)), "opens without the new password");
        assert_eq!(
            visit(&seal, &made.secret, Some("open sesame")).unwrap(),
            (keys, "Photos from Friday".into())
        );
        let now = served(&seal, 2);
        assert!(matches!(
            sent_files_open(now.clone(), key.clone(), vec![sent]).unwrap().as_slice(),
            [OpenedSentFile::Opened { details, .. }] if details.name.as_deref() == Some("tax.pdf")
        ));

        // A title alone, under the password it has now.
        let title = add_link_retitle(now.clone(), key.clone(), "For the wedding".into()).unwrap();
        let retitled = AddLinkSeal { title: title.clone(), ..seal };
        assert_eq!(visit(&retitled, &made.secret, Some("open sesame")).unwrap().1, "For the wedding");
        // Without a password again, it keeps the title it has rather than the one it was made with.
        let open = add_link_reseal(now.clone(), key.clone(), None, None, title).unwrap();
        assert!(!open.has_password);
        assert_eq!(visit(&open, &made.secret, None).unwrap().1, "For the wedding");
        // A title that doesn't open is none, and the link is there all the same.
        assert_eq!(add_link_title(now, key, made.seal.title).unwrap(), "");
    }

    #[test]
    fn a_short_password_is_refused_before_anything_is_sealed() {
        let made = drive().add_link_create(
            USER.into(),
            SPACE.into(),
            FOLDER.into(),
            LINK.into(),
            random(32),
            Some("short".into()),
            String::new(),
            None,
        );
        assert!(matches!(made, Err(CoreError::Input(_))));
    }

    fn send(public_keys: &[u8], size: u64, name: &str) -> SentFile {
        send_to(SPACE, LINK, public_keys, size, name)
    }
    fn send_to(space: &str, link: &str, public_keys: &[u8], size: u64, name: &str) -> SentFile {
        let at = DropContext {
            workspace_id: space.into(),
            link_id: link.into(),
            drop_id: USER.into(),
            object_id: FOLDER.into(),
        };
        let content = ContentKey {
            key: random(32).into(),
            plaintext_size: size,
            thumbnail_bytes: 0,
            thumbnail_hash: None,
        };
        let details = DropDetails { name: Some(name.into()), mime: None, modified: None, from: None };
        let sealed = drop_seal(at.clone(), public_keys.to_vec(), DropFile::Padded(content), details).unwrap();
        let layout = content_layout(CONTENT_SUITE, size, 0).unwrap();
        SentFile {
            id: at.drop_id,
            object_id: at.object_id,
            key_envelope: encode(&sealed.key_envelope),
            body: encode(&sealed.body_envelope),
            content_suite: CONTENT_SUITE,
            chunk_count: layout.chunk_count,
            ciphertext_size: layout.ciphertext_size,
        }
    }

    #[test]
    fn a_sent_file_opens_only_as_the_object_it_was_sent_with() {
        let key = random(32);
        let (link, made) = make(&key, None);
        let (keys, _) = visit(&made.seal, &made.secret, None).unwrap();
        let good = send(&keys, 9_000_000, "film.mov");
        let files = vec![
            good.clone(),
            SentFile { chunk_count: good.chunk_count + 1, ..good.clone() },
            SentFile { ciphertext_size: good.ciphertext_size + 1, ..good.clone() },
            SentFile { content_suite: 2, ..good.clone() },
            SentFile { object_id: OTHER.into(), ..good.clone() },
            SentFile { id: OTHER.into(), ..good.clone() },
            SentFile { key_envelope: "no drop".into(), ..good.clone() },
            good.clone(),
        ];
        let opened = sent_files_open(link.clone(), key.clone(), files).unwrap();
        // One that doesn't open keeps none beside it from opening.
        let whole: Vec<bool> =
            opened.iter().map(|one| matches!(one, OpenedSentFile::Opened { .. })).collect();
        assert_eq!(whole, [true, false, false, false, false, false, false, true]);
        // Nor does one only a later version can open, and it isn't called damaged: a suite the server names, and
        // one that is known and not taken in yet.
        let content = ContentKey {
            key: random(32).into(),
            plaintext_size: 5,
            thumbnail_bytes: 0,
            thumbnail_hash: None,
        };
        let sealed = drop_seal(
            DropContext {
                workspace_id: SPACE.into(),
                link_id: LINK.into(),
                drop_id: good.id.clone(),
                object_id: good.object_id.clone(),
            },
            keys.clone(),
            DropFile::Signed { content, root: random(32) },
            DropDetails { name: Some("a".into()), mime: None, modified: None, from: None },
        )
        .unwrap();
        let next = SentFile {
            content_suite: 4,
            key_envelope: encode(&sealed.key_envelope),
            body: encode(&sealed.body_envelope),
            ..good.clone()
        };
        let bad = SentFile { id: OTHER.into(), ..good.clone() };
        // Its envelopes may be written as no version before it reads.
        let unread = SentFile {
            content_suite: 5,
            key_envelope: "no drop".into(),
            body: "nor this".into(),
            ..good.clone()
        };
        let later = vec![unread, bad, next, good.clone()];
        assert!(matches!(
            sent_files_open(link.clone(), key.clone(), later).unwrap()[..],
            [
                OpenedSentFile::UnknownSuite,
                OpenedSentFile::Damaged,
                OpenedSentFile::UnknownSuite,
                OpenedSentFile::Opened { .. }
            ]
        ));
        // A link whose record doesn't open here says nothing of its files.
        assert!(unopened(sent_files_open(link, random(32), vec![good])));
    }

    #[test]
    fn a_name_that_can_run_is_told_as_the_web_tells_it() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/can-run-cases.json")).unwrap();
        let names = |field: &str| -> Vec<String> { serde_json::from_value(cases[field].clone()).unwrap() };
        for end in names("ends") {
            assert!(name_can_run(format!("a.{end}")), "{end}");
        }
        assert_eq!(RUNS.split_whitespace().count(), names("ends").len());
        for name in names("run") {
            assert!(name_can_run(name.clone()), "{name}");
        }
        for name in names("dont") {
            assert!(!name_can_run(name.clone()), "{name}");
        }
    }

    mod family_folder {
        use super::*;
        use crate::drive::add_links_document::{ADD_LINKS_DOCUMENT, EMPTY_ADD_LINKS};
        use crate::drive::drive::{
            document_seal, metadata_seal, version_seal, DocumentContext, NodeMetadata, VersionContext,
        };
        use crate::drive::history::{history_entry_seal, key_id_of, HistoryEntry};
        use crate::drive::past::PastKey;
        use crate::drive::ring::FileAt;
        use crate::groups::area_ledger::tests::{next_list, root_row, unlisted_at, writable_at};
        use crate::groups::groups::tests::{area_key_at, AREA};
        use crate::groups::rotation_records::RotatingVersion;

        /* The folder's list as the server would have it: none, or what a write gave. */
        fn at(write: Option<&AddLinksWrite>) -> AddLinksAt {
            let row = write.map(|write| AddLinksRow {
                version: write.over + 1,
                workspace_key_version: write.workspace_key_version,
                envelope: write.envelope.clone(),
            });
            AddLinksAt { workspace_id: AREA.into(), row, seen: 0 }
        }
        /* A row somebody with the folder's key sealed, whatever it says. */
        fn sealed(version: u64, text: &str) -> AddLinksAt {
            let ctx = DocumentContext { workspace_id: AREA.into(), kind: ADD_LINKS_DOCUMENT.into(), version };
            let envelope = document_seal(ctx, area_key_at(AREA, 1), text.into()).unwrap();
            let row = AddLinksRow { version, workspace_key_version: 1, envelope: encode(&envelope) };
            AddLinksAt { workspace_id: AREA.into(), row: Some(row), seen: 0 }
        }
        fn create(
            ledger: &AreaLedger,
            key: &[u8],
            link: &str,
            links: Option<NewLinkIn>,
        ) -> CoreResult<MadeAddLink> {
            let ids = [USER, AREA, FOLDER, link].map(String::from);
            let [user, space, folder, link] = ids;
            ledger.add_link_create(user, space, folder, link, key.to_vec(), None, String::new(), links)
        }
        fn into(at: AddLinksAt) -> Option<NewLinkIn> {
            Some(NewLinkIn { at, gone: vec![], new_address: false })
        }
        fn records(made: &MadeAddLink, link: &str) -> MyAddLink {
            MyAddLink { workspace_id: AREA.into(), link_id: link.into(), ..served(&made.seal, 1) }
        }
        fn sent_to(made: &MadeAddLink, link: &str) -> SentFile {
            let ctx = AddFilesContext { workspace_id: AREA.into(), link_id: link.into() };
            let bytes = |value: &str| decode("v", value, None).unwrap();
            let stretched = link_password_key(None, bytes(&made.seal.salt)).unwrap();
            let key = link_key(&bytes(&made.secret), &stretched).unwrap().to_vec();
            let keys = add_files_box_open(ctx, key, bytes(&made.secret), bytes(&made.seal.key_box)).unwrap();
            send_to(AREA, link, &keys, 1000, "tax.pdf")
        }
        fn names(opened: &[OpenedSentFile]) -> Vec<(Option<&str>, &str, &str)> {
            opened
                .iter()
                .map(|one| match one {
                    OpenedSentFile::Opened { details, node, version, .. } => {
                        (details.name.as_deref(), &*node.id, &*version.id)
                    }
                    OpenedSentFile::UnknownSuite | OpenedSentFile::Damaged => (None, "", ""),
                })
                .collect()
        }
        fn refusal<T: std::fmt::Debug>(result: CoreResult<T>) -> String {
            result.unwrap_err().to_string()
        }

        #[test]
        fn any_member_opens_what_came_through_somebody_s_link_as_the_same_file() {
            let (anna, key) = (writable_at(1), random(32));
            let made = create(&anna, &key, LINK, into(at(None))).unwrap();
            let second = create(&anna, &key, OTHER, into(at(made.links.as_ref()))).unwrap();
            let list = at(second.links.as_ref());
            let file = sent_to(&made, LINK);
            let hers = sent_files_open(records(&made, LINK), key, vec![file.clone()]).unwrap();

            let ben = writable_at(1);
            let open = |link: &str, folder: &str| {
                ben.family_files_open(list.clone(), link.into(), folder.into(), vec![file.clone()])
            };
            let his = open(LINK, FOLDER).unwrap();
            assert_eq!(names(&his)[0].0, Some("tax.pdf"));
            assert_eq!(names(&his), names(&hers), "two devices make two files of it");
            // As a link on another folder than its own, or as another link: never.
            assert_eq!(refusal(open(LINK, USER)), NOT_IN_LIST);
            assert_eq!(refusal(open(SPACE, FOLDER)), NOT_IN_LIST);
            assert!(matches!(open(OTHER, FOLDER).unwrap()[..], [OpenedSentFile::Damaged]));
            let listed = ben.add_links_read(list.clone()).unwrap();
            let place = |link: &str| LinkPlace { link_id: link.into(), node_id: FOLDER.into() };
            assert_eq!((listed.state, listed.seen), (AddLinksState::Here, 2));
            assert_eq!(listed.links, [place(LINK), place(OTHER)]);
            // And gives out the very address its maker does.
            let origin = "https://hushos.com";
            assert_eq!(
                ben.add_link_address(list, LINK.into(), FOLDER.into(), origin.into()).unwrap(),
                add_page_url(origin.into(), made.token, made.secret).unwrap()
            );
        }

        #[test]
        fn a_link_s_address_names_the_family_whose_folder_it_is_on_and_nobody_in_my_files() {
            let (ledger, key) = (writable_at(1), random(32));
            let pin = |link: MyAddLink| own(&link, key.clone()).unwrap().record.pin;
            let chain = ledger.family_chain_of(AREA).unwrap();
            let family = FamilyKey {
                group_id: chain.group_id.clone(),
                group_key_version: chain.group_key_version,
                group_key_digest: chain.group_key_digest.clone(),
            };
            let made = create(&ledger, &key, LINK, None).unwrap();
            assert_eq!(pin(records(&made, LINK)), add_files_pin(LINK.into(), Some(family)).unwrap());
            let (mine, _) = make(&key, None);
            assert_eq!(pin(mine), vec![0; 32]);
            // A folder that isn't open here is nobody's yet: a family's must not pass for one's own.
            let unknown = AreaLedger::new();
            assert!(create(&unknown, &key, LINK, None).is_err());
            // A family's list takes no link to somebody's own folder, and there is none for that.
            ledger.open_personal_workspace(SPACE.into(), 1, random(32)).unwrap();
            let elsewhere = AddLinksAt { workspace_id: SPACE.into(), ..at(None) };
            assert!(refusal(create(&ledger, &key, LINK, into(elsewhere.clone()))).contains("another folder"));
            assert!(refusal(ledger.add_links_read(elsewhere)).contains("Only a family’s folder"));
        }

        #[test]
        fn an_older_list_or_none_where_there_was_one_is_refused_and_junk_raises_nothing() {
            let (ledger, key) = (writable_at(1), random(32));
            let first = create(&ledger, &key, LINK, into(at(None))).unwrap();
            let gone = vec![LINK.to_string()];
            // Before anything was read here, what this device kept decides.
            let kept = AddLinksAt { seen: 2, ..at(first.links.as_ref()) };
            let since = writable_at(1);
            assert_eq!(refusal(since.add_links_read(kept)), OLDER_LINKS);
            // And for a key change, which is given nothing else to judge a list by.
            assert_eq!(since.links_seen(AREA, 0), 2);
            // A version nobody sealed says nothing of how new the list is.
            let AddLinksRow { envelope, .. } = at(first.links.as_ref()).row.unwrap();
            let raised = AddLinksRow { version: 90, workspace_key_version: 1, envelope };
            let raised = AddLinksAt { row: Some(raised), ..at(None) };
            assert_eq!(ledger.add_links_read(raised).unwrap().state, AddLinksState::Unreadable);

            let without = ledger.add_links_write(at(first.links.as_ref()), gone, vec![], vec![]).unwrap();
            assert_eq!(ledger.add_links_read(at(without.as_ref())).unwrap().links, []);
            for older in [at(first.links.as_ref()), at(None)] {
                assert_eq!(refusal(ledger.add_links_read(older.clone())), OLDER_LINKS);
                assert_eq!(
                    refusal(ledger.add_links_write(older.clone(), vec![], vec![], vec![])),
                    OLDER_LINKS
                );
                assert_eq!(refusal(create(&ledger, &key, OTHER, into(older))), OLDER_LINKS);
            }
        }

        #[test]
        fn one_that_opens_for_nobody_is_replaced_and_a_newer_app_s_is_left_alone() {
            let key = random(32);
            let ctx = |workspace_id: &str, kind: &str| DocumentContext {
                workspace_id: workspace_id.into(),
                kind: kind.into(),
                version: 4,
            };
            let under = |ctx, key: Vec<u8>| encode(&document_seal(ctx, key, EMPTY_ADD_LINKS.into()).unwrap());
            for (why, envelope) in [
                ("junk", encode(&random(300))),
                ("nothing", String::new()),
                ("no base64url", "no list".into()),
                ("another folder’s", under(ctx(SPACE, ADD_LINKS_DOCUMENT), area_key_at(AREA, 1))),
                ("the tags", under(ctx(AREA, "tags"), area_key_at(AREA, 1))),
                ("another family’s", under(ctx(AREA, ADD_LINKS_DOCUMENT), random(32))),
            ] {
                let ledger = writable_at(1);
                let row = AddLinksRow { version: 4, workspace_key_version: 1, envelope };
                let row = AddLinksAt { row: Some(row), ..at(None) };
                assert_eq!(
                    ledger.add_links_read(row.clone()).unwrap().state,
                    AddLinksState::Unreadable,
                    "{why}"
                );
                let made = create(&ledger, &key, LINK, into(row)).unwrap();
                let write = made.links.unwrap();
                assert_eq!(write.over, 4, "{why}");
                assert_eq!(ledger.add_links_read(at(Some(&write))).unwrap().links.len(), 1, "{why}");
            }
            let (ledger, newer) = (writable_at(1), sealed(4, r#"{"format":2,"links":[]}"#));
            assert_eq!(ledger.add_links_read(newer.clone()).unwrap().state, AddLinksState::Later);
            assert_eq!(refusal(create(&ledger, &key, LINK, into(newer.clone()))), LINKS_LATER);
            let gone = vec![LINK.to_string()];
            assert_eq!(refusal(ledger.add_links_write(newer, gone, vec![], vec![])), LINKS_LATER);
        }

        #[test]
        fn one_under_a_key_a_key_change_replaced_is_refused_and_never_taken_for_junk() {
            let (ledger, key) = (writable_at(1), random(32));
            let old = at(create(&ledger, &key, LINK, into(at(None))).unwrap().links.as_ref());
            next_list(&ledger);
            ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
            let refused = crate::DOCUMENT_NOT_CURRENT;
            assert_eq!(refusal(ledger.add_links_read(old.clone())), refused);
            assert_eq!(refusal(create(&ledger, &key, OTHER, into(old))), refused);
            // A device that knows of no newer key refuses the newer row alike.
            let fresh = writable_at(2);
            let made = create(&fresh, &key, OTHER, into(at(None))).unwrap();
            assert_eq!(refusal(writable_at(1).add_links_read(at(made.links.as_ref()))), refused);
        }

        #[test]
        fn its_maker_s_record_puts_back_what_another_member_took_or_changed() {
            let (ledger, key) = (writable_at(1), random(32));
            let made = create(&ledger, &key, LINK, into(at(None))).unwrap();
            let right = at(made.links.as_ref());
            let own = |link| vec![records(&made, link)];
            let write = |at: &AddLinksAt, gone: &[&str], own: Vec<MyAddLink>, key: &[u8]| {
                let gone = gone.iter().map(|link| link.to_string()).collect();
                ledger.add_links_write(at.clone(), gone, own, key.to_vec()).unwrap()
            };
            assert!(write(&right, &[OTHER], own(LINK), &key).is_none(), "nothing to change");
            let empty = write(&right, &[LINK], vec![], &[]).unwrap();
            let file = sent_to(&made, LINK);
            let opens =
                |at: AddLinksAt| ledger.family_files_open(at, LINK.into(), FOLDER.into(), vec![file.clone()]);
            let wrong = |by: u8| encode(&[by; 32]);
            let altered = format!(
                r#"{{"format":1,"links":{{"{LINK}":["{USER}","{}","{}","{}","{}"]}}}}"#,
                wrong(1),
                wrong(2),
                wrong(3),
                wrong(4)
            );
            for damaged in [at(Some(&empty)), sealed(3, &altered)] {
                assert!(opens(damaged.clone()).is_err());
                // Another account's key, or a record of another link, says nothing here.
                assert!(write(&damaged, &[], own(LINK), &random(32)).is_none());
                assert!(write(&damaged, &[], own(OTHER), &key).is_none());
                let mended = write(&damaged, &[], own(LINK), &key).unwrap();
                assert_eq!(names(&opens(at(Some(&mended))).unwrap())[0].0, Some("tax.pdf"));
            }
            // Over, it isn't put back.
            assert!(write(&sealed(5, EMPTY_ADD_LINKS), &[LINK], own(LINK), &key).is_none());
        }

        /* A file this ledger made of something sent, and its row as the server would have it. */
        fn taken(ledger: &AreaLedger, name: &str) -> (TakenFile, TakenRow) {
            let root = root_row(1).node_id;
            let key = ledger.unheld_node_key(AREA.into(), LINK.into(), root.clone(), 1, 4).unwrap();
            let content = ContentKey {
                key: random(32).into(),
                plaintext_size: 1000,
                thumbnail_bytes: 12,
                thumbnail_hash: None,
            };
            let sent = TakenFile {
                workspace_id: AREA.into(),
                node_id: LINK.into(),
                version_id: OTHER.into(),
                object_id: FOLDER.into(),
                content,
                name: Some(name.into()),
            };
            let node = key.key.to_vec();
            let row = TakenRow {
                node_id: LINK.into(),
                parent_id: root,
                parent_key_epoch: 1,
                key_epoch: 4,
                envelope_suite: 1,
                key_envelope: encode(&key.key_envelope),
                metadata_version: 1,
                metadata_envelope: named(&node, 1, name),
                metadata_unopened: false,
                version: Some(VersionToRead {
                    workspace_id: AREA.into(),
                    node_id: LINK.into(),
                    version: RotatingVersion {
                        version_id: OTHER.into(),
                        object_id: FOLDER.into(),
                        content_suite: CONTENT_SUITE,
                        envelope: version_of(&node, &sent.content),
                        signer: None,
                        signature: None,
                        rekey: None,
                        unopened: false,
                    },
                    plaintext_size: None,
                    past_key: None,
                    content_root: None,
                }),
            };
            (sent, row)
        }
        fn changed(row: &TakenRow, change: impl FnOnce(&mut RotatingVersion)) -> TakenRow {
            let mut row = row.clone();
            change(&mut row.version.as_mut().unwrap().version);
            row
        }
        fn named(node: &[u8], metadata_version: u64, name: &str) -> String {
            let ctx = MetadataContext { workspace_id: AREA.into(), node_id: LINK.into(), metadata_version };
            let metadata = NodeMetadata {
                name: name.into(),
                mime: None,
                size: None,
                modified: None,
                attributes: Default::default(),
            };
            encode(&metadata_seal(ctx, node.to_vec(), metadata).unwrap())
        }
        fn version_of(node: &[u8], content: &ContentKey) -> Vec<u8> {
            let ctx = VersionContext {
                workspace_id: AREA.into(),
                node_id: LINK.into(),
                version_id: OTHER.into(),
                object_id: FOLDER.into(),
            };
            let (key, size, thumbnail) =
                (content.key.to_vec(), content.plaintext_size, content.thumbnail_bytes);
            version_seal(ctx, node.to_vec(), key, size, thumbnail).unwrap().envelope
        }

        #[test]
        fn a_file_read_back_is_the_same_only_where_its_folder_s_key_opens_what_was_sent() {
            let ledger = writable_at(1);
            let (sent, row) = taken(&ledger, "tax.pdf");
            // Any member's, who never had the file's key.
            let ben = writable_at(1);
            assert_eq!(ben.read_back(sent.clone(), row.clone()), ReadBack::Same);
            assert!(ben.node_key(AREA.into(), LINK.into()).is_none(), "it is no row of a listing");
            let node = {
                let under = NodeKeyContext {
                    workspace_id: AREA.into(),
                    node_id: LINK.into(),
                    parent_id: row.parent_id.clone(),
                    parent_key_epoch: 1,
                    key_epoch: 4,
                };
                let parent = ben.folder_key_at(AREA, &row.parent_id, 1).unwrap();
                node_open_checked(&under, &parent, &decode("k", &row.key_envelope, None).unwrap()).unwrap()
            };
            let with = |envelope: Vec<u8>| changed(&row, |version| version.envelope = envelope);
            let other = ContentKey { key: random(32).into(), ..sent.content.clone() };
            let longer = ContentKey { plaintext_size: 1001, ..sent.content.clone() };
            let bare = ContentKey { thumbnail_bytes: 0, ..sent.content.clone() };
            for content in [other, longer, bare] {
                assert_eq!(ben.read_back(sent.clone(), with(version_of(&node, &content))), ReadBack::Other);
            }
            let elsewhere = changed(&row, |version| version.object_id = USER.into());
            assert_eq!(ben.read_back(sent.clone(), elsewhere), ReadBack::Other);
            // Another name than this device gave it, unless somebody renamed it since or another device took it in.
            let called = TakenRow { metadata_envelope: named(&node, 1, "b.pdf"), ..row.clone() };
            assert_eq!(ben.read_back(sent.clone(), called.clone()), ReadBack::Other);
            assert_eq!(ben.read_back(TakenFile { name: None, ..sent.clone() }, called), ReadBack::Same);
            let renamed =
                TakenRow { metadata_version: 2, metadata_envelope: named(&node, 2, "b.pdf"), ..row.clone() };
            assert_eq!(ben.read_back(sent.clone(), renamed), ReadBack::Same);
            // Each part of it alone keeps it shut, also where this device holds the key it was made with.
            let own = ledger.new_node_key(AREA.into(), LINK.into(), row.parent_id.clone(), 1, 4).unwrap();
            let held = TakenRow {
                key_envelope: encode(&random(72)),
                metadata_envelope: named(&own.key, 1, "tax.pdf"),
                ..with(version_of(&own.key, &sent.content))
            };
            for shut in [
                held,
                TakenRow { key_envelope: "no key".into(), ..row.clone() },
                TakenRow { metadata_envelope: named(&random(32), 1, "tax.pdf"), ..row.clone() },
                TakenRow { metadata_unopened: true, ..row.clone() },
                with(version_of(&random(32), &sent.content)),
            ] {
                assert_eq!(ledger.read_back(sent.clone(), shut), ReadBack::Shut);
            }
        }

        /* Saved again and given new keys since: what was sent is then an earlier version, under the key of its time. */
        #[test]
        fn a_file_read_back_is_the_same_as_an_earlier_version_under_a_past_key() {
            let ledger = writable_at(1);
            let (sent, mut row) = taken(&ledger, "tax.pdf");
            let past = Zeroizing::new(random(32));
            row = changed(&row, |version| version.envelope = version_of(&past, &sent.content));
            let under = NodeKeyContext {
                workspace_id: AREA.into(),
                node_id: LINK.into(),
                parent_id: row.parent_id.clone(),
                parent_key_epoch: 1,
                key_epoch: 4,
            };
            let parent = ledger.folder_key_at(AREA, &row.parent_id, 1).unwrap();
            let present =
                node_open_checked(&under, &parent, &decode("k", &row.key_envelope, None).unwrap()).unwrap();
            let key_id = key_id_of(&past).unwrap();
            let entry = HistoryEntry { key: past.to_vec().into(), list: None, upgrade: None, reserved: None };
            let at = FileAt { workspace_id: AREA, node_id: LINK };
            let key = PastKey {
                key_envelope: Some(
                    history_entry_seal(at.entry(&key_id, 4), present.to_vec().into(), entry).unwrap(),
                ),
                key_id,
                key_epoch: 4,
                of_epoch: Some(3),
                listed: vec![],
                signer_id: USER.into(),
                signer_key_version: 1,
                signature: vec![],
            };
            let with = |past_key: PastKey| {
                let mut row = row.clone();
                row.version.as_mut().unwrap().past_key = Some(past_key);
                row
            };
            assert_eq!(ledger.read_back(sent.clone(), with(key.clone())), ReadBack::Same);
            // The key is served as one that nobody had at the change: this device can't tell.
            let nobodys = with(PastKey { key_envelope: None, ..key.clone() });
            assert_eq!(ledger.read_back(sent.clone(), nobodys), ReadBack::Unknown);
            // The file got new keys between its row and its versions.
            let newer = with(PastKey { key_envelope: Some(random(72)), key_epoch: 5, ..key.clone() });
            assert_eq!(ledger.read_back(sent.clone(), newer), ReadBack::Unknown);
            let damaged = with(PastKey { key_envelope: Some(random(72)), ..key });
            assert_eq!(ledger.read_back(sent, damaged), ReadBack::Shut);
        }

        #[test]
        fn a_file_this_device_can_t_judge_is_called_neither_damaged_nor_the_same() {
            let ledger = writable_at(1);
            let (sent, row) = taken(&ledger, "tax.pdf");
            for unknown in [
                // Stored or sealed as only a later app knows, whatever its envelopes look like here.
                changed(&row, |version| (version.content_suite, version.envelope) = (4, vec![7; 90])),
                changed(&row, |version| version.content_suite = 5),
                TakenRow { envelope_suite: 2, key_envelope: "a later form".into(), ..row.clone() },
                // Under a key of the folder this device hasn't read, or in a folder it hasn't.
                TakenRow { parent_key_epoch: 2, key_envelope: encode(&random(72)), ..row.clone() },
                TakenRow { parent_id: USER.into(), ..row.clone() },
                // Another version, or another item.
                TakenRow { version: None, ..row.clone() },
                changed(&row, |version| version.version_id = USER.into()),
                TakenRow { node_id: USER.into(), ..row.clone() },
            ] {
                assert_eq!(ledger.read_back(sent.clone(), unknown), ReadBack::Unknown);
            }
            // A family this device hasn't checked, or one it let go of.
            assert_eq!(AreaLedger::new().read_back(sent, row), ReadBack::Unknown);
        }

        #[test]
        fn a_device_that_may_not_write_reads_it_and_no_app_is_handed_it() {
            let key = random(32);
            let made = create(&writable_at(1), &key, LINK, into(at(None))).unwrap();
            let row = at(made.links.as_ref());
            // Its folder's top was not seen here yet.
            let reader = unlisted_at(1);
            assert_eq!(reader.add_links_read(row.clone()).unwrap().links.len(), 1);
            assert!(reader.add_links_write(row.clone(), vec![LINK.into()], vec![], vec![]).is_err());
            let ledger = writable_at(1);
            let AddLinksRow { envelope, .. } = row.row.unwrap();
            let bytes = decode("v", &envelope, None).unwrap();
            assert!(ledger.open_document(AREA.into(), ADD_LINKS_DOCUMENT.into(), 1, bytes).is_err());
            let text = EMPTY_ADD_LINKS.to_string();
            assert!(ledger.seal_document(AREA.into(), ADD_LINKS_DOCUMENT.into(), 1, text).is_err());
        }

        #[test]
        fn an_address_from_before_there_were_pins_is_given_out_no_more() {
            let key = |by: u8| encode(&[by; 32]);
            let text = format!(
                r#"{{"format":1,"links":{{"{LINK}":["{FOLDER}","{}","{}","{}","{}"]}}}}"#,
                key(1),
                key(2),
                key(3),
                key(0)
            );
            let asked =
                writable_at(1).add_link_address(sealed(1, &text), LINK.into(), FOLDER.into(), "x".into());
            assert_eq!(refusal(asked), NOT_IN_LIST);
        }
    }
}
