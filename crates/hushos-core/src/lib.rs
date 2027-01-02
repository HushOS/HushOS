//! The client side of the HushOS protocol, once, for every app that is not the
//! web: OPAQUE, the account key and its device memory, workspace grants, Drive
//! node, metadata and version envelopes, content chunks, writer signatures,
//! shares, links, reports, identity succession, scoped ids, the group core (group key,
//! rosters, successions, seals and scoped verdicts), the recovery key and the device key. Everything here
//! is byte-for-byte what `packages/crypto` seals in the browser, so a record
//! written on one platform opens on the others.
//!
//! No I/O lives here. The apps fetch and store; this crate seals and opens.
//! With the `uniffi` feature the public functions and records are exported to
//! Swift and Kotlin; without it the crate is plain Rust for a WebAssembly build.
#![forbid(unsafe_code)]

mod account;
mod drive;
mod groups;
mod primitives;
mod tools;
mod trust;

pub use account::account::*;
pub use account::app_lock::*;
pub use account::consent::*;
pub use account::device_approval::*;
pub use account::device_record::*;
pub use account::devices::*;
pub use account::drafts::*;
pub use account::identity::*;
pub use account::identity_v3::*;
pub use account::notifications::*;
pub use account::opaque::*;
pub use account::picture_drafts::*;
pub use account::recovery::*;
pub use account::signup::*;
pub use account::two_step::*;
pub use account::typed_password::*;
pub use drive::add_files::*;
pub use drive::add_links::*;
pub use drive::album::*;
pub use drive::backup_large::*;
pub use drive::backup_photo::*;
pub use drive::backup_record::*;
pub use drive::backup_run::*;
pub use drive::backup_send::*;
pub use drive::backup_waiting::*;
pub use drive::batch::*;
pub use drive::chunk_opening::*;
pub use drive::chunk_sealing::*;
pub use drive::colour::*;
pub use drive::content_reading::*;
pub use drive::content_root::*;
pub use drive::content_v4::*;
pub use drive::device_copies::*;
pub use drive::drive::*;
pub use drive::free_name::*;
pub use drive::hash_reader::*;
pub use drive::history::*;
pub use drive::kept::*;
pub use drive::link_note::*;
pub use drive::link_writer::*;
pub use drive::links::*;
pub use drive::look::*;
pub use drive::made::*;
pub use drive::past::*;
#[cfg(feature = "fixtures")]
#[doc(hidden)]
pub use drive::past_cases::*;
pub use drive::photo::*;
pub use drive::photo_index::*;
pub use drive::photo_timeline::*;
pub use drive::record_signature::*;
pub use drive::record_signing::*;
pub use drive::record_verdicts::*;
pub use drive::replaced::*;
pub use drive::reports::*;
pub use drive::reports_v3::*;
pub use drive::ring::*;
pub use drive::share_form::*;
pub use drive::shares::*;
pub use drive::shares_v3::*;
pub use drive::signature_halves::*;
pub use drive::signed_records::*;
pub use drive::stored_file::*;
pub use drive::stored_pieces::*;
pub use drive::upload_sealing::*;
pub use drive::upload_steps::*;
pub use drive::upload_times::*;
pub use drive::walk_looks::*;
pub use groups::area_batch::*;
pub use groups::area_ledger::*;
pub use groups::area_open::*;
pub use groups::device_ledger::*;
pub use groups::device_people::*;
pub use groups::family_shares::*;
pub use groups::group_trust::*;
pub use groups::group_verdicts::*;
pub use groups::groups::*;
pub use groups::invitation::*;
pub use groups::join::*;
pub use groups::ledger_settings::*;
pub use groups::policies::*;
pub use groups::replaced_look::*;
pub use groups::roster_calls::*;
pub use groups::rotation_records::*;
pub use groups::stored_family::*;
pub use primitives::bytes::*;
pub use primitives::error::*;
pub use primitives::ids::*;
pub use primitives::signature_batch::*;
pub use primitives::signatures::*;
pub use primitives::signatures_v3::*;
pub use tools::archive::{
    zip_entries_max, zip_entry_asks_first, zip_entry_preview_limits, ArchiveEntry, ArchiveError,
    ArchiveFolders, EntrySink, PreviewLimits, ZipArchiveSession,
};
pub use tools::compress::{
    compress_limits, compress_name_valid, compress_plan, compress_stores, compress_zip_name, CompressEntry,
    CompressItem, CompressLimits, CompressPlan, ZipComposer, COMPRESS_CARD_BYTES, COMPRESS_KEEP_BYTES,
    COMPRESS_MAX_FILES, COMPRESS_MAX_FOLDERS, COMPRESS_MAX_INPUT_BYTES, COMPRESS_MAX_ITEMS,
};
pub use tools::extract::{
    extract_limits, ExtractFile, ExtractFolder, ExtractLeft, ExtractLimits, ExtractPlan, EXTRACT_CARD_BYTES,
    EXTRACT_DRIVE_DEPTH, EXTRACT_HOLD_BYTES, EXTRACT_MAX_DEPTH, EXTRACT_MAX_ENTRIES, EXTRACT_MAX_FOLDERS,
    EXTRACT_MAX_TOTAL_BYTES,
};
#[cfg(any(target_os = "ios", target_os = "macos"))]
pub use tools::image_convert::image_webp_encode;
pub use tools::image_convert::{
    image_add_exif, image_convert_limits, image_convert_size, image_converted_name, image_exif,
    image_exif_resize, ConvertedSize, ImageConvertError, ImageConvertLimits, ImageFormat,
    IMAGE_CONVERT_CARD_PIXELS, IMAGE_CONVERT_LONGEST_MAX, IMAGE_CONVERT_LONGEST_MIN, IMAGE_CONVERT_MAX_BYTES,
    IMAGE_CONVERT_MAX_IMAGES, IMAGE_CONVERT_MAX_PIXELS,
};
pub use tools::image_crop::{
    image_crop_dragged, image_crop_grabbed, image_crop_picked, image_crop_released, image_crop_shifted,
    image_crop_started, image_crop_swapped, image_crop_typed, CropBox, CropGrab, CropPick, CropShape,
    ImageCrop,
};
pub use tools::image_details::image_edit_exif;
pub use tools::image_edit::{
    image_edit_presets, image_edit_size, image_edit_text, image_edited_name, image_has_location, EditPoint,
    EditedMark, ImageEditOp, ImageEditPreset, ImageEditSize, IMAGE_EDIT_HIGHLIGHT_PERCENT,
    IMAGE_EDIT_LINE_PERCENT, IMAGE_EDIT_MAX_COLOUR, IMAGE_EDIT_MAX_LINES, IMAGE_EDIT_MAX_OPERATIONS,
    IMAGE_EDIT_MAX_POINTS, IMAGE_EDIT_MAX_STROKE, IMAGE_EDIT_MAX_TEXT, IMAGE_EDIT_MAX_TEXT_SIZE,
    IMAGE_EDIT_TURN,
};
pub use tools::image_marks::{
    image_edit_hides_more, image_mark_angle, image_mark_copied, image_mark_dragged, image_mark_map,
    image_mark_name, image_mark_nudged, image_mark_outlines, image_mark_press, image_mark_reordered,
    image_mark_shape, image_mark_sizes, image_mark_turned, image_mark_under, image_mark_upright, EditSpot,
    MarkGrab, MarkHandle, MarkHandleSpot, MarkKind, MarkMap, MarkOrder, MarkOutline, MarkReach,
    MarkReordered, MarkShape, TextInk,
};
pub use tools::images_pdf::{
    cut_jpeg, images_pdf_limits, images_pdf_max_pixels, page_layout, CutJpeg, ImageRefusal, ImagesPdfError,
    ImagesPdfLimits, ImagesPdfWriter, PageLayout, PageSize, IMAGES_PDF_CARD_BYTES, IMAGES_PDF_MAX_IMAGES,
    IMAGES_PDF_MAX_INPUT_BYTES, IMAGES_PDF_MAX_OUTPUT_BYTES, IMAGES_PDF_MAX_PIXELS,
};
pub use tools::pdf_tools::{
    pdf_image_size, pdf_inspect, pdf_tools_limits, rotation_of, PdfInspection, PdfPage, PdfPagePlan,
    PdfPagesWriter, PdfRefusal, PdfToolsError, PdfToolsLimits, NESTING_MAX_DEPTH, PAGE_TREE_MAX_DEPTH,
    PDF_IMAGES_CARD_PAGES, PDF_IMAGES_MAX_PAGES, PDF_IMAGES_MAX_PIXELS, PDF_TOOLS_CARD_BYTES,
    PDF_TOOLS_MAX_FILES, PDF_TOOLS_MAX_INPUT_BYTES, PDF_TOOLS_MAX_OUTPUT_BYTES, PDF_TOOLS_MAX_PAGES,
};
pub use tools::photo_info::{
    photo_coordinates, photo_info, photo_info_local, photo_map_address, PhotoInfo, PhotoPlace, PhotoPoint,
};
pub use tools::photo_said::{photo_attribute, photo_copied, photo_read, photo_unread};
pub use tools::table_edit::{
    table_encode, table_fits, table_formula, table_kind, table_max_rows, table_open, TableCell, TableChange,
    TableDialect, TableDocument, TableOpened, TABLE_MAX_BYTES, TABLE_MAX_COLUMNS, TABLE_MAX_ROWS,
};
pub use tools::text_edit::{
    text_edit_limit, text_editable_kind, text_encode, text_open, text_read_only, LineEnding, TextEncoding,
    TextFormat, TextOpened, TextReadOnly, TEXT_EDIT_LIMIT,
};
pub use tools::tools::*;
pub use trust::contact_follow::*;
pub use trust::contact_guard::*;
pub use trust::contacts::*;
pub use trust::first_seen::*;
pub use trust::only_version2::*;
pub use trust::rollback_marks::*;
pub use trust::writer_keys::*;

