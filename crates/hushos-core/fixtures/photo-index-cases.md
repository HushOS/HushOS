# photo-index-cases.json

The photo index: what Photos draws from before the tree is open (`docs/photos-design.md` 4.2). One for each space on a device, the person's own drive and each family's folder. It's a copy of what the tree says, so it's thrown away and built again whenever anything about it doesn't fit. It never leaves the device, and no two apps share one: another layout costs a rebuild and nothing else.

The web's half is `packages/crypto/src/drive/photo-index.ts` and `photo-index-seal.ts`; what goes along with a photo is in `apps/web/src/lib/photos/timeline.ts`. The phones' is `drive/photo_index.rs` and `drive/photo_timeline.rs` in the core. Both read the same file and give the same answers.

- `bun run --cwd packages/crypto fixtures:photo-index` writes the file. Nothing in it is random.
- The bytes are put together by `make_photo_index_cases.py`, a third implementation. What the timeline shows, and in which order, is stated there by hand.

## The bytes

Big-endian. A head of 16 bytes, 80 bytes for each photo in no set order, then zeros up to the next 64 KiB (65,536 bytes), so that a locked device doesn't say how many photos it has.

| Head | What                                                                      |
| ---- | ------------------------------------------------------------------------- |
| 0    | layout, 1                                                                 |
| 1-3  | zero                                                                      |
| 4-7  | how many photos                                                           |
| 8    | how many earlier account keys mark 8 was worked out with (rule 4), 0 to 8 |
| 9-15 | zero                                                                      |

| Photo | What                                                                                                                                         |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 0-15  | the file's id                                                                                                                                |
| 16-31 | its current version's id                                                                                                                     |
| 32-35 | the number of its sealed details (`metadataVersion`)                                                                                         |
| 36    | kind: 2 picture, 3 video                                                                                                                     |
| 37    | marks: 1 shown, 2 has a thumbnail, 4 edited, 8 one's own, 16 one's own and in Yours (rule 8). The other three are free                       |
| 38    | taken: 0 not known, 1 the bytes have no time, 2 local time and offset, 3 local time alone, 4 UTC alone                                       |
| 39    | place: 0 not known, 1 none there, 2 a point                                                                                                  |
| 40-47 | that time in milliseconds, as if the clock's reading were UTC's. With 0 or 1: when the file was last changed, a moment                       |
| 48-49 | with 2: the offset, in minutes east                                                                                                          |
| 50    | pair: 0 not known, 1 none, 2 a Live Photo's still, 3 its video, 4 a RAW, 5 its JPEG. From 6 on it's free: a burst's id would go in 64-79 too |
| 51    | zero, free                                                                                                                                   |
| 52-59 | latitude and longitude, in millionths of a degree                                                                                            |
| 60-63 | a video's length in milliseconds, 0 for not known                                                                                            |
| 64-79 | the pair's id                                                                                                                                |

A state an app doesn't know reads as not known.

**Not in it:** names, keys and fingerprints; the order and the months, which hang on where the device's clock is.

## Sealed

`[1][24-byte nonce][XChaCha20-Poly1305 of the bytes above]`.

- **Key:** HKDF-SHA-256 of the account's key, salt 32 zero bytes, info the compact JSON `["hushos/photo-index/v1",userId,workspaceId]`.
- **Associated data:** `["hushos/photo-index",1,userId,workspaceId]`.
- **Refused whole,** and built again: one that doesn't open (cut, changed, another account's, another space's, sealed before the account's keys were replaced), one of another layout, one whose length isn't what its number of photos makes, and one with a photo in it twice (`refused`).

`index` in the file has the bytes' length and digests, before and after sealing, under `root` and `nonce`.

## Rules

