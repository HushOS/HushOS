//! Sealing a part for upload, measured. `cargo run --release -p hushos-core --example upload_times`: times. With
//! `pieces <file>` or `whole <file>`, one part through that new file, for a look at the process's memory (`/usr/bin/time -l`):
//! iOS ends a Files extension at 20 MB.

use hushos_core::*;
use std::io::{Read, Write};

const CHUNK: usize = 8 << 20;
const PIECE: usize = 256 << 10;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [way, path] = args.as_slice() else {
        let PartTimes { sealed, checked, in_pieces } = part_times(20).unwrap();
        let ratio = |time: u64| time as f64 / sealed as f64;
        println!("suite 3 sealed: {sealed} us");
        println!("suite 4 sealed, opened, hashed: {checked} us, {:.2} times", ratio(checked));
        println!("suite 4 in pieces: {in_pieces} us, {:.2} times", ratio(in_pieces));
        return;
    };
    let in_pieces = match way.as_str() {
        "pieces" => true,
        "whole" => false,
        _ => panic!("either `pieces` or `whole`, not `{way}`"),
    };
    // One that is there already is somebody's.
    let mut file = std::fs::File::create_new(path).unwrap();
    let upload = UploadSealer::new(UploadFile {
        workspace_id: "11111111-1111-4111-8111-111111111111".into(),
        object_id: "44444444-4444-4444-8444-444444444444".into(),
        plaintext_size: CHUNK as u64,
        thumbnail: None,
        part_hashes: None,
    })
    .unwrap();
    if !in_pieces {
        return file.write_all(&upload.part(0, vec![7; CHUNK]).unwrap()).unwrap();
    }
    let writer = upload.part_writer(0).unwrap();
    for _ in 0..CHUNK / PIECE {
        file.write_all(&writer.seal(vec![7; PIECE]).unwrap()).unwrap();
    }
    while let Some(more) = Some(writer.rest().unwrap()).filter(|more| !more.is_empty()) {
        file.write_all(&more).unwrap();
    }
    let (check, mut file) = (writer.check().unwrap(), std::fs::File::open(path).unwrap());
    loop {
        let mut piece = vec![0; PIECE];
        let read = file.read(&mut piece).unwrap();
        if read == 0 {
            break;
        }
        piece.truncate(read);
        check.take(piece).unwrap();
    }
    check.finish().unwrap();
}