/// The statement grammar's parser and encoder, for the fuzz targets in
/// `fuzz/` only: what every group statement is checked against, which the
/// apps never call directly.
#[cfg(feature = "fuzzing")]
#[doc(hidden)]
pub mod fuzzing {
    use serde_json::Value;

    /// Copied, not re-exported: the table of sizes stays inside the crate.
    pub const IDENTITY_2_SIGNATURE: usize = crate::primitives::sizes::IDENTITY_2_SIGNATURE;

    /// HEIF's Exif for the primary image, as a TIFF structure, before its orientation is set
    /// upright; none when the file has none HushOS would carry.
    pub fn heif_exif(bytes: &[u8]) -> Option<Vec<u8>> {
        crate::tools::image_convert::heif_tiff(bytes)
    }

    /// Whether an image may carry a location in the metadata an edit drops (`image_has_location`).
    pub fn image_location(bytes: &[u8]) -> bool {
        crate::tools::image_edit::location_in(bytes)
    }

    /// The EXIF an edit keeps of an image, for a result of `width` by `height` (`image_edit_exif`).
    pub fn image_details(bytes: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
        crate::tools::image_details::details_of(bytes, width, height)
    }

    /// What Info says of a photo (`photo_info`), read from `bytes` by range.
    pub fn photo_info(bytes: &[u8]) -> crate::PhotoInfo {
        crate::tools::photo_info::info_of(bytes)
    }

