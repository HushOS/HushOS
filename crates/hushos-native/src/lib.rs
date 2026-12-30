//! The one library a native app loads. It holds `hushos-core`, which seals,
//! opens and checks, and `hushos-client`, which decides what a client does
//! next. Two Rust libraries in one app would each bring the standard library,
//! and an iPhone app would not link.
//!
//! Nothing is written here. Each crate keeps its own Swift and Kotlin
//! (`uniffi.toml`), which the apps' `build-core.sh` generate from this library.
#![forbid(unsafe_code)]

#[cfg(all(target_arch = "aarch64", not(chacha20_force_neon)))]
compile_error!(
    "The file cipher would run without NEON. .cargo/config.toml turns it on, but a RUSTFLAGS in the environment \
     replaces that: add --cfg chacha20_force_neon to yours."
);

/* Only crates/uniffi-core-patched has `write_vec`: without it the apps' file bytes would cross one by one, and cargo
only warns when a patch isn't used. A UniFFI upgrade stops here; PATCH.md in that folder says what to do. */
const _: fn(Vec<u8>, &mut Vec<u8>) = <u8 as uniffi_core::Lower<()>>::write_vec;

hushos_core::uniffi_reexport_scaffolding!();
hushos_client::uniffi_reexport_scaffolding!();
