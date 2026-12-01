//! libwebp's C, compiled by Apple's clang for iOS, probes its larger stack frames with
//! `___chkstk_darwin`, which lives in compiler-rt's builtins. Xcode links those into the app, so the
//! core's static library needs nothing; rustc's link of the core's own dylib (a crate type the
//! Android and desktop builds use) doesn't add them. So for iOS they are named here for linking
//! only (`-bundle`): never copied into the static library the app links.

use std::process::Command;

fn main() {
    let target = std::env::var("TARGET").unwrap_or_default();
    let (sdk, runtime) = match target.as_str() {
        "aarch64-apple-ios" => ("iphoneos", "ios"),
        "aarch64-apple-ios-sim" | "x86_64-apple-ios" => ("iphonesimulator", "iossim"),
        _ => return,
    };
    let output = Command::new("xcrun")
        .args(["--sdk", sdk, "clang", "-print-resource-dir"])
        .output()
        .expect("xcrun finds Apple's clang");
    let resources = String::from_utf8(output.stdout).expect("a path");
    println!("cargo:rustc-link-search=native={}/lib/darwin", resources.trim());
    println!("cargo:rustc-link-lib=static:-bundle=clang_rt.{runtime}");
}
