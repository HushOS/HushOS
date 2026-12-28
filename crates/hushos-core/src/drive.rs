//! Drive: grants, nodes, metadata and version envelopes, content chunks, shares, links and their notes, links that take files, links that edit, reports, folder colours, photo albums, what a record says of its file, the files a phone keeps sealed, who may see what a phone backs up, what a clean-up made, kept keys and a file's past keys.

pub(crate) mod add_files;
pub(crate) mod add_links;
pub(crate) mod add_links_document;
pub(crate) mod album;
pub(crate) mod backup_large;
pub(crate) mod backup_photo;
pub(crate) mod backup_record;
pub(crate) mod backup_run;
pub(crate) mod backup_send;
pub(crate) mod backup_waiting;
pub(crate) mod batch;
pub(crate) mod chunk_opening;
pub(crate) mod chunk_sealing;
pub(crate) mod colour;
pub(crate) mod content_root;
pub(crate) mod content_v4;
pub(crate) mod device_copies;
// `drive::drive` on purpose: the group is named after the module it grew from.
#[allow(clippy::module_inception)]
pub(crate) mod drive;
pub(crate) mod free_name;
pub(crate) mod history;
pub(crate) mod kept;
pub(crate) mod link_note;
pub(crate) mod link_writer;
pub(crate) mod links;
pub(crate) mod look;
pub(crate) mod made;
pub(crate) mod past;
#[cfg(feature = "fixtures")]
pub(crate) mod past_cases;
pub(crate) mod photo;
pub(crate) mod photo_index;
pub(crate) mod photo_timeline;
pub(crate) mod record_signature;
pub(crate) mod replaced;
pub(crate) mod reports;
pub(crate) mod reports_v3;
pub(crate) mod ring;
pub(crate) mod share_form;
pub(crate) mod shares;
pub(crate) mod shares_v3;
pub(crate) mod short_text;
pub(crate) mod signed_records;
pub(crate) mod stored_file;
pub(crate) mod walk_looks;
