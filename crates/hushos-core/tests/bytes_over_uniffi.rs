//! Bytes as they cross between the apps and the core: a length (`i32`, big endian), then the bytes. What
//! crates/uniffi-core-patched changes in UniFFI (PATCH.md there) keeps to this, and to what is refused.
#![cfg(feature = "uniffi")]

use uniffi::{Lift, Lower, RustBuffer};

fn wire(length: i32, bytes: &[u8]) -> Vec<u8> {
    [&length.to_be_bytes(), bytes].concat()
}

fn lift<T: Lift<(), FfiType = RustBuffer>>(wire: Vec<u8>) -> Option<T> {
    T::try_lift(RustBuffer::from_vec(wire)).ok()
}

fn lower<T: Lower<(), FfiType = RustBuffer>>(value: T) -> Vec<u8> {
    T::lower(value).destroy_into_vec()
}

#[test]
fn bytes_cross_as_they_are() {
    for length in [0, 1, (8 << 20) + 16] {
        let bytes: Vec<u8> = (0..length).map(|at| (at % 251) as u8).collect();
        let wire = wire(length, &bytes);
        assert!(lift::<Vec<u8>>(wire.clone()).as_ref() == Some(&bytes), "{length} bytes to the core");
        assert!(lower(bytes) == wire, "{length} bytes to the app");
    }
    // Several in one buffer, an empty one between them: each ends where the next begins.
    let list = vec![vec![1, 2, 3], vec![], vec![4]];
    let wires = [vec![0, 0, 0, 3], wire(3, &[1, 2, 3]), wire(0, &[]), wire(1, &[4])].concat();
    assert_eq!(lift::<Vec<Vec<u8>>>(wires.clone()), Some(list.clone()));
    assert_eq!(lower(list), wires);
}

#[test]
fn a_length_that_is_not_the_bytes_own_is_refused() {
    for (length, bytes) in [(-1, 3), (i32::MIN, 3), (i32::MAX, 3), (4, 3), (1, 0), (2, 3), (0, 1)] {
        assert_eq!(lift::<Vec<u8>>(wire(length, &vec![7; bytes])), None, "{length} said of {bytes}");
    }
    for short in 0..4 {
        assert_eq!(lift::<Vec<u8>>(vec![0; short]), None, "{short} bytes of a length");
    }
}
