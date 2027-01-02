//! What a HushOS client does, decided once for every app that is not the web:
//! which page of changes to ask for, what to keep on disk, and which rows to
//! open in what order (`docs/client-design.md`). And what becomes of a change
//! made in the computer's file manager ([`save_over`]).
//!
//! No I/O lives here, and no keys. A session hands the app a step
//! ([`FeedStep`]), the app does it and answers ([`FeedAnswer`]), and the next
//! step follows. The app may be stopped between any two steps: whatever it
//! committed is whole, and the next session starts from there.
//!
//! `hushos-core`, below this crate, seals, opens and checks.
#![forbid(unsafe_code)]

#[cfg(feature = "uniffi")]
mod bindings;
mod disk;
mod feed;
mod mirror;
mod page;
mod tree;

pub use disk::{conflict_name, free_name, same_name, save_over, stays_on_disk, Published, SaveOver};
pub use feed::{Change, Failure, Feed, FeedAnswer, FeedError, FeedStep, OpenRow, SyncReport};
pub use mirror::{MirrorBatch, MirrorRow, MirrorState, RowKind, RowShape};
pub use tree::{Place, Standing};

#[cfg(feature = "uniffi")]
uniffi::setup_scaffolding!();

/* The UniFFI built is the one with crates/uniffi-core-patched, as in hushos-core's lib.rs. */
#[cfg(feature = "uniffi")]
const _: fn(Vec<u8>, &mut Vec<u8>) = <u8 as uniffi::Lower<()>>::write_vec;