    /// Each entry of a zip as its central directory records it, by index: its method (inside
    /// AES, the real one) and its CRC. None when the archive doesn't list.
    pub fn zip_records(bytes: &[u8]) -> Option<Vec<(u32, u16, u32)>> {
        let zip = crate::tools::archive::Zip::open(&bytes.to_vec()).ok()?;
        let listing = zip.listing().ok()?;
        Some(
            listing
                .entries
                .iter()
                .map(|entry| {
                    let method = if entry.lock == crate::tools::archive::Lock::Aes {
                        entry.aes_method.unwrap_or(u16::MAX)
                    } else {
                        entry.method
                    };
                    (entry.index, method, entry.crc)
                })
                .collect(),
        )
    }

    /// A member's entry and a contact's pin around the member's upgrade, by their links as the
    /// server's reply has them: what the reply says of the replaced keys (`upgraded_from_read`), and
    /// the verdicts of `entry_before_upgrade` and `entry_after_upgrade`. An error where the links are
    /// refused.
    pub fn entry_upgrade(
        entry: &crate::RosterMember,
        pin: &crate::PinKeys,
        links: &str,
    ) -> crate::CoreResult<(Option<crate::UpgradedFrom>, bool, bool)> {
        use crate::groups::roster_calls::larger_key::{entry_from_after, entry_from_before};
        let read = crate::identity_links_read(links.to_string())?;
        let from = crate::upgraded_from_read(links.to_string());
        let pinned = crate::key_commitment(pin.clone());
        let before = from.as_ref().zip(pinned);
        let before =
            before.is_some_and(|(from, pinned)| entry_from_before(entry, &pinned, read.clone(), from));
        Ok((from, before, entry_from_after(entry, pin, read)))
    }

