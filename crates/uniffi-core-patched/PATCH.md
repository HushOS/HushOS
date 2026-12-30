# uniffi_core 0.33.0, with one change of ours

This is Mozilla's `uniffi_core` 0.33.0 as published on crates.io (MPL-2.0, `LICENSE`). The root `Cargo.toml` puts it in place of the published one (`[patch.crates-io]`).

## What is changed, and why

UniFFI passes a `Vec<T>` between the apps and Rust item by item, also when the items are bytes. For a file's 8 MiB chunk that took more time than encrypting it.

- `src/ffi_converter_traits.rs`: `Lift` and `Lower` have a method for a whole list (`try_read_vec`, `write_vec`). Unless a type says otherwise, it is the loop that was there.
- `src/ffi_converter_impls.rs`: `Vec<T>` calls these methods, and `u8` alone has its own, which copy the bytes in one piece. A length the buffer doesn't hold is refused before memory is asked for.

The bytes that cross are the same, so the generated Swift and Kotlin are too. `crates/hushos-core/tests/bytes_over_uniffi.rs` holds it to that.

## How to check it

From the repository's root. The first command must say OK, the last must show the two files above, and `LICENSE` and `PATCH.md` as ours alone.

```sh
mkdir -p .scratch/uniffi && curl -fsSL https://static.crates.io/crates/uniffi_core/uniffi_core-0.33.0.crate -o .scratch/uniffi/core.crate
echo "dcc9bbafb4b538edcfd917ad8d3cc3ad2475fe05d6da7992df17558421d9a9a3  .scratch/uniffi/core.crate" | shasum -a 256 -c
tar -xzf .scratch/uniffi/core.crate -C .scratch/uniffi
diff -ru .scratch/uniffi/uniffi_core-0.33.0 crates/uniffi-core-patched
```

## A UniFFI upgrade

Every `uniffi` in the workspace is pinned to `=0.33.0`. With another release cargo would leave this folder out and only warn, so `crates/hushos-core` and `crates/hushos-client`, each for the UniFFI it is built with, don't compile without the change.

- If the new release copies a `Vec<u8>` in one piece itself: delete this folder, its two entries in the root `Cargo.toml`, the check in `lib.rs` of `crates/hushos-core` and of `crates/hushos-client`, and the line in the formatter's settings (`packages/config`). Keep the test.
- If not: put the new release's files here, make the same change, and correct the version in this file and in every pin.
