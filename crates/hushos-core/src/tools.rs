//! File tools: zip and tar archives, images to PDF, image conversion, PDF pages, text and table editing, and the decrypting reader and run control they share.

pub(crate) mod archive;
pub(crate) mod compress;
pub(crate) mod extract;
pub(crate) mod image_convert;
pub(crate) mod image_crop;
pub(crate) mod image_details;
pub(crate) mod image_edit;
pub(crate) mod image_marks;
pub(crate) mod images_pdf;
pub(crate) mod pdf_tools;
pub(crate) mod photo_info;
pub(crate) mod photo_said;
pub(crate) mod table_edit;
pub(crate) mod tar;
pub(crate) mod text_edit;
pub(crate) mod video_info;
// `tools::tools` on purpose: the group is named after the module it grew from.
#[allow(clippy::module_inception)]
pub(crate) mod tools;
