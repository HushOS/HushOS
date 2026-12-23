//! Links that let people add files, as their maker's device uses them: making and changing one, its
//! address, its title, and opening what was sent through it. The formats are [`add_files`](super::add_files)'s;
//! this is what `packages/crypto/src/drive/session-add-links.ts` does in the web's worker, so that no app
//! puts the pieces together by itself. Nothing here holds a key between two calls.

use crate::drive::add_files::{
    add_files_box_seal, add_files_keys, add_files_pass, add_files_secret, drop_open, link_title_open,
    link_title_seal, maker_record_open, maker_record_seal, AddFilesContext, AddFilesKeys, DropContext,
    DropDetails, MakerContext, MakerRecord, SealedDrop,
};
use crate::drive::drive::{content_layout, ContentKey, CONTENT_SUITE};
use crate::drive::links::{
    check_link_password, link_key, link_password_key, LINK_SALT_BYTES, LINK_SECRET_BYTES, LINK_TOKEN_BYTES,
};
use crate::primitives::bytes::{decode, encode, random, KEY_BYTES};
use crate::primitives::error::{input, CoreError, CoreResult};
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
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum OpenedSentFile {
    /// Its sizes are the object's as far as the server lists it. Only its last chunk, opened, proves them.
    Opened { content: ContentKey, details: DropDetails },
    /// It is no file its link's page sent, or it is damaged.
    Damaged,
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
    let secret =
        Zeroizing::new(add_files_secret(ctx.clone(), record.blind.to_vec(), keys.public_keys.clone())?);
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
    let MakerRecord { seed, blind, token, .. } = own.record.clone();
    let record = MakerRecord { seed, blind, token, from_password: from_password.to_vec().into() };
    Ok(AddLinkSeal {
        salt: encode(&salt),
        key_box: encode(&add_files_box_seal(
            own.ctx.clone(),
            key.clone(),
            own.record.blind.to_vec(),
            own.keys.public_keys.clone(),
        )?),
        title: encode(&link_title_seal(own.ctx.clone(), key, title)?),
        maker_record: encode(&maker_record_seal(maker, settings_key, record)?),
        pass_hash: encode(&Sha256::digest(pass.as_slice())),
        has_password,
    })
}

/// A new link to the folder `node_id`. `link_id` is a minted id of the workspace; `title` may be empty.
///
/// ```
/// use hushos_core::*;
/// let id = |n: u8| format!("{n:08}-2222-4222-8222-222222222222");
/// let key = random_bytes(32)?;
/// let made = add_link_create(id(1), id(2), id(3), id(4), key.clone(), None, "Photos from Friday".into())?;
/// let link = MyAddLink { user_id: id(1), workspace_id: id(2), node_id: id(3), link_id: id(4), generation: 1, record: made.seal.maker_record };
/// let url = add_link_url(link.clone(), key.clone(), "https://hushos.com".into())?;
/// assert_eq!(url, format!("https://hushos.com/add/{}#{}", made.token, made.secret));
/// assert_eq!(add_link_title(link, key, made.seal.title)?, "Photos from Friday");
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn add_link_create(
    user_id: String,
    workspace_id: String,
    node_id: String,
    link_id: String,
    settings_key: Vec<u8>,
    password: Option<String>,
    title: String,
) -> CoreResult<MadeAddLink> {
    let settings_key = Zeroizing::new(settings_key);
    let ctx = AddFilesContext { workspace_id: workspace_id.clone(), link_id: link_id.clone() };
    let record = MakerRecord {
        seed: random(KEY_BYTES).into(),
        blind: random(KEY_BYTES).into(),
        token: random(LINK_TOKEN_BYTES).into(),
        from_password: vec![0; KEY_BYTES].into(),
    };
    let keys = add_files_keys(record.seed.to_vec(), link_id.clone())?;
    let secret =
        Zeroizing::new(add_files_secret(ctx.clone(), record.blind.to_vec(), keys.public_keys.clone())?);
    let own = Own { ctx, record, keys, secret };
    let maker = MakerContext { user_id, workspace_id, node_id, link_id, generation: 1 };
    let seal = seal_all(&own, maker, settings_key.to_vec(), password, title)?;
    Ok(MadeAddLink { seal, token: encode(&own.record.token), secret: encode(&own.secret) })
}

/// The whole address of one's own link. Not `/s/`: released apps open every address there themselves.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn add_link_url(link: MyAddLink, settings_key: Vec<u8>, origin: String) -> CoreResult<String> {
    let own = own(&link, settings_key)?;
    add_page_url(origin, encode(&own.record.token), encode(&own.secret))
}

/// The address of a link just made, from [`add_link_create`].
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

/// What was sent through one link, in the order given. `Sealed` where the link's record doesn't open
/// here, which says nothing of the files.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn sent_files_open(
    link: MyAddLink,
    settings_key: Vec<u8>,
    files: Vec<SentFile>,
) -> CoreResult<Vec<OpenedSentFile>> {
    let own = own(&link, settings_key)?;
    Ok(files.iter().map(|file| sent_open(&own, file).unwrap_or(OpenedSentFile::Damaged)).collect())
}

fn sent_open(own: &Own, file: &SentFile) -> CoreResult<OpenedSentFile> {
    let ctx = DropContext {
        workspace_id: own.ctx.workspace_id.clone(),
        link_id: own.ctx.link_id.clone(),
        drop_id: file.id.clone(),
        object_id: file.object_id.clone(),
    };
    let sealed = SealedDrop {
        key_envelope: decode("file key", &file.key_envelope, None)?,
        body_envelope: decode("file details", &file.body, None)?,
    };
    let opened = drop_open(ctx, own.keys.clone(), sealed)?;
    // They decide how the object is read, so they must be the object's.
    let layout =
        content_layout(CONTENT_SUITE, opened.content.plaintext_size, opened.content.thumbnail_bytes)?;
    if file.content_suite != CONTENT_SUITE
        || layout.chunk_count != file.chunk_count
        || layout.ciphertext_size != file.ciphertext_size
    {
        return Ok(OpenedSentFile::Damaged);
    }
    Ok(OpenedSentFile::Opened { content: opened.content, details: opened.details })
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

    fn make(key: &[u8], password: Option<&str>) -> (MyAddLink, MadeAddLink) {
        let made = add_link_create(
            USER.into(),
            SPACE.into(),
            FOLDER.into(),
            LINK.into(),
            key.to_vec(),
            password.map(str::to_string),
            "Photos from Friday".into(),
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
        let made = add_link_create(
            USER.into(),
            SPACE.into(),
            FOLDER.into(),
            LINK.into(),
            random(32),
            Some("short".into()),
            String::new(),
        );
        assert!(matches!(made, Err(CoreError::Input(_))));
    }

    fn send(public_keys: &[u8], size: u64, name: &str) -> SentFile {
        let at = DropContext {
            workspace_id: SPACE.into(),
            link_id: LINK.into(),
            drop_id: USER.into(),
            object_id: FOLDER.into(),
        };
        let content = ContentKey { key: random(32).into(), plaintext_size: size, thumbnail_bytes: 0 };
        let details = DropDetails { name: Some(name.into()), mime: None, modified: None, from: None };
        let sealed = drop_seal(at.clone(), public_keys.to_vec(), content, details).unwrap();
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
}