    /// A stand-in's take-over, read and written, which the apps only meet inside a chain.
    pub fn parse_takeover(bytes: &[u8]) -> Option<crate::GroupKeySuccession> {
        crate::groups::groups::parse_takeover(bytes).ok()
    }
    pub fn takeover_statement(takeover: &crate::GroupKeySuccession) -> Option<Vec<u8>> {
        crate::groups::groups::takeover_bytes(takeover).ok()
    }

    /// The parts a statement's bytes hold, or none when the grammar refuses them.
    pub fn parse_statement(bytes: &[u8]) -> Option<Vec<Value>> {
        crate::primitives::canonical::parse_statement(bytes, "statement").ok()
    }

    /// The bytes of a statement made of `parts`, or none when the grammar refuses them.
    pub fn encode_statement(parts: &[Value]) -> Option<Vec<u8>> {
        crate::primitives::canonical::encode_statement(parts).ok()
    }

    /// A metadata statement in one of its three writer forms (`ordinary`,
    /// `saved`, `resealed`), or none when its fields are refused or the form is
    /// another; the rekeyed form is `metadata_rekeyed_statement`.
    pub fn metadata_statement_as(
        form: &str,
        statement: &crate::MetadataStatement,
        envelope: &[u8],
    ) -> Option<Vec<u8>> {
        crate::primitives::signatures::metadata_statement_as(form, statement, envelope)
    }

    /// A version statement in one of its three writer forms; see [`metadata_statement_as`].
    pub fn version_statement_as(
        form: &str,
        statement: &crate::VersionStatement,
        envelope: &[u8],
    ) -> Option<Vec<u8>> {
        crate::primitives::signatures::version_statement_as(form, statement, envelope)
    }

    /// A version record of content suite 4 that holds these bytes, whatever they say, as a reader opens it, or none
    /// (content_v4.rs).
    pub fn version_record_v4(body: &[u8]) -> Option<crate::ContentKey> {
        let id = |at: u8| format!("{at}{at}111111-1111-4111-8111-111111111111");
        let ctx = crate::VersionContext {
            workspace_id: id(1),
            node_id: id(2),
            version_id: id(3),
            object_id: id(4),
        };
        let aad = crate::drive::drive::version_context(&ctx, 4).ok()?;
        let envelope = crate::primitives::envelope::seal(&[7; 32], body, &aad).ok()?;
        crate::version_open(ctx, 4, vec![7; 32], envelope, None).ok()
    }