1. **What is in it:** every file in the tree that is a picture or a video by its name and type (`readPhoto`'s `kindOf` on the web, `photo_said.rs` in the core), that opened, and that is neither in the Trash nor below a folder that is.
2. **When an entry is made again:** when the version's id or the number of the sealed details is another. Only then is the file's `photo` value opened. An app that learns to read more of that value raises the layout. Where the value couldn't be asked about at all (its key isn't there), the number is written as 0, and the next start asks again.
    - Until the new value is read (`rereads`) the photo is drawn as it was, and whether it's shown goes by the name, the type and the folder it had then: what the tree says now and what the entry says are of two files. One that was never read isn't in the timeline before it is.
    - A value that comes back when the file has changed again, or is gone, says of what it was. It's dropped, and the file read as it is now.
3. **What an entry says** (`files`): what the `photo` value says, whoever sealed it. Without one, or with one that doesn't open here, nothing is known, and the photo stands at the day its file was last changed: `modified` in its sealed details, else when its version was made (`createdAt`, else `readyAt`). Never the server's `updatedAt`, which a move changes too.
4. **One's own** (mark 8): this account sealed the value. Under the present key its tag is enough. Under an earlier key it isn't: whoever had that key can still make one. Then the version must have this account's own ordinary signature too, checked, and never one from a key change. The earlier keys come with the backup record, maybe after the index was made. So the head has how many it was made with: a device that knows another number opens the values again that aren't its own. After a key change in the space, what counted by an earlier key is worked out again. The web knows none yet and writes 0.
5. **Shown** (mark 1, `shown`) hangs on more than the file: its folder, its pair and the backup record. So it's kept only for drawing before the tree is open. A device with the tree works it out again for every photo, and never goes by the one it finds.
    - Videos, and JPEG, HEIC and RAW pictures, always are, by name or by type. That list (`CAMERA`) is the whole of it. Any other picture, also of a format this app has never heard of, is when it says when it was taken, is below a folder a phone of this person's backs up to, or is right in an album, where somebody put it.
    - It says when with byte 38 at 2, 3 or 4. A state added later (`laterTime` in the file is written over byte 38) isn't one until the app knows it.
    - Of a Live Photo's still and video, and of a RAW and its JPEG, the still and the JPEG stand for both, where both are in one folder. Halves of other kinds that share an id hide nothing.
6. **Nothing is brought back.** What the index has and the tree doesn't goes from it as soon as the tree is open. Until then a photo in it may be drawn, and nothing can be done with it.
7. **The order** (`timeline`), newest first: by the clock's reading where the photo was taken (2 and 3), and by this device's clock at that moment for the rest. Of one moment, by id, the lowest first. The months are counted along it. `zone` in the file is this device's: from each moment on, that many minutes east. Before the first of them, the part without a moment, or UTC.
8. **Yours and a family's:** the own drive's timeline takes marks 1, and a family's with 1 and 16 both. A family's own timeline takes 1. `wanted` in the file is what an entry must have.
    - Mark 16 (`yours`) is one's own (8), but for one right in an album (`album` in `album-cases.json`): that is a copy of what Yours has, and would stand there twice. One in an album that a phone of this person's backs up to is no copy, and has it.
    - Like 1 it hangs on the folder, so a device with the tree works it out again for every photo.
9. **What goes along with a photo** (`halves`) where it's moved, copied, downloaded or deleted: the video of a Live Photo, the RAW of a JPEG. Only what is certainly its own, as a video left behind is a small thing and another photo's in the Trash isn't.
    - A copy of a pair has the number of the first. So the files of one number in one folder count. Two alone are a pair, whatever they're called. Of more, two are when their names before the ending are the same but for case, and nobody else among them has it.
    - Two alone need that name too while photos are still to be read, or the tree is being walked again (`reading`): the rest of them may be missing.
    - None at all while a file of that number isn't known here (`unknown`), unless it is a video or a RAW that's in the timeline itself (`shown`). None where either was replaced or renamed since it was read (`now`).
    - A half alone is a photo, or a video, like any other.
    - Before anything is done, the app asks the tree: both still there, outside the Trash, and confirmed by the server.