    /// An upload under a key and a nonce of the target's (upload_sealing.rs), which no app can choose.
    pub fn upload_sealer(
        key: Vec<u8>,
        nonce: Vec<u8>,
        file: crate::UploadFile,
    ) -> crate::CoreResult<std::sync::Arc<crate::UploadSealer>> {
        crate::UploadSealer::under(key, nonce, file)
    }

    /// What a photo index's bytes say, or none for one that is thrown away (photo_index.rs).
    pub fn photo_index(body: &[u8]) -> Option<Value> {
        crate::drive::photo_index::read_for_fuzzing(body)
    }

    /// A `photo` value whose body is these bytes, whatever they say (photo.rs).
    pub fn photo_seal_body(body: &[u8], content_key: &[u8], ctx: &crate::PhotoContext) -> Option<String> {
        crate::drive::photo::seal_body(body, content_key, ctx, &[0; 24]).ok()
    }

    /// What a family folder keeps of its links, read and written again ("later" for a newer app's), or none.
    pub fn add_links_document(text: &str) -> Option<Value> {
        use crate::drive::add_links_document::{read_add_links, write_add_links, ReadAddLinks};
        match read_add_links(text) {
            ReadAddLinks::Unreadable => None,
            ReadAddLinks::Later => Some("later".into()),
            ReadAddLinks::Here(links) => {
                let written = write_add_links(&links);
                assert_eq!(read_add_links(&written), ReadAddLinks::Here(links), "written, it reads the same");
                Some(written.as_str().into())
            }
        }
    }

    /// What a sender's device said of a file, as opened, or none.
    pub fn drop_details(bytes: &[u8]) -> Option<crate::DropDetails> {
        crate::drive::add_files::read_details(bytes)
    }

    /// What a link's maker reads of a box that holds these bytes, sealed as a visitor's page could (add_files.rs).
    pub fn sent_box(plain: &[u8], content_suite: u32) -> crate::CoreResult<crate::OpenedDrop> {
        crate::drive::add_files::open_for_fuzzing(plain, content_suite)
    }

    /// A `photo` value's body, or none when it doesn't open or is a later app's.
    pub fn photo_open_body(value: &str, content_key: &[u8], ctx: &crate::PhotoContext) -> Option<Vec<u8>> {
        crate::drive::photo::body_of(value, content_key, ctx)
    }

    /// An envelope's plaintext exactly as sealed, under `key` and `aad`, or none.
    pub fn plaintext(key: &[u8], envelope: &[u8], aad: &[u8]) -> Option<Vec<u8>> {
        crate::primitives::envelope::open(key, envelope, aad).ok()
    }

    /// An envelope's plaintext under its opening key (an origin key), or none.
    pub fn origin_plaintext(origin_key: &[u8], envelope: &[u8], aad: &[u8]) -> Option<Vec<u8>> {
        crate::primitives::envelope::open_with_opening_key(origin_key, envelope, aad).ok()
    }

    /// A metadata envelope's associated data, or none when its fields are refused.
    pub fn metadata_aad(ctx: &crate::MetadataContext) -> Option<Vec<u8>> {
        crate::drive::drive::metadata_context(ctx).ok()
    }

    /// A version envelope's associated data in `suite`, or none when its fields are refused.
    pub fn version_aad(ctx: &crate::VersionContext, suite: u32) -> Option<Vec<u8>> {
        crate::drive::drive::version_context(ctx, suite).ok()
    }
}

#[cfg(feature = "uniffi")]
uniffi::setup_scaffolding!();

/* Only crates/uniffi-core-patched has `write_vec`: without it a file's bytes would cross to the apps one by one, and
cargo only warns when a patch isn't used. A UniFFI upgrade stops here; PATCH.md in that folder says what to do. */
#[cfg(feature = "uniffi")]
const _: fn(Vec<u8>, &mut Vec<u8>) = <u8 as uniffi::Lower<()>>::write_vec;
