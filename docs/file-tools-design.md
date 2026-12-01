# File tools: archives, PDFs and images

This document fixes how HushOS works on files without them leaving the device decrypted: browsing and extracting zip and tar archives, compressing a selection into a zip, turning images into a PDF, merging, splitting and rearranging PDFs, and converting images, HEIC included. It is written against [drive-design.md](drive-design.md) and [editing-design.md](editing-design.md), and shares that design's save path, image pipeline, workers and large-file card rather than building second ones. iOS and Android follow later.

Everything happens on the device. The server never opens an archive, never converts anything and never renders anything: a tool's result reaches it as new encrypted files (or, for page edits, a new encrypted version), through the upload pipeline that exists today.

Decisions settled with the owner (2026-10-19): the whole milestone, features (a) to (g) below, one pull request each; editing milestone 1 is built alongside it in the order of section 8. The numbers in section 3 and the remaining choices are this note's proposals; the questions the owner still has to answer are listed at the end.

## Principles

- **Plaintext stays in memory.** Decrypted bytes, inflated entries and produced files live in memory and blob URLs only, never in IndexedDB, Cache Storage, the origin private file system or anywhere else on disk. This is the preview engine's rule (`lib/viewers/previews.ts`, drive-design.md "Viewers") applied to tools.
- **A tool makes something new.** The source is never changed. Results are new files beside it, except page edits of one PDF (rotate, reorder, remove), which can save a new version as editing does.
- **Hostile input is the normal case.** An archive or PDF can come from anyone through a share or a link. Every limit is enforced on the bytes as they are produced, not only on what the file claims about itself.
- **All or nothing.** A run that is cancelled, refused or fails part-way leaves nothing it made, in Drive or on the device.
- **Nothing loads that the drive doesn't need.** Every engine is a lazy chunk; the drive shell does not grow.

## 1. Scope

Each feature is one pull request, in this order.

### (a) Browse zip archives by range

A zip opens in the viewer as a list: folders to open, files with size and date, a breadcrumb. Any size, because nothing is read but the central directory and the entry asked for.

- **Reading.** `@zip.js/zip.js` over a custom `Reader` whose `readUint8Array(offset, length)` is the download engine's `FileReader.read` (`packages/drive/src/downloads.ts`), which fetches and decrypts the 8 MiB chunks that cover the range. The central directory is found from the end: the end-of-central-directory record in the last 64 KiB plus 22 bytes, then the ZIP64 locator and record when present. ZIP64 is supported.
- **Small archives** (up to `PREVIEW_LIMITS.document`, 16 MiB) are read whole and remembered like a PDF, so their reads look like a download; larger ones are read by range.
- **Per entry:** Preview (through the existing viewers, fed by an in-memory `FileReader` over the inflated bytes, with the kind's limit from section 3) and Download (streamed through the download sinks: service worker, File System Access, blob). An entry stored without compression or encryption is read by range from the archive and has no size limit for preview or download.
- **Methods.** Stored, Deflate and Deflate64 open. Deflate64 was checked when the version was pinned (2026-11-17): zip.js 2.24.0 decodes it with its JavaScript inflater (the browser's `DecompressionStream` has no Deflate64), and the core with the `deflate64` crate (it decodes every entry itself, without the `zip` crate); `basic.zip`'s `deflate64.txt` holds both to it. BZip2, LZMA, Zstandard, PPMd and the rest are listed with "This item uses a kind of compression HushOS can't open. Download the archive to open it on your computer."
- **Names.** UTF-8 when the entry's flag says so or the Unicode path extra field (0x7075) is present and its CRC matches; otherwise strict UTF-8 if it decodes, else CP437. Names are shown as decoded; the path rules in section 3 apply when extracting.
- **Password-protected zips.** WinZip AES (AE-1, AE-2) and traditional ZipCrypto entries are listed with "Needs a password". **Decision: HushOS opens both with a password** typed in the viewer. The password is held in the archive worker for as long as the archive is open and dropped on close or lock; it is never stored. AES entries are shown only after their authentication code checks out, so a wrong password that passes the two-byte check never shows garbage. A typed password is tried on the entry it was asked for first, then on the archive's other locked entries (at most three entries and 32 MiB read); an entry is inflated in full to prove it only when it declares at most 16 MiB within the 200:1 declared ratio, so no unlock inflates a bomb, and when no entry qualifies the password verifier alone decides (AES's two bytes, ZipCrypto's one check byte). ZipCrypto is weak, but reading it protects nothing less than leaving the file locked; HushOS never **creates** password-protected zips (see (f)). Archives whose central directory is itself encrypted (PKWARE strong encryption) are refused: "This archive's list of contents is encrypted. HushOS can't open it."
- **Archives inside archives** are listed as files and are not opened in place: "Extract it first, or download it." This removes nested-archive bombs from browsing altogether.
- **Mac resource entries** (`__MACOSX/` and AppleDouble `._` files beside their originals) are hidden, with a count at the foot of the list.

### (b) Images to PDF

Select images, choose **Convert**, then **One PDF**. The dialog shows the images as a row of thumbnails to drag into order, a page size and margins, and the file name.

- **Engine:** `@cantoo/pdf-lib` in a worker (the owner's decision; "As built: (b)" below).
- **JPEG** is embedded as it is, without re-encoding. EXIF, XMP and IPTC segments are cut out losslessly; the colour profile (APP2) and Adobe marker (APP14) are kept. A PDF reader shows no image metadata, so location riding along inside a PDF would be invisible to the person; the dialog says "Location, camera and other photo details are left out." An EXIF orientation other than upright is applied by rotating the image on the page, not by re-encoding it.
- **PNG** is embedded as PNG, transparency included.
- **HEIC, WebP, AVIF, GIF (first frame), BMP** go through the image module (section 2) to JPEG at quality 92, or PNG when there is transparency.
- **Page size:** Fit to each image, A4 or US Letter (default Letter where the browser's locale region is US or CA, A4 elsewhere), each page turned to match its image; margins none or 12 mm.
- **Output:** a new file in the folder, named after the first image with `.pdf`, editable before saving.

### (c) PDF tools

PDFs get **Edit pages**: thumbnails of every page (pdf.js, already in the app) with rotate, drag to reorder, remove, and split. Selecting several PDFs opens the same dialog with all their pages in order, which is merging. **Save as images** is in the same dialog.

- **Engine:** `pdf-lib` for structure (copying pages, `/Rotate`, removing pages), pdf.js for thumbnails and for rendering pages to images.
- **Rotate** sets the page's `/Rotate` and is lossless. **Reorder, remove, split and merge** copy pages into a new document.
- **Saving.**
    - Rotate, reorder and remove on one PDF offer **Save as a new version** (default for owners and editors) or **Save as a new file**.
    - Split makes one file per range ("Report (pages 1–3).pdf") or per page ("Report (page 4).pdf").
    - Merge makes "\<first name\> (merged).pdf".
    - Save as images makes a new folder "\<name\> (images)" with "page 001.png" onwards: PNG or JPEG, at 150 dpi by default or 300 dpi.
- **Refusals and warnings.**
    - A PDF with a password (an `/Encrypt` dictionary) is refused: "This PDF has a password. Remove it in another app, then try again." pdf-lib cannot write one back, and silently dropping the protection would be worse.
    - A PDF with a digital signature (a `/Sig` field with a `/ByteRange`) warns before saving: "Its digital signature won't be valid in the new file."
    - Bookmarks and form fields do not survive copying pages reliably; when the source has an outline or an AcroForm, the dialog says "Bookmarks and form fields may not carry over."

### (d) Extract an archive into a new folder

**Extract** on a zip (and, after (g), a tar) makes a new folder beside it, named after the archive without its extension ("Photos.zip" becomes "Photos", "site.tar.gz" becomes "site", with " (2)" if taken). The archive's tree is recreated inside it.

- Always a **new folder**. There is no "extract here" merging into an existing folder in this milestone, so name clashes happen only at the top, where the new folder's name gets the next free number.
- Entries are inflated in the archive worker one at a time and handed to the save path (section 2), with at most 512 MiB of produced plaintext waiting for upload at once. The next entry is inflated only when uploads have drained below that.
- An entry too large to hold whole (past 256 MiB on the web, a sixteenth of memory on a phone) **streams**: it is inflated, sealed a chunk at a time and uploaded as it comes, its upload begun at the size the central directory declares. Only the pieces in flight are held and counted. The count and the CRC (or AES code) are checked as it streams; an entry that comes short, runs long or fails its check aborts its upload, so nothing of it is kept, and the run fails as damage. A streamed entry is read once: it never resumes after a reload, and an upload that would have to start over fails the run.
- Before anything is created, the central directory is checked against the caps in section 3, and quota against the declared sizes. While inflating, every cap is checked again on the real bytes.
- Every rule of section 3 applies; refused entries (links, special files) are named in the run's summary.

### (e) Image conversion

Images get **Convert**: to JPEG, PNG or WebP, optionally resized (longest side 1024, 2048 or 4096 pixels, or a custom size, never enlarged), and **One PDF** from (b). Several images convert in one run, one at a time.

- **Engine:** the image module (section 2), shared with editing's image editor: `wasm-vips` in a worker for decoding, resizing and encoding, so the colour profile is kept, 48 MP photos fit on an iPhone, and WebP encodes in Safari, which canvas cannot do. Canvas is used only to draw the dialog's preview.
- **HEIC decoding.** WebKit decodes HEIC natively and is used where it can. Elsewhere a WebAssembly build of libheif with libde265, loaded on first use, decodes to pixels and the colour profile, which go to `wasm-vips` for everything after. The stock `wasm-vips` build reads HEIF only as AVIF, as far as is known (see the open questions).
- **Metadata.** The output keeps the source's EXIF with the orientation baked in and reset to upright, and keeps the colour profile. The dialog offers **Remove location and camera details**, off by default, because converting is not editing and editing-design.md's rule is that nothing changes unasked.
- **Output:** beside the source, "IMG_0001.jpg" for "IMG_0001.HEIC" ("IMG_0001 (resized).jpg" when resized), with the next free number on a clash. JPEG at quality 92 with the source's chroma subsampling, as editing saves.

### (f) Compress a selection into a zip saved in Drive

**Compress** on any selection of files and folders makes one zip in the current folder: "\<name\>.zip" for one item, otherwise named as a download of the selection is ("\<folder name\>.zip", or "HushOS files.zip").

- **Engine:** `@zip.js/zip.js`'s writer in the archive worker. Deflate goes through the browser's `CompressionStream('deflate-raw')`. Files that are already compressed are stored, judged by extension: images, audio and video formats, archives, PDF, and Office files, which are zips themselves.
- **Contents:** UTF-8 names with the flag set, modification times from each file's metadata, empty folders as directory entries, ZIP64 where needed. No password, ever: the zip lives in Drive encrypted already, and ZipCrypto would only suggest protection it doesn't give.
- The walk is the download engine's (`downloads.ts`, the folder plan and its entries), reading each file decrypted in turn.
- **Downloads are unchanged:** they stay store-only through `client-zip`, streamed to disk. Compress exists to save a smaller file in Drive.

### (g) Browse tar and tar.gz

`.tar`, `.tar.gz` and `.tgz` open in the same archive list as (a), and extract after (d).

- **Parser:** HushOS's own, about two hundred lines, rather than a dependency.
    - ustar, pax (`x` per entry: `path`, `size`, `mtime`; `g` global records are ignored) and GNU long names (`L`, `K`), base-256 sizes, and the header checksum on every block.
    - Pax and long-name records are capped at 1 MiB.
- **Plain tar** is listed by reading each 512-byte header by range and skipping the data. An entry's data is stored, so preview and download read it by range at any size.
- **tar.gz** cannot seek. Listing streams the whole file once through `DecompressionStream('gzip')` in the archive worker, and opening an entry streams again from the start to that entry. Concatenated gzip members (pigz and others write them) must list completely; if the browser's stream stops after the first member, the parser falls back to `fflate`'s streaming `Gunzip`, already a dependency.
- `.tar.bz2`, `.tar.xz` and `.tar.zst` are not opened in this milestone: there is no native decompressor, and each would be another WebAssembly decoder.

### Out of scope

- **7z and RAR.** RAR is a proprietary format whose reference decoder's licence (UnRAR) forbids using it to recreate the compressor and does not fit AGPL-3.0. 7z's solid LZMA blocks must be decompressed from the start of a block to reach any file, which defeats browsing by range. A 7-Zip WebAssembly build is several megabytes and carries the same RAR code. "Download the archive to open it on your computer."
- **Office to PDF.** It needs a layout engine, which is editing's Office question (the ONLYOFFICE spike in editing-design.md). It waits for that answer and is not built twice.
- **Video and audio conversion.** ffmpeg compiled to WebAssembly is tens of megabytes, slow enough to run for minutes on a phone, bounded by memory well below the files people keep, and brings codec patent licensing with it. Media plays as it is today.

## 2. Shared pieces

### The save path: two modes, one queue

Editing and File tools write through one module over the transfer manager (`lib/drive/transfers/transfers.ts`, `packages/drive/src/transfers.ts`):

- **A new version of the same file.** Editing's save, and page edits of one PDF. It is `enqueue` with `replaces` and the version the work started from. A version race must not quietly become a conflict copy here, as a dropped file does today. The save aborts and offers editing's choices: Save on top, Save as a copy, Open theirs (editing-design.md, "Someone else saved first"). Since editing milestone 2a (editing-design.md, "As built: one version per session") the check is the server's: the begin names the version the work started from and the server's `stale` names the version current there; the device's own row no longer refuses anything.
- **A new file in a folder.** File tools' main case, and editing's "Save as a copy". The name is the next free one in the destination (`nextName`), shown before saving and editable. Results never replace an existing file and never ask the drop's replace-or-keep question.

What both modes add to the queue:

- **Uploads from memory.** A produced file is held as an `ArrayBuffer`, and goes through the engine's in-memory byte source beside `File` (`MemoryFile`, built for Save a copy; its buffers move to the worker, transferred, on first read). Results are not wrapped in a `Blob`: Chrome can page large Blobs to its profile directory, which would put plaintext on disk.
- **No stash, no journal rows with names.** Produced bytes are never written to the origin private file system (Save a copy seals what it stashes, since the change that followed question 5). The upload never resumes; an interrupted one starts over with fresh keys and nonce, which also keeps the journal's nonce rule trivially safe.
    - A run keeps one journal row with ids only: run id, workspace, output folder or output node ids, and time. No names and no bytes.
    - After a reload, that row lets the next open offer "Extracting into a folder was interrupted. Delete what was made?" naming the folder from its encrypted metadata.
    - Queued results are lost on reload, with "Run it again" (the source is still in Drive).
- **Quota before starting.** The run's outputs are estimated before anything is created and refused with the storage-full dialog when they don't fit the destination workspace's free space (allowance minus used minus reserved).
    - Each output is estimated as its padded ciphertext: the Padmé bucket of plaintext plus a 64 KiB thumbnail allowance, plus 16 bytes per chunk.
    - Where the size cannot be known before producing (conversion, compress), the estimate is the sources' total plus 1%.
    - The server's 402 at upload begin stays the backstop. A 402 mid-run stops the run and cleans up as a cancel does.
    - This code handles quota, so it gets a Vitest suite (AGENTS.md).
- **Signatures by source.** Each output is signed with `copySignatureForms` of its source (integrity-design.md, "Saved copies"): ordinary statements from a verified source, saved statements from a link, re-sealed statements from an Unverified one. An output made from several sources (merge, One PDF, compress) takes the weakest of them, so a zip of an Unverified file shows Unverified. A tool never launders a file's mark.
- **Family folders.** The destination's `refuseWrite` and `waitsForKeyChange` are asked once before the run starts, not per file. A family folder that is read-only or whose keys changed refuses the run; one waiting for a key change queues it.

### The image module: one engine, two entry points

One module, `lib/images/`, with a worker running `wasm-vips` (and the HEIC decoder, section 1 (e)):

- decode with orientation applied and the colour profile kept;
- operations: resize, crop, rotate, flip, composite;
- encode JPEG, PNG or WebP;
- strip metadata on request.

Editing's image editor (milestone 3: crop, annotate, redaction, removing location data) records operations and calls it on save. File tools' conversion, resize and One PDF call it directly. The limits are editing's: 100 megapixels and 64 MiB per image. Feature (e) builds the module; editing milestone 3 adds its editor on top and does not bring a second pipeline.

### Workers

- **Three tools workers.**
    - The archive worker: zip.js with its own workers turned off (`configure({ useWebWorkers: false })`, since it already runs in one), the tar parser, and inflate.
    - The PDF worker: pdf-lib. pdf.js keeps its existing worker.
    - The image worker: `wasm-vips` and the HEIC decoder, shared with editing.
- **They hold no keys.** The crypto worker keeps decrypting; a tools worker asks the page for byte ranges over a `MessagePort`, which the page answers from a `FileReader`, the pattern `serveMedia` uses for the player page.
- **One run at a time per tab.** A second run waits in the transfers panel ("Waiting for the extraction to finish"). Only runs that produce results take the slot (extract, convert, compress, page edits, Save as images). Browsing an archive and previewing an entry are viewers, not runs: they never wait behind a run, so a browse never waits behind a paused extraction (owner, 2026-11-17).
- **Cancel terminates the worker**, which frees its memory and its WebAssembly heap. An idle worker stops at once; Chromium lets one busy in a loop run for up to two seconds after `terminate()` before it forcibly stops it (measured in `e2e/tools-harness.spec.ts`). The next run's worker may start meanwhile, so two heaps can overlap for that long. Results the page still holds are detached on cancel, so a reference kept anywhere holds nothing, and every source is closed. A lock or a sign-out cancels every run, running or waiting (`cancelAllToolRuns`).
- **A watchdog.** A worker that reports no progress for 30 seconds is terminated and the run fails with "This file couldn't be processed." A malicious PDF or archive that loops a parser costs half a minute, not a hung tab. Time the worker spends waiting on the page (a range being fetched, a full upload budget) is not counted, and a range read does not start the clock over. The clock is brought up to date each second and one tick adds at most two seconds, so a tab the browser froze, or a phone app iOS or Android suspended, does not fail an honest run for time it never had. The cost is in a hidden tab: Chrome runs a background tab's timers about once a minute after a few minutes, so each tick adds at most two seconds a minute and the watchdog can take about fifteen minutes to stop a hung worker there. The hung worker spends that time on its own thread, not the page's.
- **The page trusts no worker.** A worker may have one result waiting for acceptance at a time, in order, each at most 256 MiB, its name at most 1,024 characters and its type at most 255 (plain strings: they are outside the budget, so never a way to carry bytes); a worker can't say it is done while a result waits; each result costs the budget at least 64 KiB, so even empty ones fill it: at most 8,192 results wait unreleased across the tab, so the save path releases each as it uploads it, never at the run's end; a run holds at most 10,000 results not yet released, and produces at most 10,000 results and 4 GiB in all (section 3's caps by default, held by the page; a run may set its own); two reads in flight and 64 MiB of them; a refusal is a code the page puts into words; and what it reports when done is a plain summary (no bytes: those come as results, under the budget), checked in one bounded walk of at most 10,000 values, 4,096 entries per array or object, 64 KiB of strings and no object met twice, so a value built to hold the page's thread is refused at once. A worker that breaks any of these fails its run. Every message from a worker (a result, progress, a read request) is read once at the boundary: only its checked numbers, strings and one checked buffer are copied into a fresh record, and nothing the page keeps (the result handed to the save path, its `release()`, a read in flight) reaches the message itself, so anything else it carried is garbage at once. A run that ends lets go of its sources (each closed: a memory source drops its bytes), its input and its WebAssembly, so a handle kept afterwards holds none of the decrypted file.
- **A tool's reader** (the download engine's reader in its tool mode) keeps the file's last chunk for the run, fetches its padding once, and fetches at most four times the object before every read fails, so a parser made to seek without end cannot download the file over and over. With two chunks cached beside the last, four times is plenty for a tool that reads in offset order, and that is what tools do: extraction visits entries in the order of their offsets in the archive, not the order of the central directory, and compress and page edits read each source front to back. A tool that jumps about a large file can fail the limit on an honest file.
- **Padding, on every client.** Once a tool asks for the file's last chunk, every padding chunk after it is asked for too, whatever becomes of the tail's own fetch: past the fetch limit (the padding is not counted), past a cancel, a lock or a closed reader. Otherwise the store would see where the file ends inside its Padmé bucket. The padding is fetched as ciphertext only and thrown away, never opened: it needs the object's address, not the key, and holds nothing of the file (each of the file's own chunks is bound to the chunk count). Every padding chunk is attempted, one failing or not.
    - **Retries.** While the reader or run is live, a padding chunk is retried as the file's own chunks are (backoff, waiting for a network). Once it has ended, each is tried once, an expired address renewed once.
    - **A failure fails every later read, on every client**: the first padding chunk that fails to arrive fails the read waiting on it (the phones; on the web the tail is already returned) and every read after it. A run stops; it is not left to read on.
    - **On the web** the page fetches the padding beside the tail, streamed and counted (a store that sends more than asked is cut off, and one silent for two minutes is given up), so the read that wanted the tail doesn't wait. A closing reader drops its chunks, the tail's bytes and its key in the crypto worker first, then waits for the padding.
    - **On the phones** the core fetches the padding on the run's thread while the run goes on. Once the run has ended, it drops every opened chunk, hands the padding still owed to the app (`ObjectSource.drain_later`) and returns at once, so the one-run slot goes free at the cancel. The app drains those ranges in the background (`PaddingDrains`, ciphertext only, no key, no plaintext): one drain at a time for the process, at most 4 waiting behind it (more are dropped), and each drain gives up after 1 GiB of padding or 10 minutes, the deadline cutting off a request still in flight (at its next read: on Android a body that stalls outright ends at the 120 s read timeout). 1 GiB covers the padding of any file up to 8 GiB, past the 4 GiB extraction ceiling.
    - **On a metered network** (cellular, a hotspot, Low Data Mode) a background drain stops at 64 MiB, which covers the padding of files up to about 512 MiB. The trade-off: for a larger file whose run was cancelled on a metered network, the store sees where it ends, rather than the person paying for up to 1 GiB of bytes nobody reads.
    - **A sign-out** stops every background drain at once (`PaddingDrains.cancelAll`, from `AccountStore.wipe`): the waiting ones are dropped and the current request cut, since they hold the signed-out account's address and API client. Each reader takes the drains' generation when it is made, so padding a cancelled run hands over after the sign-out (its thread was still in the tail's fetch) is refused too. The cost: for a run cancelled shortly before signing out, the store sees where that file ends.
    - A drain cut short, for any of these reasons, leaves the store seeing where that file ends.
    - **Viewers** keep their own rule: they fetch the padding through the worker and ignore a failure.
- **The budget across accounts (phones).** A result released after a sign-out's clear takes nothing from the next account's count (`ToolBudget`'s generation).
- **The harness** is `apps/web/src/lib/tools/` (`run.ts` on the page, `worker.ts` in each tools worker, `sources.ts` for a Drive file as a source); `apps/web/scripts/check-worker-code.ts` fails the build if a shipped worker, or a chunk it imports, would need `unsafe-eval`, and if it can't find the workers the app is known to ship.
- **Same-origin module workers**, bundled by Vite: no `blob:` or `data:` workers in new code (see CSP below).

### The large-file card

The JSON viewer pull request introduces a card for code that is past a comfortable size. File tools and editing use the same component with a threshold and a ceiling per kind:

- **Below the threshold** the work just starts.
- **Between threshold and ceiling** the card shows the size, one sentence and **Continue** beside **Download**: "This file is 180 MB. Converting it uses a lot of memory and may be slow on this device."
- **Above the ceiling** there is no Continue: "This file is too large to convert here. Download it to work on it on your computer."

Editing's "opens read-only" cases (text above 8 MiB, images above 100 MP or 64 MiB) are the ceiling state of the same card. The numbers for File tools are in section 3.

### Entry points

One entry per file kind, in the row menu, the context menu and the selection bar's More actions, in the same place on every client later. No ellipsis, as the menus already do.

| Kind                            | Entry          | What it opens                                         |
| ------------------------------- | -------------- | ----------------------------------------------------- |
| Zip, tar, tar.gz                | **Extract**    | The extract dialog; Preview opens the archive list    |
| Image (one or several)          | **Convert**    | Format, size, or One PDF                              |
| PDF (one or several)            | **Edit pages** | Rotate, reorder, remove, split, merge, Save as images |
| Any selection of files, folders | **Compress**   | The compress dialog                                   |

PDFs get **Edit pages** rather than Convert, because rotating or merging is not converting. Entries are absent where the person can neither write the folder nor save to their own files (section 4), and on trashed items.

### Runs in the transfers panel

A run is one row in the transfers panel with one headline ("Extracting Photos.zip, 120 of 800 files", "Converting 3 photos"), progress over the bytes produced and uploaded, and **Pause** and **Cancel**. Pause pauses the uploads; producing stops by itself when the 512 MiB budget fills. Cancel asks, as every cancel does: "Stop extracting? What was extracted so far is deleted."

## 3. Safety rules

### Limits

| Work             | Threshold (card) | Ceiling                                                                                    |
| ---------------- | ---------------- | ------------------------------------------------------------------------------------------ |
| Zip listing      | none             | central directory 16 MiB; 100,000 entries; 2,000,000 folders                               |
| Tar listing      | 512 MiB file     | 100,000 entries; 32 GiB decompressed for tar.gz                                            |
| Entry preview    | none             | the viewer's limit for the kind (image 100 MiB, text 8 MiB); PDF and media 64 MiB inflated |
| Extract          | 1 GiB declared   | 4 GiB uncompressed in total; 10,000 entries; depth 32; 10,000 folders (entries stream)     |
| Images to PDF    | 64 MiB of images | 256 MiB of images; 500 images                                                              |
| PDF tools        | 64 MiB           | 256 MiB of input (all files, when merging); 100 files; 2,000 pages                         |
| Save as images   | 50 pages         | 500 pages per run; 40 megapixels per page                                                  |
| Image conversion | 24 megapixels    | 100 megapixels and 64 MiB per image; 200 images per run                                    |
| Compress         | 256 MiB          | 1 GiB of input; 10,000 files                                                               |

Why these numbers:

- **256 MiB** is the size Save a copy already reads whole (`SAVE_COPY_MAX_BYTES`). pdf-lib holds the parsed source and builds the output in memory, roughly three times the input at peak. That keeps a merge under about 800 MB, which a recent iPhone's Safari tab survives; this is to be confirmed on the oldest supported iPhone before (b) ships.
- **4 GiB and 10,000 entries for extraction** bound what a bomb can cost in time and quota. Above them, the archive belongs on a computer (or the desktop apps, later).
    - Memory is bounded separately, by the 512 MiB upload budget, so the total is not a memory number.
    - 10,000 files is already a long run through the upload queue.
    - No cap per entry: an entry past what can be held as one in-memory upload (256 MiB on the web, a sixteenth of memory on a phone) streams into its upload, so it costs the pieces in flight, not its size. Until 2026-11-30 such an entry refused the run.
    - 10,000 folders made, besides the new one: each is a request, and 10,000 entries 32 deep could otherwise ask for 320,000.
- **100,000 listed entries and a 16 MiB central directory** list any archive a person browses by hand (100,000 entries of ordinary names take about 10 MiB) and refuse a directory built to exhaust memory. The directory cap was 64 MiB until the listing kept every folder (below, phone limits); at 64 MiB a directory of nothing but folders took over a gigabyte between the worker and the page, so the web now has the phones' 16 MiB.
- **Depth 32** inside the archive leaves room under Drive's height bound of 64 for wherever the new folder sits. The extract also checks the destination's depth plus the archive's against 64 before starting.
- **Images: 100 megapixels and 64 MiB** are editing-design.md's limits, so one image module has one set.
- **1 GiB for Compress**, because the upload protocol needs the exact ciphertext size at begin, so the zip is finished in memory before it is queued. Streaming a store-only zip straight into an upload (its length is predictable) is later work.

### Zip bombs

- **Declared sizes first.** Before anything is created, the central directory's sums must be under the caps: total, count, and a declared compression ratio of at most 200:1 per entry once it declares over 1 MiB. A preview of an entry declaring more is refused before a byte is read.
- **Real bytes always.** Every entry is inflated through a counter.
    - Producing more than the entry declared is an error at that byte, not at the end. With the declared ratio capped, that bounds what an entry can produce; there is no running ratio for zip entries (owner, round 2 of the (a) review). A running one would only refuse honest files that start blank, such as a scanned page or a disk image, and adds nothing the declared size doesn't already bound.
    - The run's total and count are enforced on what was actually produced.
    - The CRC-32 (or AES authentication code) must match at the end of each entry, or the entry and the run fail.
- **Overlapping entries are refused.** Every entry's span, from its local header to the end of its data, must not overlap another's, and each local header's name and sizes must agree with the central directory's. This stops the non-recursive overlapping-file bomb and the parser confusion where two readers see different files.
- **Nested archives** are never opened by extraction or browsing; they are files.
- **tar.gz** has no declared sizes to hold it, so it keeps a running ratio: 200:1 on the gzip stream as a whole, once 1 MiB has come out, and 32 GiB decompressed for listing.
- **Downloading one entry** is held to its declared size (an entry that produces more fails). An entry whose declared size is over 4 GiB at more than 200:1 asks first: "This item expands to 40 GB from 20 MB."

### Paths

Each entry's path goes through one function, tested by table:

1. Backslashes are separators (Windows tools write them).
2. **Refused:**
    - an absolute path (leading `/` or `\`);
    - a drive letter (`C:`, with or without a separator after it);
    - a UNC path (`\\server\share`);
    - any `..` component, wherever it is. Refused, not resolved: `a/../b` is refused, never treated as `b`.
3. `.` and empty components are dropped.
4. Each component is normalised to Unicode NFC, then made safe as `save-file.ts`'s `safeFileName` makes names safe:
    - forbidden characters and controls become `_`;
    - bidirectional overrides become `_`;
    - trailing dots and spaces are removed, and leading spaces; leading dots are kept (owner, 2026-11-29: `.gitignore` stays `.gitignore`, `.git/` stays `.git/`; `.` and `..` never get here, step 2 refuses and step 3 drops them);
    - Windows device names get a leading `_`;
    - names are cut to 255 bytes of UTF-8 between whole characters, keeping the extension.
    - The result must pass Drive's own `checkName` (1 to 255 code points, no slash, no control characters, not `.` or `..`).
5. **Depth** above 32 components refuses the entry.
6. **Duplicates** after normalisation take the next free number (" (2)"), so NFC and NFD spellings of "é" become two files, not one overwriting the other. Comparison is exact after NFC, as Drive compares names today.
7. **A file and a folder with the same name** (`a` and `a/b`): the folder keeps the name and the file takes the next number.
8. **Names in the destination** clash only at the new folder, which takes the next free name.

### Links and special entries

- **Zip:** an entry whose Unix mode (external attributes) is a symbolic link is listed as "Link, not opened" and never extracted, and never followed; a later entry with a path through it is an ordinary path inside the new folder.
- **Tar:** these entry types are refused and named in the summary:
    - hard links (`1`) and symbolic links (`2`);
    - character and block devices (`3`, `4`);
    - FIFOs (`6`).
- GNU sparse (`S`) and multi-volume (`M`, `V`) entries stop the run. Type `7` is treated as a regular file, as tar does.
- Unix permissions, owners and setuid bits are ignored; Drive has none.

### Memory

The ceilings above are memory caps. On top of them:

- one run at a time per tab;
- at most 512 MiB of produced plaintext waiting for upload, across the run;
- one image decoded at a time;
- one PDF page bitmap at a time (40 megapixels is 160 MiB of RGBA).

### Plaintext never reaches storage

- Decrypted sources, inflated entries and results live in worker memory, page memory and, for previews, blob URLs that are revoked when the viewer closes.
- Never IndexedDB, Cache Storage, the origin private file system, `localStorage` or a download the person didn't ask for.
- Results are uploaded from `ArrayBuffer`s, not Blobs (section 2).
- Remembered previews of archive entries follow `rememberPreview`'s rules: memory only, bounded, dropped on lock.
- What the operating system swaps to disk is outside what a web page controls, as it is for previews today.
- **What a tools worker can still reach.** A tools worker's policy (below) names no source, so it sends nothing to any server: no fetch, no `import()` or `importScripts`, no socket, no worker of its own (`e2e/tools-harness.spec.ts` checks the server's log for every one of them). What no policy governs stays reachable, because the worker is same-origin: IndexedDB, Cache Storage, the origin private file system, BroadcastChannel and Web Locks. A worker taken over by a hostile file could read, fill or delete what the app keeps there (the tree mirror, its envelopes still sealed; the device key, non-exportable but usable; the sealed upload stash), write plaintext it was given to the device's storage, or tamper with the app's state through a channel or a lock. That is plaintext at rest on the device and tampering there, not plaintext leaving it: what the device key unlocks, the device bundle, is in `localStorage`, which workers cannot reach. Moving tools workers to an opaque origin (a sandboxed iframe) would close it; that is later work.

### Every result is encrypted before it leaves

Results go through the normal upload path and nothing else: fresh node and content keys, sealed metadata, the version envelope with its signature, Padmé padding, multipart upload with signed part lengths. No tool talks to the server except through that path and the existing read path.

### Cancellation and failure leave nothing

A cancel, a refusal, a 402, a watchdog or a closed tab:

1. terminates the run's workers, freeing their memory and WebAssembly heaps;
2. drops the page's buffers and revokes every blob URL the run made;
3. aborts the run's open uploads (`DELETE /api/drive/uploads/:id`; the server deletes their pending objects and releases the reservation);
4. deletes forever everything the run already published: the new folder for an extraction or Save as images, each new file otherwise. Deleted forever rather than moved to Trash, so the quota comes back at once and nothing half-made lingers. Where the person may not delete forever (to be checked for an editor in someone else's folder), the results go to Trash (checked: the server deletes forever only for a member of the workspace, so an editor's results go to the owner's Trash);
    - **New versions are not all or nothing.** A new version that already landed is kept, never rolled back (it may already be someone's current file, and earlier versions are untouched). The run says so: "The new version saved before that was kept", never "Nothing was saved".
    - A clean-up that cannot finish (no answer, an item refused, a delete forever left busy) keeps the run's row for the next open, which offers to delete what was made or keep it. One refused because the folder is no longer the person's (the share ended, the family was left) drops the row.
    - An upload the server is still completing after about ten seconds of asking is no answer, never taken as finished: the server publishes its node only once the store completes it, so it may still land. Its row stays, and the run says a new version among them may have been saved.
    - "Keep" at the next open always settles the row: it is marked kept (never offered, dropped by the open after), so a Delete chosen in another tab or screen from an older read finds it kept and sends nothing. On the web a run holds its own Web Lock for its whole life; Keep, Delete and the background settling of an interrupted run take that same lock only if it is free (or answer `busy` at once), so a run still live, a tab frozen with the lock held included, is never offered or recovered from under it, and two tabs' Keep and Delete never interleave. The phones take a per-run lock. Each reads the row again inside its turn before deciding, the next open's listing included: a row is retired, offered or settled only as read inside its run's lock. A run's clean-up, a folder that landed while it stopped included, finishes before its lock is let go, and a stop that fails still lets the lock go. This tab's own sign-out lets every upload's reservation go before its session ends on the server.
    - A completion's reply must name the node this run minted (or the file a version replaces), in the run's workspace; one naming anything else stops the run, and the row keeps the minted id, so a reply's id is never a deletion target. A result asked into another workspace than the run's is refused before anything is listed, minted or queued, and the phones refuse a destination their vault would resolve by id to another workspace's row.
    - A browser without IndexedDB or Web Locks starts no save run (the record would not outlive the tab, and nothing would keep other tabs from it), and offers nothing to recover. Every supported browser has both.
    - A folder creation's reply, and every re-look of a destination after a key change, must name the folder minted (or queued for) in the run's workspace; anything else stops the run and is never written into or removed. A folder creation refused outright for a key change (409 rotating) is asked again within ten minutes; one whose outcome is unknown is never sent again. The phones never write over a journal they can't read or decode (only a missing file is empty), and a folder sync that fails refuses the write.
    - Whether a clean-up may delete forever is true for the own Drive and a family folder this device knows, false only for a share the server lists, and not known otherwise (the row is kept after the trash, asked again later). A folder this client created is filed as it sent it, never as a reply describes it. A stale version gives back its thumbnail's room. On a server without the batch route the phones trash one item at a time, and a batch whose every item answers not found is uncertain: the row is kept and nothing settled (a folder not made yet and a space out of reach both answer 404). A row names the account that made it and the folders its run saves into: another account's row is never offered or acted on, and an item not found is taken for gone only by a member of the space, for a node never sent to be published, or while every one of those folders is still found. A waiting folder found in the Trash is recorded as holding an uncounted number of items, never none. A clean-up trashes or deletes forever in a family folder only while that folder may be written here (checked before every batch and resend); otherwise its row is kept. A sign-out while interrupted runs are read offers none of them.
    - An abort a family manager's pause refused (403 `held`, or `forbidden` with the pause's words from an older server) keeps its upload's id, as no answer does: in finish, in the quiet settling of a nodeless row, and when a stale version's reservation is let go. Uploads Keep could not abort are left to the server's expiry.
    - The row is written before anything it names is published: every id (an upload's, a new folder's, minted on the device) is on disk before the request that would publish it is sent. A write the device refuses is tried once more, and a second refusal stops the run.
    - One writer per journal file, removals included, so two runs starting at once never lose each other's row.
    - Every failure after a run starts, a folder's listing or creation included, stops it and cleans up.
    - What a stopped run says comes from what its clean-up found: "may still be there" for new files or folders it couldn't remove, "may have been saved" only for a new version whose completion was sent.
    - A finished run's row that the device won't remove is marked done: never offered for deletion, dropped by the next open. If neither the removal nor the mark is written, finish (or Keep) says the record couldn't be updated and can be asked again; it is never called done. The phones flush the journal file and its folder before relying on a row, as the web's strict IndexedDB writes do.
    - A begin answered after the run stopped is aborted, and a completion is never sent once it has: nothing lands that no row names.
    - A begin refused `stale` only because the file's key moved (its version the same) is looked up again and sealed afresh, never taken for someone else's save.
    - A stop cancels the run's uploads first, then waits for folder creations already sent, then its clean-up looks, so a folder the server makes after a cancel overtook it is still removed.
    - The web app's lock stops every run and cleans up, a result paused or completing included (the phones have no lock of their own: a sign-out abandons runs).
    - A new version whose completion was sent and whose abort answers 404 (the share may have ended) may have been saved, and is said so.
    - On iOS the journal records whose rows it holds (`AccountOwner`): signed in as another account, that account's rows are dropped unread; with nobody signed in nothing is read or deleted; a journal whose account is no longer the one signed in writes nothing. A journal's staging file goes when a write fails, at open (under the journal's lock), and at the sign-out's wipe.
    - A folder creation that got no answer (no network, a timeout, a 5xx, cancelled on its way) may still be made: a clean-up that doesn't find it keeps the row, says what was made may still be there, and the next open looks again. Only a refusal the server explained (a 4xx) settles that it wasn't made, except a 409 for the folder's own id: ids are minted on the device, so only an earlier send of the same request made it (a browser or URLSession may send a request again by itself when a reused connection drops; Android's DriveApi streams every write at a fixed length so it never does).
    - The row records each folder whose creation was sent as uncertain until it is answered. A clean-up that doesn't find an uncertain folder keeps the row: it may still be made for an hour after it was sent (`CREATION_SETTLE_MS`: the client's request timeout and the network's retransmissions bound it, not the server's upload window). If the person had answered "Delete what was made" and everything else went, the row keeps only those folders and the answer, and later opens only look for them in the background, never deleting: one found clears the answer, and the row is offered again with how many items the folder holds now; none found once the hour has passed lets the row go. The rows to offer come back before any of that runs. A folder, file or version still on its way (from the moment it is asked for, its folder listing included) makes finish refuse, and once a run has finished a later stop removes nothing. The background work, a live run's stop, and an interrupted run's clean-up send no request and write nothing after a sign-out, checked before each one: each trash batch, each delete forever, each retry of an abort or a busy delete, and each retry of the row's removal (never a `done` row written back for an account that signed out). A stop a sign-out cut short says what may still be there. A recovered row is compared and written in one transaction (the browser's IndexedDB readwrite transaction across tabs; the journal's lock on the phones), so another tab's Keep is never undone. An attach after a refused completion always lists the folder afresh. On the phones a clean-up's trash and delete forever go through the family write gate like any write, so a family folder's results are removed (the web's go through that folder's own client). Keep on the web also stops at a sign-out. A family manager's pause answers 403 `held` (not `forbidden`): a clean-up it refuses keeps its row, never taken for lost access, says that changes are paused in the family, and is asked about again at a later open. and leaves a row alone if it changed since it was read. A row with nothing made, only reservations to let go, is never offered.
    - A new version that lost a race and whose abort got no answer keeps its upload's id: a stop, finish and the next open ask again, and finish leaves a row with no nodes (never offered) when it still can't. Android's reservations ledger does this for its own uploads.
    - A key change's pause cut short stops the run like any other failure. A folder creation answered 409 for its own id is looked up and, when there, used as the folder.
    - A folder's creation is counted in the same locked step that checks the run isn't stopping and records its id, so a stop either refuses it or waits for it.
    - Two fault-injection tests on each client check this rule after failing every wait in turn. One drives a stand-in queue or drive (`save-runs.faults.test.ts`, `SaveRunFaultTests`, `SaveRunFaultTest`) with no network, a lost answer, a refusal, a full disk, a crash just after the server acted, an outage, the process dying, and a cancel, sign-out or lock at that wait. The other drives the real upload engine or vault over the fake server the engine's own tests use (`save-runs.engine.test.ts`, `SaveRunEngineTests`, `SaveRunEngineTest`), sampled with a fixed seed. Both also check the words: "Nothing was saved" only when nothing is there, kept versions that exist, "you'll be asked about it next time" only with a row the next open removes it by, and a finished save's results all there.
5. removes the run's journal row.

After a closed tab, steps 3 and 4 happen on the next open from the run's journal row, and the 24-hour upload expiry covers what is left.

### Content Security Policy

- **WebAssembly needs nothing new.** `script-src` already carries `'wasm-unsafe-eval'` (`apps/web/server/csp.ts`, for OPAQUE, libsodium, argon2 and pdf.js). `wasm-vips` and the HEIC decoder use the same permission. Nothing may need `'unsafe-eval'`.
    - The HEIC decoder's Emscripten glue must be built without dynamic code (`-sDYNAMIC_EXECUTION=0`).
    - A test fails the build if any shipped worker chunk contains `eval(` or `new Function(` reachable at runtime. OPAQUE's never-called js-sys detection stays the one known, inert exception.
- **Workers come from this origin.** New workers are module scripts Vite emits under `/assets/`, allowed by `worker-src 'self'`. New code creates no `blob:` or `data:` workers; zip.js's inline workers are turned off. WebAssembly files and pdf.js assets are fetched from this origin under `connect-src 'self'`.
- **Tools workers run under a policy that names no source.** A tools worker's file is `*.tool-worker.ts`; the server answers its script with a policy of its own (`buildToolWorkerCsp` in `apps/web/server/csp.ts`): `default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src 'none'`. A `'self'` script source would not do: `import('/api/…?q=…')` would reach the server with the session cookie. So a tools worker is one self-contained file (the build fails on any import in one), and the page is its only way in or out: it compiles the WebAssembly the worker needs (`compileWasm`) and sends the Modules, and any data files as ArrayBuffers, in the start message. The dev server serves workers from source, outside this, so the policy is only in builds. Checked in Chromium; WebKit is not yet checked.
- **The nonce policy is untouched.** The per-request nonce only stamps TanStack's inline hydration script. Workers are not inline and need none. A production check confirms that worker script responses carry the same policy header (the Nitro `response` hook sets it on every response), so a worker's own policy is ours.

### Dependencies

| Library                           | Licence                                                                             | Use                                       | Status                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------- |
| `@zip.js/zip.js`                  | BSD-3-Clause                                                                        | Reading and writing zips, AES, ZipCrypto  | New (a), 2.24.0                                            |
| `zip` (Rust)                      | MIT                                                                                 | The phones' zip reading, AES, ZipCrypto   | New (a), 9.3.0                                             |
| `@cantoo/pdf-lib`                 | MIT                                                                                 | Web PDF writing: One PDF, Edit pages      | New (b), 2.11.1                                            |
| `pdfjs-dist`                      | Apache-2.0                                                                          | Page thumbnails, PDF to images            | Existing, 6.5.438                                          |
| `lopdf` (Rust)                    | MIT                                                                                 | The phones' PDF reading and writing       | New (c), 0.47.0                                            |
| `wasm-vips`                       | MIT; libvips LGPL-2.1-or-later; bundled codecs under BSD, MIT, IJG, libpng and LGPL | The image module                          | New (e), shared with editing                               |
| libheif and libde265 (Emscripten) | LGPL-3.0                                                                            | HEIC decoding where the browser has none  | New (e); see open questions                                |
| `fflate`                          | MIT                                                                                 | Gzip fallback for multi-member tar.gz     | Existing (in the archive and extraction workers since (g)) |
| `client-zip`                      | MIT                                                                                 | Store-only zips for downloads (unchanged) | Existing, 2.5.0                                            |
| Tar parser                        | AGPL-3.0 (ours)                                                                     | tar and pax headers                       | New (g)                                                    |
| `pele`                            | MIT                                                                                 | Mermaid diagrams in Markdown (web only)   | New (editing), 1.13.0                                      |

All are compatible with AGPL-3.0:

- BSD, MIT and Apache-2.0 code may be combined into a GPLv3-family work.
- LGPL-2.1-or-later and LGPL-3.0 may be combined with AGPL-3.0. The LGPL libraries ship as separate `.wasm` files loaded at run time, so they can be replaced, and their source is published with ours.
- `lopdf` (default features off: no rayon, no chrono) brings into the core `brotli-decompressor` (BSD-3-Clause or MIT), `alloc-no-stdlib` and `alloc-stdlib` (BSD-3-Clause), `encoding_rs` ((Apache-2.0 or MIT) and BSD-3-Clause), `nom` 8 and `simd-adler32` (MIT), `miniz_oxide` (MIT, Zlib or Apache-2.0), `adler2` (0BSD, MIT or Apache-2.0), and `aes` 0.9, `cipher` 0.5, `inout` 0.2, `block-padding` 0.4, `cbc`, `ecb`, `weezl`, `rangemap`, `multiversion`, `core_detect` and `cpubits` (MIT or Apache-2.0). Its encryption code is compiled in: a PDF with a password is refused, before it is decrypted whenever its trailer can be read.
- Each licence text goes into the third-party notices.

Rules:

- Exact versions in `package.json` (no `^` or `~`) and the lockfile, each at least two weeks old when added.
- An upgrade is its own pull request.
- Every engine sits behind a dynamic `import()`. The menus are static; dialogs and engines are lazy.
- The drive shell's entry chunk, measured gzipped from the built output as the bundle-weight pass measured it, grows by no more than 2 KiB per pull request. The pull request states the before and after.
- The archive reader is small and opens like a viewer, so it joins the post-unlock preload in `lib/viewers/preload.ts`. pdf-lib, `wasm-vips` and the HEIC decoder load on first use, like editing's image editor (section 5 says what that reveals).

## 4. Permissions

| Who                      | Browse, preview, download entries | Results into the same folder                     | Results into my files            | New version (page edits)          |
| ------------------------ | --------------------------------- | ------------------------------------------------ | -------------------------------- | --------------------------------- |
| Owner                    | Yes                               | Yes                                              | Not needed                       | Yes                               |
| Editor on a share        | Yes                               | Yes, counted against the owner's storage         | Yes                              | Yes                               |
| Viewer on a share        | Yes                               | No                                               | Yes, as Save a copy              | No                                |
| Link visitor, signed in  | Yes                               | No                                               | Yes, signed as saved from a link | No                                |
| Link visitor, no account | Yes                               | No                                               | No                               | No                                |
| Family member            | Yes                               | Yes, while the folder is writable on this device | Yes                              | Yes, while the folder is writable |

- **A viewer** can open an archive in a share, preview and download its entries, and extract, convert or compress into their own files. Nothing goes into the owner's folder; the server refuses it (403) whatever the page does.
- **Family folders** write through the area's ledger like every upload: the run is refused while the folder is read-only on this device or its keys changed, and waits while a key change runs (`writeRefusal`, `waitsForKeyChange`). Family folders have no sharing, so the tools offer no sharing step. A result in a family folder can be opened by every member, as any upload can.
- **Editors' runs** are drawn in the owner's workspace and count against the owner's storage. The editor cannot see the owner's free space, so the quota check before starting covers only the editor's own and family destinations; in a share, the first 402 stops the run and cleans up.

## 5. What the server learns

- **About archive contents: nothing.** Not entry names, not the number of entries, not sizes, not the compression, not whether an archive has a password. The same for every PDF page and every image pixel.
- **The results, as any upload tells it:** that new files (or a new version) were created, how many, when, in which folder, and their sizes rounded to a Padmé bucket.
- **Patterns it can infer.** The timing and shape of those uploads say something on their own. A burst of hundreds of files into a new folder right after one large file was read looks like an extraction; a PDF appearing beside a set of images looks like One PDF.
- **Which parts of the source were read.** An archive over 16 MiB is read by range, so the object store sees which 8 MiB chunks were fetched (the end first, for the central directory, then the chunks holding the entries opened), as it already sees for PDF previews and media seeking.
- **Browsing a zip, as built (feature (a)).** On the web an archive over 16 MiB is read through the download engine's reader in its tool mode without the lifetime fetch cap (the person's actions, not a tool, drive its reads, and the page bounds each action's reads instead): its last chunk is kept, and the padding after it is fetched beside it and always to the end, so a zip refused at once still looks read to its end. Up to 16 MiB it is read whole, padding included. The phones keep one reader for each open archive, armed again for each call: the tail and its padding are fetched once for the session, and each call then fetches only the chunks it needs outside the two it caches and the tail. What is left: a call cancelled while the tail itself is being fetched fetches it again on the next call; a download runs on a second reader of its own (so previews don't wait), which fetches its own chunks; and up to three chunks of plaintext (about 24 MiB) stay in memory for as long as the archive is open.
- **Where the file ends, to an active store, a few bits.** The padding after a file is fetched as ciphertext and never opened, so it isn't authenticated. A store that changes bytes on purpose can flip a bit in one chunk and watch whether the tool run goes on: if it does, that chunk was padding. Each try costs it a run, and it learns a few bits of where the file ends inside its Padmé bucket. Viewers already allow the same, since they ignore a padding failure.
- **The shape of a tool's reads.** A store that knows the rule above sees, for an archive, the tail asked for and then the chunks after it asked for one by one; how many there are says how much of the object is padding, which is what Padmé exists to blur. The same pattern happens whether the run went on or was cancelled.
- **Code fetches.** pdf-lib, `wasm-vips` and the HEIC decoder load on first use, so whoever serves the app can tell that someone on this account used a PDF or image tool at that moment. The upload that follows says nearly as much. The archive reader is preloaded and reveals nothing.

The security page states these points when the first tool ships.

## 6. Phones

iOS and Android come later, on the same rules, limits and save contract.

- **The Rust core** (`crates/hushos-core`) has `chunk_range` and `chunk_decrypt` and the upload sealing. File tools there need:
    - a seekable decrypting reader over a version (`Read + Seek`, fetching chunks through the app's HTTP layer);
    - archive listing and extraction with the `zip` crate (MIT) and `tar` with `flate2` (MIT or Apache-2.0), wrapped in the caps, overlap check and path function of section 3, ported to Rust (as built, neither crate reads the archives: the core has its own zip reader since (a), and its own tar parser and gzip framing over `flate2`'s raw inflater since (g));
    - an in-memory upload source, and the run journal with ids only.
- **One set of rules, held by fixtures.** The fixtures of section 7 and a table of their expected outcomes are shared, so the Rust port is held to the web's behaviour byte for byte. Moving the web onto the Rust rules through WebAssembly is possible later; it is not this milestone.
- **Images.** The phones' own decoders (ImageIO on iOS, ImageDecoder on Android 9 and later) read HEIC, so neither app ships libheif.
- **PDF.** Decided (owner, 2026-11-20): `lopdf` (MIT) in the core reads and writes PDFs on both phones, so both refuse, warn and copy pages by one set of rules held to the web's by shared fixtures. PDFKit and `PdfRenderer` only draw (thumbnails, Save as images); neither writes a PDF.
- **Limits** are lower on phones where memory is: the large-file card's thresholds take the device's memory into account. A zip's listing on a phone is capped at a 16 MiB central directory and 50,000 entries (the web: 16 MiB and 100,000).
- **Damaged items say one thing.** An entry whose bytes are damaged is refused with one sentence on every client, "This item is damaged, or isn't something HushOS can read.", whichever check noticed first (its stream, its declared size, its CRC, its AES code). The decoders behind each client notice damage at their own point on the same bytes (zlib-rs and the deflate64 crate in the core, zip.js's inflaters on the web), in both directions, so the codes can't be made to agree; the words can. The fuzz target `archive` and `apps/web/src/lib/archives/differential.ts` hold the web and the core to the same listing, the same bytes (by SHA-256) and the same words for every entry, and `bun run fuzz` runs both.
- **The listing is folders, not paths.** Every client lists the same way (`listEntries` in zip-format.ts, `list_entries` in the core): each entry is its folder's number and its name, and the folders are one array of parents and one string of names joined by `/` (a name never holds a separator), each folder after its parent. They are made a level at a time, every entry still going deeper taking its next part and finding the folder made already under the same parent, so nothing is held while listing but a few numbers an entry, and no entry keeps its parts. Memory grows with the directory's bytes and nothing else. A path more than 256 parts deep is listed flat under its whole path at the top (a directory entry listed flat makes no folder), and a listing makes at most 2,000,000 folders on every client: past that the archive is refused as `directory-too-large` ("This archive's list of contents is too large to open here."), since 2 million folders are about 24 MB of an app's arrays and a 16 MiB directory of nothing but folders could make 7.6 million. Mac resource entries under `__MACOSX/` make no folders, so every folder the list shows holds something it shows. The phones take the folders across the FFI once, as bytes (a little-endian u32 a folder), so an app holds two arrays and a string, never a million boxed numbers; the core keeps none after. Measured 2026-11-17 on the widest listings the caps allow (16 MiB directories, paths 256 parts deep), the core's peak with UniFFI's own lowering is about 108 MB for Fable's make_wide.py archive (12,450 entries, 2.1 million folders; 148 MB with the parts budget it replaced) and was about 161 MB for one whose 7.6 million folders are all different (29,967 entries of `<n>/a/a/…/f`), which the folder cap now refuses. Worker and page together on the web, under V8: about 360 and 470 MB at their peak, 140 and 240 MB kept.
- **The run harness** (built with step 3): the core's `VersionReader` (`crates/hushos-core/src/tools/tools.rs`) reads a version by range through the app's `ObjectSource`, keeping two chunks and the file's last in memory, with the same fetch limit and padding rule as the web. `RunControl` holds cancel and the watchdog's clock; `ToolBudget`, one per process, holds the 512 MiB, so a finished run's results count until the save path releases them. `ToolRuns` in each app (`HushOSKit/Transfers/ToolRuns.swift`, `data/transfers/ToolRuns.kt`) runs one run at a time on a thread of its own. A thread cannot be terminated: a cancel or a timeout ends the run for the caller at once, cancels a request in flight and fails the work's next read, produce or progress call, and the next run starts only once that thread has returned. A sign-out ends every run (`ToolRuns.cancelAll`). When a run's thread returns, the app calls `RunControl.finish()`: a run not already cancelled or timed out is marked finished (not cancelled), and every reader made under it drops its chunks and key, again if an earlier end already did, since a read that passed its check just before the end refuses to cache what it opened once the run has ended.

## 7. Tests and verification

Each test fails on a defect a person, operator or attacker would notice (AGENTS.md).

### Fixtures are real malicious archives

A generator script (`e2e/fixtures/archives/make.ts`) writes every archive byte by byte with its own minimal zip and tar writers, never through a library that would clean names or fix sizes. Small fixtures are committed; large ones are generated when the tests run.

A Vitest suite checks that each fixture is what it claims, through an independent reader (`python3 -I` with `zipfile` and `tarfile`, or `bsdtar -tv`): the traversal fixture really lists `../evil.txt`, the bomb really declares what it declares. A fixture that stopped being malicious would fail there, not pass quietly everywhere else.

- **Bombs:**
    - one entry of 1 GiB of zeros (about 1 MiB deflated);
    - a nested 42.zip-style archive;
    - an overlapping-entry bomb in the zbsm style (small file, gigabytes declared through shared data);
    - an entry that declares 1 KiB and inflates to 100 MiB;
    - 10,001 empty entries, and 100,001 for listing;
    - a central directory declaring 65 MiB;
    - a ZIP64 archive with one 5 GiB entry of zeros (about 5 MiB);
    - a tar.gz of 40 GiB of zeros.
- **Paths:**
    - `../evil.txt`, `../../etc/passwd`, `a/../../b`, `a\..\..\b`;
    - `/abs.txt`, `\abs.txt`, `C:\win.txt`, `C:evil.txt`, `\\server\share\x`;
    - `./a`, `a//b`;
    - NFC and NFD spellings of the same name;
    - a 300-byte component; 40 levels deep;
    - a name with a NUL, one with a right-to-left override, `CON`, `aux.txt`;
    - a file and a folder of the same name;
    - a local header whose name differs from the central directory's.
- **Links and special entries:**
    - a zip with a symbolic link to `/etc/passwd`, then an entry written "through" it (`link/evil`);
    - a tar with a symbolic link, a hard link, a character and a block device, a FIFO, a pax `path` of `../x`, a GNU long name with `..`, a sparse entry;
    - a pax record of 2 MiB.
- **Encryption and damage:**
    - an AES-256 zip and a ZipCrypto zip with a known password;
    - a wrong password;
    - an AES entry with a flipped authentication code;
    - an entry with a wrong CRC-32;
    - a gzip of two concatenated members;
    - a PDF with a password; a PDF with a digital signature;
    - a PDF that loops pdf-lib's parser, for the watchdog.

### Unit tests beside the code

- The path function, by table, against every name above.
- The caps and the overlap check.
- The ratio counter on real inflate streams.
- The quota estimate against Padmé buckets and the server's own size checks (quota: required by AGENTS.md).
- The weakest-signature rule for outputs with several sources.

### End-to-end, per feature (Chromium and WebKit)

- **(a) Browsing**
    - A zip opens; a folder inside opens; a text entry previews; an entry downloads byte-identical (SHA-256).
    - The 5 GiB ZIP64 fixture lists while the page fetches less than 32 MiB (counted from network requests).
    - The AES zip asks for its password, refuses a wrong one, and opens with the right one.
    - The 65 MiB central directory is refused with its message.
- **(b) Images to PDF**
    - Three images reordered make a three-page PDF in that order, checked by reading it back with pdf.js.
    - A JPEG with GPS EXIF leaves none inside the PDF.
    - A rotated phone photo stands upright.
    - The result appears in the folder with its padded size.
- **(c) PDF tools**
    - Merge gives the sum of pages; split gives the ranges.
    - Rotate sets `/Rotate`; reorder changes the order.
    - Save as a new version makes a version and keeps the earlier one.
    - Save as images gives the right count and dimensions.
    - The signed PDF warns; the password PDF is refused.
- **(d) Extraction**
    - The tree is recreated byte-identical.
    - Every bomb, path and link fixture is refused or cleaned as section 3 says, with nothing left in Drive after a refusal.
    - Cancel half-way leaves no folder.
    - A run that doesn't fit is refused before anything is created.
    - In a family folder that is read-only on this device, the run is refused.
- **(e) Conversion**
    - An iPhone HEIC with GPS converts to JPEG, upright, with the Display P3 profile, GPS kept by default and gone when asked.
    - A 48 MP HEIC converts on WebKit.
    - Resize keeps the aspect ratio and never enlarges.
    - WebP output works on WebKit.
- **(f) Compress**
    - A folder of mixed files becomes a zip in Drive that Python's `zipfile` extracts to identical bytes, Unicode names and empty folders included.
    - A JPEG inside is stored; a text file is deflated.
    - A compress that doesn't fit is refused before starting.
- **(g) tar**
    - tar and tar.gz list, preview and download; the two-member gzip lists completely; every tar fixture of section 3 behaves.
- **Permissions**
    - A viewer on a share sees Extract only with a destination in their own files, and the server refuses a forced write into the share.
    - A link visitor without an account sees Preview and Download only.

### Plaintext checks, every feature

Each fixture carries a canary string. After a run, and again after a cancelled run, the test asserts the canary is absent from:

- every object in the bucket;
- IndexedDB, Cache Storage and the origin private file system, read from inside the page;
- the browser profile directory on disk (Playwright with a persistent context, scanning the user data directory, which is where a paged Blob would land).

### Verification

Every pull request gets the independent review and the verify-hushos live run with evidence before merge: the result opened by a second account where sharing applies, stored ciphertext shown to hold no canary, and the transfers panel screenshotted through cancel.

## 8. Order with editing

One sequence across both milestones, each step one pull request, ordered by what each needs. Editing's milestone 1 (editing-design.md, "Milestones") is split into three steps here; that document's decisions are unchanged.

1. **The large-file card**, from the JSON viewer pull request. Everything after uses it.
2. **The save path's two modes** (section 2): new version with the stale choices, new file with the next free name, the in-memory byte source (already built for Save a copy), the quota estimate with its Vitest suite, signatures by source, the run journal with ids only. No interface of its own; its tests are the review.
3. **The tools worker harness:** the range port, the watchdog, cancel by terminate, the 512 MiB budget.
4. **Editing 1a:** the CodeMirror editor for text and code, explicit save as a new version through step 2, Save on top, Save as a copy and Open theirs.
5. **File tools (a):** browsing zips, on steps 1 and 3; the archive reader joins the preload.
6. **Editing 1b:** encodings and line endings, the Markdown preview beside the source, the editor in the post-unlock preload.
7. **File tools (b):** images to PDF; the first run in the transfers panel; pdf-lib arrives.
8. **Editing 1c:** sealed drafts.
9. **File tools (c):** PDF tools; page edits save new versions through step 2's first mode. Built 2026-11-21 on every client ("As built: (c) PDF tools").
10. **File tools (d):** extraction; new folder, cleanup on cancel, every rule of section 3. Built 2026-11-29 on every client ("As built: (d) Extract").
11. **File tools (e):** image conversion; builds the shared image module (`wasm-vips` worker, HEIC decoder). Editing milestone 3's image editor later sits on it. Open question 13 comes first.
12. **File tools (f):** compress.
13. **File tools (g):** tar and tar.gz. Built 2026-12-01 on every client ("As built: (g) tar").

Editing milestone 2 (the CSV grid and the `versionOf`/`amends` server change) fits after step 9 and tightens page edits' stale check to the server's refusal (done in 2a, 2026-12-01); milestone 3 (images) comes after step 11. Steps 4, 6 and 8 and steps 5, 7, 9 and 10 touch different code and can be reviewed in parallel, one heavy verification run at a time.

## 9. Editors

- **Milestone 1 (existing text, Markdown, code and CSV files as text): CodeMirror 6**, as editing-design.md already chose. Saves keep the file byte for byte except for the edit; Lexical's Markdown import and export would normalise and rewrite people's files, a lossy round trip, so it is not used for files people already have.
- **Markdown** shows a rendered preview beside the CodeMirror source. There is no WYSIWYG editing of `.md` files in milestone 1.
- **The CSV grid** has no library named in editing-design.md. Whichever is chosen keeps its data model ours (rows of raw cell text), so the model can later be shared rather than the grid replaced.
- **Notes and documents** (the roadmap's Later item, rich text written in HushOS): Lexical, with `@lexical/yjs` for editing together.

This agrees with editing-design.md; nothing there is overridden.

## 10. Later: editing together

Editing together will stream encrypted Yjs updates over a WebSocket relay: the server forwards ciphertext chunks to each connected client and never sees a document. The relay learns who is connected to which document, and the timing and size of updates.

What milestone 1 and File tools do now, so that is not painted into a corner:

- **Editors with Yjs bindings**, so none has to be replaced: CodeMirror 6 (`y-codemirror.next`), Lexical (`@lexical/yjs`), and a CSV grid whose model is ours (section 9).
- **No single-writer assumption that would be hard to undo.**
    - Every save states the version it started from and handles someone else's save (editing's stale choices).
    - There are no locks and no server state saying a file is being edited on one device.
    - Drafts are a per-device convenience, never the source of truth.
    - File tools read a pinned version and never assume the source is unchanged.

Risks to resolve then, not now:

- the keys for the update stream, and how they follow a share's key rotation;
- membership changes while people are connected (a removed editor must stop receiving updates);
- what the relay's view of timing and size reveals, and whether to batch or pad.

The protocol is not designed here.

## As built: (b) Images to PDF (2026-11-19)

On the web, the Rust core, iOS and Android together.

- **Entry.** Convert, then One PDF, on a selection that is all images a PDF takes (JPEG, PNG, HEIC, WebP, AVIF, GIF, BMP by type or extension; SVG, TIFF and icons are not offered): the row menu, the context menu and the selection bar's More on the web (a submenu), the item menu and the selection's More on iOS (a submenu), the item sheet and the selection's menu on Android (Convert opens a sheet whose one row is One PDF). Offered only where the person may add a file to the folder: their own folders and a family folder this device may write. Not yet in someone else's share, for an editor or a viewer ("into my files" is a follow-up).
- **Dialog.** The images in the list's order, to reorder by drag or by each image's Move earlier and Move later (buttons on the web and Android, VoiceOver and Switch Control actions on iOS, TalkBack actions on Android); page size Fit to each image, A4 or US Letter; margins None or 12 mm; the name, the first image's with `.pdf`, following the first image until typed. Letter when the browser's or phone's region is the US or Canada (on the web `Intl.Locale(...).maximize()`, so a bare `en` counts as the US), A4 elsewhere. "Location, camera and other photo details are left out." Past 64 MiB of images a sentence about memory and Continue; past 256 MiB or 500 images the dialog says so and offers nothing.
- **The JPEG cutter** (`lib/images-pdf/jpeg.ts`, `cut_jpeg` in `crates/hushos-core/src/tools/images_pdf.rs`) is stricter than "cut EXIF, XMP and IPTC": it keeps the frame header (SOF0 to SOF2 at 8 bits, 1, 3 or 4 components), DHT, DQT, DRI and the scans, and of the application segments only APP0 `JFIF`, APP2 `ICC_PROFILE` and APP14 `Adobe`. Every other APPn (EXIF, XMP and extended XMP, IPTC in APP13, MPF, makers' own, JFXX thumbnails) and every comment is cut, between the scans of a progressive JPEG too, and so is everything after the end of the image (MPF's second picture with its own EXIF). Fill bytes before a marker go; stuffed zeros and restart markers in the scans stay. Arithmetic coding, lossless, hierarchical, 12-bit and a height set by DNL are refused as `unsupported`; a broken structure as `damaged`; a file that stops inside its scan data keeps what is there with an end marker added. The orientation is read from the first EXIF block before it goes (IFD0 tag 0x0112, SHORT, 1 to 8; anything else is upright).
- **Shared fixtures.** `e2e/fixtures/images/make.py` writes real JPEGs (libjpeg through Pillow, and cjpeg for restart markers and arithmetic coding) with segments around them, and works out each expected output from the parts it labels kept or dropped, not with either cutter. `expected.json` gives the output's SHA-256, size, frame, orientation and Adobe flag, or the refusal; `geometry.json` the page and matrix for every orientation, page size and margin. Both twins are held to both files.
- **Orientation and geometry** (`lib/images-pdf/geometry.ts`, `page_layout`). The image is drawn as stored and turned or mirrored by the page's matrix for each of the eight orientations; it is never re-encoded. Fit is a pixel to a point, scaled down when a side would pass 14,400 points (Acrobat's limit); on A4 and Letter the image fits inside the margins, larger or smaller as needed, centred, and the page turns landscape for a wider-than-tall image.
- **The web's engine.** `@cantoo/pdf-lib` 2.11.1 (exact), with its dependencies `culori` 4.0.2, `node-html-better-parser` 1.5.9 and `html-entities` 2.6.0 (for its SVG drawing, bundled but never called here), runs in `images-pdf.tool-worker.ts` under the harness: no `Info` dictionary (no Producer, Creator or dates), no object streams. A JPEG's image dictionary is written by our code (`lib/images-pdf/pdf.ts`), as the core writes it, rather than by pdf-lib's embedder, whose frame-header parse is looser than the cutter's; CMYK takes `Decode [1 0 1 0 1 0 1 0]`, as pdf-lib and pdfkit store Adobe's CMYK. A PNG goes through pdf-lib's embedder (its pixels, a soft mask for transparency, none of its chunks), embedded at once so its decoded pixels go. pdf-lib uses `Function` as a type tag in its argument checks; the Vite plugin `pdfLibWithoutFunctionTag` rewrites that tag to the string `'function'` (checked with `typeof`), so `check-worker-code.ts` passes with no exception added, and stops the build if pdf-lib's check moves.
- **Other kinds on the web.** HEIC, WebP, AVIF, GIF (the first frame) and BMP go through one function, `decodeForPdf` in `lib/images-pdf/decode.ts`: `createImageBitmap` (orientation applied) and `OffscreenCanvas`, JPEG at 0.92, or PNG when any pixel is transparent. It is the function step 11's image module replaces. Until then: the colour profile is not carried for these (the canvas draws sRGB); the encoded image is wrapped in a Blob for the browser to decode, one image at a time and no larger than the file, the exposure an image preview's blob URL already has; and HEIC opens only where the browser decodes it, elsewhere "This browser can’t open HEIC photos such as “…”. Use Safari, or HushOS on your phone."
- **Refusals** name the image (`damaged:<index>` and the rest, put into words by the page). The PDF is refused past 256 MiB (`too-large`); a decoded image past 100 megapixels on the web.
- **The run** (`lib/images-pdf/make.ts`). One save run (room checked as the images' total plus 1%, with a thumbnail allowance), then the tool run; the worker hands back a thumbnail of the first image (512 px, JPEG, at most 64 KiB) and the PDF, which is saved as a new file under the next free name, signed as the weakest of the images. Cancel, a refusal, a lock or a sign-out cancels the save run, which removes what it published.
- **First run in the transfers panel** (`lib/drive/runs/tool-run-rows.ts`). One row a run: "Making Trip.pdf", then "2 of 3 images", then the PDF's upload under the same row (its bytes, Pause and Resume; the upload's own row is left out while the run claims it, through the new `onQueued` on a produced file), then "Saved in …" or how it stopped. The header takes the run's headline while nothing else moves. Cancel asks "Stop making the PDF?" with "What was made so far is deleted." A sign-out forgets the rows.
- **First "interrupted" prompt** (`components/drive/interrupted-runs.tsx`, `lib/drive/runs/interrupted-runs.ts`). After each drive open, a run a closed tab left behind is offered: "Saving a file was interrupted. Delete what was made?" with Delete and Keep it. The row holds ids only, so it names a count, not a folder. The phones do not offer it yet: a phone run killed mid-save leaves its row for when they do.
- **The core's writer** (`ImagesPdfWriter`, UniFFI). A writer only, no PDF parser: a cut JPEG as a DCTDecode stream byte for byte, or RGBA pixels as FlateDecode RGB with a DeviceGray soft mask when any pixel is not opaque (premultiplied colour undone first); one page per image, written as each comes; then the page tree, the catalogue and the cross-reference table; no `Info`. Every call takes the run's `RunControl` (progress for the watchdog, and it fails once the run has ended). `images_pdf_max_pixels(memory)` is the phones' decoded-pixel cap, a sixty-fourth of the device's memory, 16 to 100 megapixels. `core-made.pdf` is the writer's output for six fixtures, held to the writer by a core test and opened with pdf.js by a web test; qpdf checks it where installed.
- **Phones.** iOS (`HushOSKit/Transfers/ImagesPdf.swift`, `App/Viewers/ImagesPdfSheet.swift`) decodes with ImageIO and Android (`data/transfers/ImagesPdf.kt`, `ui/viewers/ImagesPdfSheet.kt`) with ImageDecoder, both reading HEIC: a JPEG is never decoded; a PNG or any image with a transparent pixel goes in as pixels (lossless); anything else as JPEG at 92. The build runs in `ToolRuns` (its result counted in `ToolRuns.budget` until saved) and saves through `SaveRuns` as on the web. The run shows in the sheet (progress, Stop, which asks first), not yet in the phones' transfers lists.
- **Tests.** The cutter, orientation and geometry against the shared fixtures on both twins, plus every truncation of a progressive fixture; the writer read back by structure, by qpdf and by pdf.js; the web's PDF read back by pdf.js in Vitest (order, every orientation upright by sampled colour, margins, transparency, CMYK, grey, no metadata); iOS with PDFKit (order, upright, an ImageIO-made HEIC with orientation 6 upright on A4, PNG transparency, refusals); Android on the JVM (order, the cut stream's digest, the rotation matrix, refusals) and on a device with PdfRenderer (PNG transparency, WebP as JPEG, the pixel cap). The e2e (`e2e/images-pdf.spec.ts`), run against the production build: three images reordered read back with pdf.js, a GPS JPEG leaving nothing in the PDF's bytes, the phone photo upright, the PDF's stored size the padded size of its bytes, a cancel mid-upload leaving nothing on the server, and the plaintext checks.
- **After the first review.**
    - Only Adobe's complemented CMYK (an APP14 Adobe segment) takes `/Decode [1 0 1 0 1 0 1 0]`, in both writers; plain CMYK reads as it is (`plain-cmyk.jpg`).
    - On the web, an image's size is read from its header before anything decodes it (`lib/images-pdf/dimensions.ts`: PNG, JPEG, WebP, GIF, BMP, and HEIF/AVIF's largest `ispe`); unreadable or past 100 megapixels is refused, the thumbnail simply not made. Only kinds the browser must decode go to it as a Blob, and only up to `PREVIEW_LIMITS.image` (100 MiB): "“…” is too large to convert here. Save it as a JPEG or PNG first." The thumbnail is skipped past the same bound. A PNG is charged by the streams pdf-lib wrote for it, so the PDF stops growing before `save()`.
    - The worker tells the page when it is done with a source (`{ type: 'done' }` on its port), and the page closes that reader then, not at the run's end.
    - All three clients refuse images from more than one folder (search results can mix them): "These images are in different folders. Make a PDF from one folder at a time." The phones pin the destination when the sheet opens, from the selection, never from the order; Convert is offered only where the person may change the folder's files (`mayEdit`, `mayEditText`), not on an image shared on its own.
    - The phones read each image in pieces of 8 MiB (`readWhole`); the core refuses a read past 64 MiB. Their budget charge is a lease, given back however the run ends. A 401 under a read reaches the session check.
    - Android: Stop while saving holds the upload's completion (`holdTo`) and removes a PDF that landed first (`saveMade`); the run lives in `DriveViewModel` (`startImagesPdf`, `pdfRun`), so a rotation keeps it; the order and name are retained, page size and margins saved; rows are keyed by image, so a drag follows the finger past several rows. The decoded-pixel cap is the lower of the core's and a third of the app's heap (`memoryClass`, or `largeMemoryClass` with a large heap) at four bytes a pixel, and an opaque image goes to JPEG straight from its bitmap.
    - The in-app note is now "Location, camera and other photo details are left out." (a JPEG's ICC profile stays byte for byte and can name the device it was made for).
- **After the second review.**
    - Both cutters rewrite JFIF's APP0 to its 16 bytes with no thumbnail (version, units and density kept): its raw thumbnail was a second picture (`jfif-thumbnail.jpg`). JFXX is cut as before.
    - On the web a PNG is checked and stripped before pdf-lib sees it (`lib/images-pdf/png.ts`): an animated one (`acTL`) is refused ("“…” is animated. HushOS can’t put it in a PDF."); its image data is inflated once through a counter and refused past what its header says it holds; only IHDR, PLTE, tRNS, the image data and IEND reach pdf-lib; an `eXIf` orientation turns its page. HEIF's size comes from walking its boxes to the primary item's `ispe`.
    - The core's writer refuses an image before any of it is appended when it would pass the PDF's limit, and stops compressing pixels past what is left.
    - Run rows and the interrupted prompt are forgotten on a lock, on another account unlocking, and on a sign-out in another tab (`forgetOnLeaving`). A Stop confirmed after the run ended does nothing; a PDF saved whose record wasn't retired says "Saved in …. You may be asked about it next time."; a run waiting behind another says so from the start. Drive Home offers One PDF, into the images' own folder.
    - The phones' budget lease stays released: a charge taken after the release is given back at once. Android's sheet is a lazy list keyed by image (thumbnails decoded at the size drawn), and a swipe or a tap outside while it runs asks to Stop rather than hiding it (`Sheet(stayOpen)`).
    - The in-app note is "Location, camera and other photo details are left out." on every client; the security page says what is kept (a JPEG's colour profile) and what isn't.
- **After the third review.**
    - A JPEG that carries a whole ICC profile matching its components is drawn in it: `/ColorSpace [/ICCBased …]` with `/N` and the device space as `/Alternate`, in both writers (`iccProfile`, `jpeg_icc_profile`, held to `expected.json`'s `icc`); anything else falls back to the device space (`icc-mismatch.jpg`).
    - A PNG's header is held to the specification (depth for its colour type, compression and filter 0, interlace 0 or 1) before it bounds the inflation.
    - Forgetting run rows (a lock, another account, a sign-out elsewhere) removes the uploads they claimed too, one still on its way after it is cancelled; a failed run keeps its upload claimed. Interrupted-run lookups publish only for the unlock they began in. Past the ceiling the dialog shows only the refusal.
    - Android reads an image only when one array of it fits a third of the app's heap, and lowers the writer's output limit to a third of it too (`ImagesPdfWriter.limit_output`), so neither the input nor the PDF is larger than the heap can take ("The PDF would be too large to make on this phone. Choose fewer images."); each version reader is closed as soon as its image is read; a session's end cancels the run and clears its state.
- **After the fourth review.** Both cutters rewrite Adobe's APP14 to its 12 bytes, as they do JFIF (`adobe-trailing.jpg`); an ICC chunk numbered outside 1 to its count is no profile, never a crash (`icc-bad-sequence.jpg`). A PNG's palette and transparency are held to the specification's lengths for its colour type and depth. A start asked for while the engine loads is dropped if a lock came first (`toolRunRows.epoch`); Folder's and Home's shortcuts sleep while the dialog is open. Android closes its writer however a build ends. The interrupted prompt says what a recovered folder holds.
    - Follow-ups, not fixed here: HEIF's box walk allocates per box before the byte limit; a failed engine import closes the dialog without a word; Android's TalkBack reorder actions stay on while a run goes.
- **Left for later.** Results into one's own files from someone else's share; the phones' interrupted prompt and a run row in their transfers lists; the colour profile for decoded kinds (step 11); WebKit's e2e run (the spec runs there in CI); the oldest supported iPhone's memory, still unmeasured for 256 MiB of images.

## As built: (c) PDF tools (2026-11-21)

On the web, the Rust core, iOS and Android together.

- **Entry.** Edit pages on a selection that is all PDFs (by type or `.pdf`): the row menu, the context menu and the selection bar's More on the web (Drive Home included), the item menu and the selection's More on iOS, the item sheet and the selection's menu on Android. Offered where the person may change the folder's files, as One PDF is: their own folders and a family folder this device may write. Several PDFs are merged; from more than one folder they are refused: "These PDFs are in different folders. Edit pages from one folder at a time."
- **Dialog.** Every page in order, each with Rotate (a quarter turn clockwise), Move earlier and Move later, Split after and Remove (buttons on the web and Android, with TalkBack actions; a page's menu and VoiceOver actions on iOS), and drag on the web and iOS. Save as: New version (the default for one PDF; not offered until something changed, nor once it is split), New file, or One file for several, `N files` once split (each named in the list), or Images (PNG or JPEG, 150 or 300 dpi). The warnings show for PDF outputs only: "Its digital signature won't be valid in the new file." and "Bookmarks and form fields may not carry over." A refusal replaces the list: "This PDF has a password. Remove it in another app, then try again." (or "“…” has a password. …" among several), "This PDF is damaged, or isn't something HushOS can read.", or more than 2,000 pages. Past 64 MiB of PDFs the large-file card asks first; past 256 MiB or 100 files only the refusal shows; Save as images asks first past 50 pages and refuses past 500.
- **The twins.** `apps/web/src/lib/pdf-tools/structure.ts` (pdf-lib, in `pdf-tools.tool-worker.ts`) and `crates/hushos-core/src/tools/pdf_tools.rs` (lopdf 0.47.0, default features off; `PdfPagesWriter` and `pdf_inspect` over UniFFI, every call under the run's `RunControl`). One set of rules, held by `e2e/fixtures/pdfs/expected.json`:
    - refused: an `/Encrypt` trailer entry (`encrypted`), first; a file that doesn't parse, a catalog or page tree that isn't a dictionary, a page tree node met twice, a tree deeper than 256, a missing kid, no pages (`damaged`); more than 2,000 pages across the run (`too-many-pages`, or `too-many-pages-together` when only the PDFs before it pass them); object or cross-reference streams unpacking past 64 MiB one or 128 MiB all of them (`too-complex`, after the follow-ups); an output past its limit (`too-large`);
    - the page tree is walked by our own code, iteratively, never by pdf-lib's walk (which follows a cycle forever) or lopdf's; MediaBox, CropBox, Resources and Rotate are inherited down; a page's size is its MediaBox (Letter without one; the CropBox clipped to it since the follow-ups), its rotation a whole multiple of 90 turned into 0 to 270, else 0;
    - warnings: `signed` for an AcroForm field whose /FT (inherited) is /Sig with a value holding /ByteRange; `outline` for /Outlines with a /First; `form` for a non-empty /Fields;
    - every output is pages copied into a new document, a rotation alone included, so outlines and form fields don't carry over (the warning says so): inherited entries made the page's own, /Rotate set, no Info (no Producer, Creator or dates), no object streams, a classic cross-reference table in the core's. Objects are copied once each by reference with a work list (a reference cycle is copied as a cycle), a reference to another page or a page tree node becomes null (an annotation's /P never brings the source's whole tree), and direct nesting past 512 is damage. lopdf's parser refuses brackets nested past 100 itself and bounds each decompressed stream to the output limit.
- **A password, refused before it is opened.** lopdf opens a PDF whose user password is empty and takes /Encrypt out of the trailer it keeps, so the core asks lopdf's metadata reader first (which decrypts nothing) and then the encryption state; `encrypted.pdf` (RC4-128, empty user password) holds the core to it. pdf-lib reads the trailer as written.
- **Shared fixtures.** `e2e/fixtures/pdfs/make.py` writes fifteen PDFs byte by byte (standard library only: its own RC4 and the standard security handler's key derivation, an object stream with a cross-reference stream, an incremental update that turns page 1 and adds page 3, a page tree cycle, 300 levels, 50,000 brackets inside a page, resources that reach themselves through references above a /Parent loop, a cut tail, a damaged file, signed, unsigned-field and outline-and-form PDFs), each page drawing its number and a canary, each Info a second canary. `expected.json` gives every file's outcome, pages and warnings, and eleven operations with each output's pages, worked out from what the script wrote. Both twins read every file and build every operation; each output is read back by the twin itself, by pdf.js on the web, and by `qpdf --check` on both where qpdf is installed.
- **Inspecting is a viewer's look on the web.** The harness gained `viewer`: a look starts at once beside a run, never takes or waits for the one-run slot, and produces nothing (a result fails it), with the watchdog and cancel by terminate as any run. The dialog's thumbnails come from pdf.js reading the file by range through the download engine's viewer reader, drawn into the dialog's own canvases (no Blob, no blob URL). So the web reads each PDF up to three times: the look, the thumbnails' ranges, and the save. The phones read each PDF once, in a tool run (`PdfPages.read`), and keep its bytes in memory while the sheet is open, for drawing and saving.
- **Save as images.** Every client sizes an image the same way: the page's points at `dpi / 72`, rounded, turned with the page (`imageSize`, `pdf_image_size`); past 40 megapixels a page is refused. On the web the renderer (now `pdf-render.tool-worker.ts`, see after the second review) runs pdf.js under the harness (the watchdog, the budget, cancel by terminate), with pdf.js's own worker started there and handed to it as its port: left to itself pdf.js finds no `window`, falls back to running its worker code on the same thread, and that code answers the harness's messages, failing the run. A page is drawn into an OffscreenCanvas and encoded by the canvas (PNG, or JPEG at 0.92), read at once out of the Blob the encoder returns, the exposure One PDF's decoder already has; a WebP thumbnail goes first. iOS draws PDFKit's page with its own matrix (the asked rotation replaces the page's /Rotate); Android draws with PdfRenderer from an anonymous memory file (memfd, Android 11 and later; Android 10 lists pages without thumbnails and offers no Save as images), adding only the difference to the page's own rotation.
- **Saving.** One save run, then the tool run (`lib/pdf-tools/make.ts`, `PdfPages.save` on the phones). A new version goes through `version` with the version the dialog read; one that lost a race publishes nothing and says "Someone saved a newer version of “…” first, so nothing was saved. Edit its pages again." New files go through `file` under the next free names; Save as images makes "<name> (images)" first and saves each page into it as it comes. Each output, images included, is signed as the weakest of every PDF the run read (after the second review). Room is checked as each output's share of the sources by its pages, and for images as a byte a pixel for PNG, a third of that for JPEG. Thumbnails: the web draws each output's first page with pdf.js when Save is pressed (the first 20 outputs), the phones with PDFKit and PdfRenderer. Rows: "Making X (merged).pdf", "Splitting X.pdf", "Saving X.pdf", "Saving X.pdf as images", then "n of m pages", "Saved in …" or "Saved as a new version"; Cancel asks "Stop saving the pages?" (or the images) with "What was made so far is deleted."
- **Limits on the phones.** `pdf_tools_limits(memory)`: the input a sixteenth of the device's memory, 32 to 256 MiB, the card a quarter of that and at most 64 MiB, the output no more than the input. Android lowers both to a third of the app's heap (the bytes are one Java array) and the writer's output with `limit_output`.
- **Bundle.** The drive shell's chunk 6,046 → 6,049 bytes gzipped; the drive's eager chunks together +1.46 KiB (folder view +234, the menus' chunk +800, Home +423). pdf-lib's worker (247 KB gzipped), the page renderer and the dialog load on first use.
- **Tests.** Web: `structure.test.ts` (every fixture and operation, read back three ways, no Info or object streams, a page copied alone brings no other, a link lands on the copied page, the page cap, the output cap), `names.test.ts` (names, ranges, the card and ceiling, the page list's strict parse, image sizes), `run.test.ts` (a viewer's look beside a run, never the slot, failed by a result). Core: `pdf_tools/tests.rs` (every fixture and operation, qpdf, a reference cycle and nesting, the page cap across PDFs added, cancel, the output cap, a closed writer). iOS: `PdfPagesTests` (PDFKit reads back order, size, rotation and each page's own text; refusals in words; Save as images' size and orientation by its colour band; no Info; cancel; limits). Android: `PdfPagesTest` on the JVM (order and rotation by the core and by the bytes, splits, names, no Info, refusals, the heap's share, cancel, limits), `PdfPagesDeviceTest` on a device (PdfRenderer from memory, each rotation asked for whatever the page's own). e2e `pdf-tools.spec.ts` against the production build: merge turned and reordered, read back by pdf.js; split; a new version beside the earlier one, both in the store; Save as images' count and PNG sizes; the signed, form and password PDFs; a save cancelled mid-upload leaving nothing; then the plaintext canary absent from every object of the account, IndexedDB, Cache Storage, the private file system and the profile on disk.
- **After the first review.**
    - **Layers.** Copied pages keep the optional content groups they draw in, so an output without the source's `/OCProperties` showed every hidden layer. Both writers now carry every group of each source a page came from into the output's `/OCProperties`, those off by the source's default configuration still listed `/OFF` (with `/BaseState /OFF`, all but those `/ON`). `layered.pdf` and `layered-base-off.pdf` hold both to it, read back by each engine and by pdf.js's own visibility.
    - **Shared rules added to the fixtures.** A page's size is its MediaBox times its own `/UserUnit` (`user-unit.pdf`). A null `/Resources`, `/MediaBox` or `/CropBox` on a page is absent when the page is copied, so the tree's value is the one written (`null-inherited.pdf`). Pending page tree work is bounded like pages: more than 2,256 waiting kids is `too-many-pages` (`empty-wide.pdf`). In the core, a node that sets nothing inheritable passes its parent's entries on shared, never cloned for each child.
    - **The phones save each output as it is made.** One writer reads the PDFs once; each output is then built in a tool run of its own, charged to the budget as a lease, saved, and released before the next is built (`buildEach`). A split no longer holds every output at once.
    - **Image sizes before anything is made.** Every page's image is sized and held to 40 megapixels before the room is reserved, as 64-bit integers on the phones (a MediaBox can make a side 2^32 pixels) and before any multiplication on the web.
    - **The web's renderer** gives pdf.js an OffscreenCanvas factory (a transparency group or a mask asked a document for a canvas, and the worker has none: `transparency.pdf`), and sizes each canvas from the viewport it draws, `/UserUnit` included.
    - **The web's checks on results.** Each result must be the next one asked for, by name and type, and every one must arrive (`OutputLedger`); anything else stops the save. Each image is signed by its own PDF. Inspection gives each PDF what is left of the run's 2,000 pages and stops at the one that passes them ("These PDFs have more than 2,000 pages together, too many to edit here.").
    - **The web's dialog.** A save drawing its thumbnails saves nothing once the dialog closes or the device locks. A look that won't start says so. A thumbnail drawing is stopped before the page is drawn again, and a failed one is tried again after a turn. A range that fails rejects its drawer and destroys its task, rather than leaving pdf.js waiting for it.
    - **Annotations in images on the phones.** PDFKit draws none of a page's annotations into a bitmap (checked: neither its page drawing nor its own thumbnails drew `annotated.pdf`'s square). So the core makes each page a PDF to draw (`PdfPagesWriter.drawable`): its own content wrapped in `q`/`Q`, then each shown annotation's normal appearance (or its `/AS` state's) fitted to its Rect (its BBox through its Matrix), Hidden and NoView ones left out, and `/Annots` removed. Both phones draw Save as images from it.
    - **The phones.** Android opens and closes its renderers off the main thread. A save that fails after it began says what may still be there when its clean-up couldn't remove it all. iOS cuts the EXIF block ImageIO writes into every PNG and JPEG.
    - **After the second review.**
        - **The renderer is a tools worker.** `pdf-render.tool-worker.ts` is served under the tools-worker policy (no network, no workers), the e2e asserting the header on the served file. pdf.js runs on the worker's own thread: its worker code is bundled in, between two shims that hide `self` so it doesn't start listening, and handed to pdf.js as `globalThis.pdfjsWorker`; its two dynamic imports are rewritten away at build time. The page fetches the character maps, standard fonts and wasm pdf.js asks for and hands them in as the run's files; pdf.js reads them through a `BinaryDataFactory`, so the worker fetches nothing.
        - **Every result signed as the weakest of all the PDFs read.** A worker is given every PDF of the run, and the page can't tell which one a result's bytes came from, so split PDFs, images and the images' folder are all signed as the weakest of every PDF read, on every client (`make.test.ts`). This was chosen over a worker per set of sources as the simpler of the two; the cost is that a split of a verified PDF merged in one run with an unverified one is unverified too.
        - **A copied page carries only the resources it draws.** Both writers read each page's content streams (and the forms, tiling patterns and Type 3 glyphs without resources of their own that they draw) for the names used by Do, Tf, gs, sh, cs/CS, scn/SCN, BDC/DP and an inline image's /CS, and copy only those entries of each category (`content.ts`; `scan_content`, `pruned_resources`). A page whose content can't be decoded, or past 4,096 streams or 64 MiB scanned, is refused as damaged rather than copied with everything. `scans.pdf` (three scans sharing one /Resources, a canary in each image, the third drawn through a form) holds both: each output has its own pages' canaries and none of the others'.
        - **Annotations on a layer that is off are not drawn** into the phones' images: `/OC` on an annotation, a group or a membership dictionary (`/P` AnyOn, AllOn, AnyOff, AllOff; a `/VE` expression counts as off), is checked against the source's default configuration. Drawn appearances take a name the page doesn't use.
        - **The output limit holds while writing.** The core writes through a sink that stops at the limit; the web counts the bytes of streams copied and refuses before pdf-lib saves.
        - Not changed (follow-ups): image sizes from the CropBox, a worker-safe filter factory for luminosity soft masks, thumbnails after the split dialog closes, releasing offscreen thumbnail canvases, Android's renderer handoff on cancel, Android's image limit from the heap, iOS thumbnails off the main actor, annotations without an appearance, named destinations, the room estimate by pages kept, indirect nulls in inheritance, names past 255 code points, the phones' page-limit refusal across PDFs, and render progress counting PDFs as pages. All but the filter factory, annotations without an appearance and named destinations were closed by the follow-ups below.
    - Android's device tests were not run after the review: they install onto and uninstall from an existing emulator, which lost an older install's data the first time.
- **The follow-ups (2026-12-01).**
    - **Inflation is bounded on both engines.** An object or cross-reference stream may unpack to 64 MiB, and a PDF's together to 128 MiB (the core's lower of these and its output limit); past either the PDF is refused as `too-complex` ("This PDF is too complex to edit here."), unless it has a password, which is said first on both. pdf-lib's Flate decoder inflates a whole deflate block before handing anything back, so reading it in pieces bounds nothing: the web decodes those streams first through fflate, fed a KiB at a time and stopped at the bound (`inflate.ts`, taking and refusing what pdf-lib's decoder does, an empty `/Filter []` included), hands pdf-lib the decoded bytes to read, and puts the compressed stream back in the document once read, so a merge never holds the unpacked copies. Page content scanned for its resources goes the same way. lopdf bounds each stream itself, but unpacks every cross-reference stream it follows, superseded revisions included, before any object reaches its filter, and opens an empty-password PDF through a loader that ignores the filter. So the core reads the cross-reference chain first (`pdf_tools/chain.rs`: `startxref` back through every `/Prev` and a hybrid file's `/XRefStm`, each trailer or stream dictionary parsed with its names' `#xx` escapes decoded): a trailer naming /Encrypt refuses the PDF before lopdf runs, and every cross-reference stream in the chain is unpacked and charged there. lopdf's filter (`count_inflation`) then charges the object streams, and any cross-reference stream the chain didn't reach, against what is left. lopdf skips its own rebuild from a scan when a filter is set, so the core does that rebuild itself, and a scan that passes the allowance is `too-complex`, not `damaged`. On the web a cross-reference stream's /Encrypt counts even when the stream is never unpacked. `inflate-stream.pdf` (65 MiB in one stream, deflated twice), `inflate-document.pdf` (three object streams of 50 MiB), `inflate-xref.pdf` (three cross-reference streams of 50 MiB), `inflate-superseded.pdf` (three revisions' cross-reference streams, all object 20), `inflate-hidden.pdf` (met only by the rebuild), `encrypted-inflating.pdf` and its control without the password, `encrypted-escaped.pdf` (/Encr#79pt) and `encrypted-xref-inflating.pdf` (the password in a cross-reference stream met after the bound) hold both to it. The web's Flate decoding requires a stream's last block (a stream cut short is refused, as pdf-lib refused it) and stops feeding it there. Unpacking past the bound inside one object stream's parsed objects is not bounded beyond the bytes, and lopdf unpacks the cross-reference streams it follows (each within 64 MiB) before they are charged.
    - **What a reader shows.** A page's size is its CropBox clipped to its MediaBox (Letter without one, then cropped, as pdf.js does: `crop-no-media.pdf`; the MediaBox without a CropBox, or when they don't meet), and a page written without any MediaBox gets Letter, as pdf.js, PDFKit and PdfRenderer draw it; images are sized and drawn from it on every client (`cropped.pdf`). iOS draws the CropBox clipped to the MediaBox itself, falling back to the MediaBox only when nothing is left (CoreGraphics hands back a CropBox that misses the MediaBox as it is, and draws nothing of it), and the core writes the shown box out as the CropBox of each page it makes to draw, so PdfRenderer draws it too.
    - **Indirect nulls.** An inherited entry that is a reference to null, or to nothing, is absent on both engines (`null-indirect.pdf`).
    - **Pages across PDFs on the phones.** The core's writer refuses a PDF that passes 2,000 pages only with those before it as `too-many-pages-together`, and the phones say the web's words.
    - **Names.** Split, merged and images-folder names cut their base between whole code points so the whole stays within 255 (`fittedName` on every client). The next free name a save run takes ("(2)") is not cut.
    - **The room estimate.** Each output reserves each source's size shared out by the pages of it kept, of all it has (`outputSizes` on every client), not the whole of every source.
    - **The web's dialog.** No drawer opens once the dialog has gone, and a split stops drawing thumbnails when it does. Thumbnail canvases (the dialog's and the renderer's) are emptied once their bytes are made. Save as images' row and its bar count pages, not the PDFs read before them.
    - **The phones.** iOS draws the sheet's thumbnails in an actor of their own, off the main actor, skipping any whose thumbnail has gone by the time its turn comes. Android's sheet opens its renderers in one effect that closes whatever it opened when it ends, however far the opening got (a cancel during opening lost them before), and holds Save as images to twelve bytes a pixel of the heap left beside the PDFs read and a sixth kept back (`limits`).
- **Left for later.**
    - A version that lost a race offers no Save on top or Save as a copy here, as editing does; the person edits again.
    - A PDF of more than 2,000 pages added after another is refused as too many pages together, though it would be refused alone too (from the second review, P3).
    - The core's chain reader gives up on a chain it can't follow (an offset that misses its section); lopdf then reads, corrects or rebuilds it, each cross-reference stream it unpacks on the way held only to 64 MiB.
    - The phones read in a tool run, so reading waits behind another run there; the web's look never does.
    - lopdf's parsed document can't be wiped when dropped, as the core's own buffers are; the input and the output are.
    - Android has no drag in the page list (buttons and TalkBack actions only).
    - Not run: WebKit's e2e. The iPhone sheet was run end to end against an isolated server with the follow-ups (2026-12-01): a new version with pages turned, moved and removed, a merge, a split, Save as images of `cropped.pdf`, the 2,000-page refusal across two PDFs and `inflate-stream.pdf`'s refusal. The Android sheet was run the same way against an isolated server after the review fixes: a new version with pages turned, moved and removed, Save as images of `cropped.pdf` (1125×1500, 833×625, 833×1250), and both refusals. Android's sheet thumbnail of a page whose CropBox misses its MediaBox is blank (PdfRenderer draws nothing of it); its saved image is right, drawn from the page the core makes to draw.

## As built: (d) Extract (2026-11-29)

On the web, the Rust core, iOS and Android together.

- **Entry.** Extract on one zip (by type or `.zip`): the row menu, the context menu and the selection bar's More on the web (Drive Home included), the item menu and the selection's More on iOS, the item sheet and the selection's menu on Android. Offered where the person may add to the archive's folder, as One PDF and Edit pages are: their own folders and a family folder this device may write. Not yet in someone else's share for a viewer: "into my files" needs a destination picker, which none of the tools has yet (a follow-up for all of them).
- **Dialog.** What the archive holds ("14 files, 8 folders, 474 B"), the new folder ("Into a new folder, “Photos”", the next free name there), how many items won't be extracted, the password when a kept file needs one (checked by the look before Extract is offered; a wrong one is said), the large-file card past 1 GiB declared (1 GiB to a quarter of memory on the phones), or the refusal alone. On the web the look is a viewer's look in the extraction's tools worker; on the phones a tool run.
- **One plan, two twins.** `apps/web/src/lib/extract/plan.ts` and `crates/hushos-core/src/tools/extract.rs`, held to `e2e/fixtures/archives/extract.json` by both suites, and through the core by the iOS and Android suites too:
    - the caps, in this order: 10,000 entries; each kept file's method and encryption (an entry HushOS can't decode refuses the run: a tree with a hole is not the archive); 256 MiB an entry; 4 GiB in all; a declared ratio of 200:1 once an entry declares over 1 MiB; then at most 10,000 folders made, a cap this note didn't have (each folder is a request, and 10,000 entries 32 deep could ask for 320,000);
    - the path function of section 3: backslashes separate; a leading separator (UNC paths among them), a drive letter on the first part and any `..` are refused, never resolved; `.` and empty parts go; each part is the download's safe name (`saveName`); more than 32 parts is too deep;
    - **skipped, not refused**: a refused path, a part too deep, a link (a Unix link mode, directories included) and a special file (a device, FIFO or socket) are left out and named in the summary; the rest is extracted. Mac resource entries (`__MACOSX/`, `._x` beside `x`) are left out quietly and counted, as the list hides them. An archive that leaves nothing to make is refused (`empty`);
    - **names in a folder compare as every client's next-name does: case aside, after NFC**, not exactly as section 3 says, because the save path would rename case twins anyway and the plan's names must be what lands. Folders named alike are one folder, in the first spelling; a file whose name a folder or an earlier file took takes the next number, in the directory's order, cut to stay within 255 bytes;
    - **leading dots are kept** (owner, 2026-11-29): `.gitignore` stays `.gitignore`, `.git/` stays `.git/`, `..hidden` and `...` as they are; trailing dots and spaces still go. A kept name passes Drive's `checkName` (the page's plan check holds every name to it); `.` and `..` stay dropped and refused. `extract-dotfiles.zip` holds it on every client.
    - Files are inflated in the order of their data in the archive (the tool reader reads forwards); names are given in the directory's order.
- **Shared fixtures.** `make.ts` writes `extract-tree.zip` (Unicode names, empty folders, a folder by its MS-DOS attribute alone, a folder spelled twice, case twins, a file and a folder of one name, an archive inside), `extract-paths.zip` (every refusal, device names, invisible characters, edges, NFC twins, 300-byte names twice, 32 and 33 parts), `extract-links.zip` (a link, a link to a folder, a FIFO, character and block devices, a socket, setuid), `extract-late-crc.zip` (a good file, then a folder and a file with a wrong CRC), `extract-folders.zip` (10,400 folders from 400 entries) and `extract-dotfiles.zip`, each carrying the canary; and at test time `extract-entries.zip` (10,001), `extract-total.zip` (17 × 256 MiB) and `extract-roomy.zip` (2.2 GiB within every cap, past a new account's room). The (a) fixtures that fit are in the table too: the bombs, the liars, the overlap, the CRCs, the passwords, the names. `extract.json` is written by `make.ts`, each file's SHA-256 from the bytes the script wrote, the expected paths written out by hand. A Vitest suite checks the new fixtures through Python's `zipfile`.
- **The web's run** (`lib/extract/make.ts`, `extract.tool-worker.ts`). One tool run whose first result is the plan as JSON. The harness gained one thing: a save path's `onOutput` may return a promise, and the worker is held until it settles, the watchdog's clock stopped meanwhile. While it is held the page checks the plan (`ledger.ts`: names Drive takes and the path function would make, none twice in a folder, each folder after its parent, the caps, the depth worked out by the page), the depth under the destination (its listing's ancestors, plus the new folder, plus the archive's, at most 64), and starts the save run with every file declared (room refused before anything exists); then the new folder and its whole tree, four creations at a time. Each file after must be the next planned, at its exact size; it goes into its folder as it comes, dated by the entry (its Unix time, else its MS-DOS time as local time), and is released when its upload lands, so at most 512 MiB wait.
- **The row** in the transfers panel: "Extracting Photos.zip", "Making folders, 12 of 340", "120 of 800 files" over the bytes saved, then "Extracted into “Photos”" with what was left out ("Left out: “link” (a link), “../evil.txt” (outside the folder) and 2 more."). Its uploads are claimed by the row (`claims`), never rows of their own, and each leaves the transfer list as it lands. Cancel asks "Stop extracting?" with "What was extracted so far is deleted." No Pause: the row's Pause pauses one upload, and an extraction has many (a follow-up).
- **All or nothing.** A cancel, a refusal while inflating, a mismatch, a 402, a lock or a sign-out cancels the save run, which deletes the new folder forever with everything in it (the server's fan-out marks what it held). The row says why; a clean-up that couldn't finish says what may still be there. The run's journal row carries `tool: 'extract'` (a word, never a name), so the next open asks "Extracting into a folder was interrupted. Delete what was made?". It doesn't name the folder from its metadata yet.
- **The phones.** The core's `ZipArchiveSession` gained `extraction_plan(entry_bytes)` and `extract_file(index, entry_bytes, control)` (the whole entry, held to its declared size, CRC or AES code checked; refused past the cap, and for a special file), and `extract_limits(memory)`: an entry at most a sixteenth of the device's memory (64 to 256 MiB), the card at a quarter (256 MiB to 1 GiB); Android lowers the entry cap to a third of the app's heap. (Since streaming, the plan takes no cap and the sixteenth is what is held whole: see "After streaming".) `Extract.swift` and `Extract.kt` run it all in one `ToolRuns` run over the archive viewer's source (`underArchiveControl` on iOS, `CallControl` on Android): the plan, the password, the depth, then a wait on the save path for the room, the record and the folders (`Extract.waiting`: the watchdog told twice a second that the run is waiting, ended when the run is), then each file, charged to `ToolRuns.budget` as a lease given back when its upload lands, saved two at a time on Android and as tasks on iOS. The sheets (`App/Viewers/ExtractSheet.swift`, `ui/viewers/ExtractSheet.kt`, the run in `DriveViewModel` on Android) show the look, the password, progress and Stop (asks first); words are the web's.
- **Tests.**
    - Web: `plan.test.ts` (the path function by table, every name it keeps one Drive takes, numbering within 255 bytes, every cap at its boundary, names in a folder, the summary), `fixtures.test.ts` (every fixture as `extract.json` says, with zip.js inflating as in the worker, dots kept and stripped, and Python's reading of the new fixtures), `ledger.test.ts` (a hostile plan: slashes, controls, device names, two dots, 256-byte names, case twins, a file named as a folder, a parent after its child, 33 levels, a total that isn't the sizes, a result out of order or of the wrong size), `run.test.ts` (a save path's promise holds the worker past the watchdog; its rejection fails the run).
    - Core: `extract/tests.rs` (the table, dots both ways, the path function, numbering, the caps at their boundaries and a phone's lower one, names in a folder, the limits by memory, a session extracting a planned file and refusing one past its cap and after a cancel).
    - iOS: `ExtractTests` (the committed fixtures through the session as the run reads them, the words, the folder's name, the summary, the depth, the caps, a three-second wait under a two-second watchdog and a cancel during one). Android: `ExtractTest` on the JVM (the same, plus the heap's share).
    - e2e `extract.spec.ts`, against the production build: the tree byte for byte through a download of the new folder (SHA-256) and its empty folders looked at, the worker served the policy that names no source, one row for the run; paths and links as the table says and named; the overlap, the declared ratio and a compression HushOS can't open refused in the dialog with nothing made; 2.2 GB refused for room with nothing made; a late CRC and a size liar leaving nothing; the password; a cancel half-way leaving no folder and no open upload; then the canary absent from every object, IndexedDB, Cache Storage, the private file system and the profile on disk, after the cancel too.
- **Bundle.** The drive shell's chunk 6,040 → 6,052 bytes gzipped. The drive's eager chunks together about +0.9 KiB (the shared drive chunk +330, folder view +320, the chunk Home shares +255). The worker (46.5 KB gzipped, zip.js inside), the dialog (1.2 KB) and the run (`make`, 4.1 KB more) load on first use.
- **After the first review.**
    - **Leading dots kept** (owner): `extractName` on both twins, `.gitignore` and `.git/` as they are; the real `checkName` holds every kept part in Vitest, and the e2e saves `.gitignore`, `.git/config` and `...` through Drive and reads them back.
    - **The password is tried on a kept locked file first** (`lockedIndex`, the lowest in the directory, on every client): a smaller Mac resource entry under another password no longer makes the right one look wrong (`extract-mac-password.zip`).
    - **Numbering goes on from where a name's last stopped** (per folder and name), so 10,000 files of one name cost 10,000 tries, not 50 million; the names are the same as before.
    - **Stops that came early or late.** The web waits for a save run still starting and cancels it (its record and Web Lock with it), and starts no worker once stopped while the destination was looked up. The phones hold the save run in a holder that remembers a stop: a run whose start answers after it is refused, and cancels itself before its first write.
    - **Failures said in their own words.** The first upload that fails stops the web's worker at once, and its words are the row's; the phones keep the save path's refusal (no room, read-only) and stop through ToolRuns, and say them after the clean-up.
    - **The phones' uploads.** At most four at once, by count (iOS a counted condition, Android a semaphore). Android also holds the arrays waiting for upload to a third of the app's heap, reserved by each file's declared size before it is inflated; every file's budget lease and heap share is given back exactly once, by its upload or by the clean-up when a cancel drops it from the queue. A Stop ends the wait for uploads at once (iOS cancels the save run in its cancellation handler first; Android waits as a coroutine, its completions held to the job, `holdTo`). The iOS sheet's look is cancelled when the sheet goes.
    - **What was left out is shown until read** on the phones (iOS's notice without a timeout and with every line, Android's `notifyUntilRead`); a plain "Extracted into …" stays a passing notice.
- **After the second review.**
    - **The phones read the archive through the viewer's registry** (`OpenArchive.open`, Android's `Vault.openArchive`): its family gate or scope is taken before its key, the session is registered, a family's forget or proof closes it and ends the run (its own thread's control is one of the archive's calls, `OpenArchive.onRun`), and what the run made is removed, the family's words said. Inspections too.
    - **The web writes only into the archive's own folder in its own workspace** (`isArchiveFolder`), checked by the run itself and by Home before the dialog: a cached listing answered for another mounted workspace is never written into.
    - **The next file is inflated only once it fits** beside what waits for upload (the web's `PlaintextBudget.whenFits`; anything fits when nothing waits); the phones charge a file's declared size to the budget before a byte of it is inflated.
    - **Dotfiles are numbered after their leading dots** ("..hidden (2)", ".env (2).local", and "...(2)", without a space a safe name would drop), so the plan stays one the page takes; an archive named "..zip" or "...zip" extracts into a folder named after the whole archive. Android ends an extraction on every account change (a sign-in replacing the vault, an account deleted).
- **After streaming (2026-11-30).** The per-entry cap is gone on every client; an entry too large to hold streams into its upload.
    - **What is held and what streams.** An entry up to what one in-memory upload holds is inflated whole as before: 256 MiB on the web (`EXTRACT_LIMITS.holdBytes`, the tools' `RESULT_MAX_BYTES`), `extract_limits`' `hold_bytes` on a phone (a sixteenth of memory, 64 to 256 MiB; on Android at most a third of the app's heap). A larger one streams. The plan no longer refuses `entry-too-large`; `zeros-1g.zip` is now refused for its ratio and `zip64-5g.zip` for its total. No client makes a thumbnail for an extracted file (none did before), so nothing about thumbnails changed; were one added, only a held entry could have one.
    - **The core** gained `Zip::extract_to` and `ZipArchiveSession::extract_file_to(index, sink, control)`: the entry a MiB at a time into an `EntrySink`, held to its declared size at the byte past it, its last piece handed over only once its CRC or AES code and size checked out, so a damaged entry never gives the app its declared bytes in full. A wait on the sink stops the watchdog's clock, as a download's does. `extract_file` keeps its cap and refuses `entry-too-large` past what it may hold.
    - **The web's worker** (`engine.ts`) hands a streamed entry on in pieces of exactly 8 MiB (an upload chunk) but the last, the last after the archive checked the entry. The page's ledger takes a streamed file only as those pieces, adding up to its size. `make.ts` feeds them to one upload through `UploadFeed` (`packages/drive/src/upload-feed.ts`): the upload is begun at the declared size, the engine (`transfers.ts`) takes each piece when it has room, at most four chunks ahead of the store (`FEED_WINDOW_BYTES`), moves it into a streamed source in the crypto worker (`driveSourceAttach` with a size, `driveSourceAppend`, `driveSourceTrim`), and lets it go once the store has its chunk; only then is its room in the budget given back. The part reaching the end waits for the feed to `end()`, which the page calls only when the file's last piece came. A feed that fails, ends short or runs long fails its upload, which the run's stop aborts; an upload that would have to start over after its first bytes were let go of fails (`FEED_RESTART`). Each next piece, and the next file, waits for a piece's room under the budget, the pieces the upload still holds counted (never the file's size). The engine reserves a part before it fetches the part's address, so pieces arriving while addresses past the first 64 are fetched never send a part twice. A stored piece is given back only once the worker confirms it let go of it (a refused trim fails the upload), a piece that is a view onto a shared buffer is copied before it is moved, and the page's timer for a worker request starts when the worker begins it, so an append waiting behind a slow part's PUT is never taken for a stalled worker. The streamed fixture numbers each MiB, so a part sent twice or out of order changes its SHA-256.
    - **The phones** stream through an `EntryStream` (iOS `HushOSKit/Transfers/EntryStream.swift`, Android `data/transfers/EntryStream.kt`), an `EntrySink` the run's thread writes as the core inflates and the upload reads a chunk at a time, holding the pieces as written and letting each go once read (Vault's `.stream` / `Plain.Streamed` source, `uploadStreamed`), 8 MiB at most between them. The read that reaches the end waits for `finish()`, called only once the core returned. A streamed file is charged 24 MiB to the budget (and Android's heap allowance), not its size. A save run's key-change retry can't seal a streamed file afresh once read: the run stops instead.
    - **Resuming.** As before, a result never resumes after a reload or an app kill: the save run's row and the next open's "interrupted" prompt delete what was made, a half-sent streamed upload included (its reservation is aborted, it was never completed).
    - Tests: the core streams a 300 MiB entry byte for byte a MiB at a time and refuses a long, short and bad-CRC entry without handing its bytes over whole; the web's engine does the same over the generated `extract-stream.zip` (300 MiB in 4 MiB, never committed) and crafted liars, the fixtures table is extracted streamed in seven-byte pieces as well as whole on the web and in the core, the ledger takes only exact pieces, `make.test.ts` holds the budget to the pieces held (never the file) and a damaged stream to an upload that never ends, `transfers.feed.test.ts` holds the engine to the window, the end and the restart, and `session.source.test.ts` the worker's streamed source; iOS and Android stream every file of `extract-tree.zip` byte for byte through an `EntryStream`, refuse the late CRC, the size liar and the short entry without the upload reading them whole, and a save run lands a streamed file and lands nothing when its stream fails; e2e extracts the 300 MiB file on the production build and reads it back by SHA-256.
- **Left for later.**
    - Results into one's own files from someone else's share (a destination picker for every tool); Pause for a run of many uploads; naming the interrupted folder from its metadata; the phones' interrupted prompt and transfers rows (as for (b) and (c)).
    - The e2e for a family folder read-only on this device: the run asks the destination's write gate before anything is made, as every tool's does (`startSaveRun`'s `refuseWrite`, the save path's own tests), and the entry isn't offered there; no e2e drives a family into that state for this spec.
    - Not run: WebKit's e2e; the phones' sheets end to end against a server.

## As built: (g) tar (2026-12-01)

On the web, the Rust core, iOS and Android together.

- **Which files.** `.tar`, `.tar.gz` and `.tgz`, or the types `application/x-tar`, `application/x-gtar` and `application/x-compressed-tar`, open in the archive list and offer Extract (`lib/archives/format.ts`, iOS `ArchiveEntries.isTar`, Android `ArchiveTree.isTar`). The name decides zip or tar, never the bytes, so every client reads a file that is both as the same one and opening a zip never fetches its start to sniff it; within a tar, the first two bytes say whether it is gzipped. A `.gz` that isn't named a tar, `.tar.bz2`, `.tar.xz` and `.tar.zst` stay files.
- **One face.** A tar is listed into the zip's own records (`ZipEntry` on the web, `Entry` in the core), so the folders, the hidden Mac files, the preview limits, the extraction plan, the path function and the sessions are the zip's; only reading an entry's bytes is the tar's. On the web `TarArchive` (`lib/archives/tar-archive.ts`) sits beside `ZipArchive` behind the same calls, and the archive and extraction workers open whichever the page names (`openArchiveSource`). In the core `Zip::open_tar` lists into the zip's records and `Zip::inflate` hands a tar's entries to `tools/tar.rs`; the apps open it with `ZipArchiveSession.openTar` and `openLocalTar`, every later call unchanged.
- **The parser** (`lib/archives/tar-format.ts`, `crates/hushos-core/src/tools/tar.rs`, ported line for line): ustar; pax `x` (`path`, `size`, `mtime`; an empty value deletes); `g` read and ignored, so the next entry keeps its own name (Python's tarfile applies it; bsdtar and HushOS don't); GNU `L` and `K`; octal and base-256 numbers; the header checksum, unsigned or signed, on every header. The prefix field is a prefix only under the POSIX magic `ustar\0`: in a GNU header those bytes are its times (Python applies them as a prefix; bsdtar and HushOS don't), in a v7 header nothing. Names are UTF-8 when they are, else Latin-1. Pax and long-name records past 1 MiB refuse the archive, as do a malformed pax record, a record with no entry after it and an archive that ends inside an entry. The `tar` crate isn't used: it reads a long name or pax record whole whatever it declares.
- **Links and special entries.** Hard and symbolic links are listed as links (never opened); devices and FIFOs are listed, and left out and named by Extract; GNU sparse entries (`S`, or pax `GNU.sparse.*` keys, named by `GNU.sparse.name`) and multi-volume ones (`M`, `V`) are listed as items HushOS can't open (the zip's `method`) and refuse an extraction. Every other type is a file, as POSIX says (`0`, NUL, `7`), a directory when its name ends in `/`. **A link, device, FIFO or folder whose size says data follows refuses the archive** (`link-size.tar`): Python and bsdtar read that data as the next headers and list an entry other readers skip, the two-readers-see-different-files case section 3 refuses for zips.
- **tar.gz.** Listed to the end of the gzip stream, so every member's CRC-32 and size are checked before anything is shown, and opening an entry decompresses from the start to it (both bytes counted as the session's grant, the whole archive's).
    - The web tries the browser's `DecompressionStream('gzip')` first. Chromium's (and Node's) fails at the second member ("Junk found after end of compressed data", checked 2026-12-01); a pass that fails for the decoder, or ends without the tar's end block, lists again from the start with fflate's streaming `Gunzip`, whose verdict is final, and the archive reads its entries with whichever listed it. fflate checks neither a member's CRC nor its size and drops up to three bytes after the last member quietly, so `tar-archive.ts` checks each member's trailer (the eight bytes before the next member's header, from `onmember`) and holds the last member to the file's last eight bytes.
    - The core frames members itself over `flate2`'s raw inflater, as fflate reads them (magic and method checked, other flags and the header CRC not), and checks each trailer.
    - Anything after the last member, zeros included, refuses the archive on every client (Python's gzip passes trailing zeros over).
    - **Bombs**: 200:1 on the stream as a whole once 1 MiB has come out (`gzip-ratio`, a new refusal: "This archive expands far more than ordinary files do, which is how some archive bombs work. HushOS won't open it."), 32 GiB decompressed while listing (`directory-too-large`'s words), and no more than 1 MiB of compressed input that brings nothing out (a 2 MiB name in a gzip header, which fflate would otherwise hold whole).
    - **Read once to extract.** A tar.gz's stream is kept between reads where the last stopped (`#cursor`, the core's `Cursor`), so extraction, which reads files in the order of their data, decompresses the archive once to list it and once to extract it, never once a file; a read of an earlier entry starts a new stream. A tar has no checksum of its own, so nothing is checked per entry; a tar.gz's members were all checked when it was listed, over the same authenticated bytes.
- **Plain tar** is listed a header at a time through a 64 KiB window by range, skipping every entry's data; an entry is stored, so the viewer reads a large one by range at any size, as a stored zip entry (and says it can't check it first).
- **The large-file card.** A tar past 512 MiB is listed only once the person asks: "This archive is 1.2 GB. Listing what's inside reads all of it, which may be slow." (web `LargeFile` kind `archive`, iOS `ArchiveScreen`, Android `ArchiveBrowse.held`). No ceiling: the list's own caps refuse past it.
- **Words.** The archive refusal "This archive is damaged, or isn't a zip archive HushOS can read." became "…isn't an archive HushOS can read." on every client.
- **Fixtures.** `e2e/fixtures/archives/make-tar.ts` writes every tar fixture block by block into `e2e/fixtures/archives/tar/` and their table `tar.json` (the list, each file's SHA-256, what extracting it makes, by hand): an ordinary tar, the same gzipped, in three gzip members (cut inside a header and inside a file) and with every optional gzip header field; pax (a long path, a size the ustar field doesn't say, a global record, a link path, GNU's pax sparse format); GNU (long names and link names, a base-256 size, an old GNU header whose prefix field is its times); v7 (no magic, a folder as a file with a trailing slash, a Latin-1 name); links, a hard link, devices, a FIFO, a setuid file and a file "through" the link; `extract-paths.zip`'s names plus a pax path and a GNU long name that climb out; a GNU sparse entry; a volume label and a continuation; and the refusals: a bad checksum, a truncated tar and tar.gz, a link with a size, a malformed pax record, pax and long-name records of 2 MiB, 100 MiB of zeros, a bad CRC, a bad size, junk and zeros after the gzip stream, an empty archive. At test time: `stream.tar` and `stream.tar.gz` (a 300 MiB file, each 4 KiB numbered, about 40:1) and `bomb-40g.tar.gz` (40 GiB of zeros in about 40 MB). `tar-fixtures.test.ts` checks them through Python's tarfile, gzip and zlib.
- **Tests.**
    - Web: `tar-archive.test.ts` (every fixture as `tar.json` says, as the worker tries the decoders and through fflate alone; the browser's stream alone failing on `multi.tar.gz`; member CRC and size checks fflate lacks, a bad first member, a byte after the last; 40 GiB of zeros stopped having read under 4 MiB; records refused at the cap and listed past a raised one; the 32 GiB cap; the quiet rule; a 300 MiB entry downloaded byte for byte in pieces of at most 1 MiB, refused for preview, by range only when plain; a stop part-way; a tar.gz read once for all its files), `lib/extract/tar.test.ts` (every fixture extracted as `tar.json` says, whole and in seven-byte pieces; the 300 MiB file streamed in 8 MiB pieces, plain and gzipped), `format.test.ts`, `tar-fixtures.test.ts`.
    - Core: `tools/tar/tests.rs` (the table, listing and extraction, held and streamed; three members and every member checked, anything after the last refused; records at 1 MiB taken and one byte past refused; the quiet rule; the bomb read under 4 MiB; the 300 MiB file downloaded and streamed byte for byte, refused whole past what is held, stopped by a close; once for all files; the apps' session over a kept copy, a zip opened as a tar and a tar as a zip refused).
    - iOS `TarTests`, Android `TarTest`: which names open, every fixture listed and extracted as `tar.json` says through the core's session, a tar.gz's files streamed through an `EntryStream` byte for byte.
    - e2e `tar.spec.ts`, against the production build: a tar.gz listed in the tools worker served the policy that names no source, a folder, the hidden Mac file said, a preview and a download by SHA-256; three gzip members listed to the last entry; a link with a size, 100 MiB of zeros and a sparse entry refused in their words; a tar.gz's tree extracted byte for byte; links, devices and paths outside the folder left out and named, nothing escaping; a sparse entry refused before anything is made; a 300 MiB file streamed out of a tar.gz into its upload and read back by SHA-256; a cancel half-way leaving nothing; then the canary absent from every object, IndexedDB, Cache Storage, the private file system and the profile on disk.
    - Not built: a fuzz target for tar (the `archive` target and `differential.ts` cover zips only); the phones' card past 512 MiB is not covered by a test.

## Open questions for the owner

1. **HEIC decoding outside Safari.** libheif with libde265 is LGPL and licence-compatible, but HEVC is patent-encumbered, and shipping a software decoder from hushos.com may need a licence in some countries. Ship it, or convert HEIC only where the browser decodes it (Safari) and say so elsewhere?
2. **editing-design.md assumes `wasm-vips` reads HEIC** (milestone 3, "HEIC to JPEG"). Its stock build reads HEIF as AVIF only, as far as is known, so editing needs the same decoder as question 1. Confirm before milestone 3 relies on it.
3. **pdf-lib's upstream** has had no release since 1.17.1 (2021), and it would parse untrusted PDFs. Use it pinned in a worker behind the watchdog, or the maintained MIT fork `@cantoo/pdf-lib`?
4. **Results don't survive a reload** (no plaintext stash; "Run it again" instead). Accept, or later seal queued results under a device-local key derived as editing's drafts are, so a reload resumes?
5. **Save a copy writes decrypted bytes to the origin private file system today** (`lib/drive/transfers/stash.ts`), which this note forbids for tools. Leave it, or move it to the same sealed approach in its own change?
6. **Quota for an editor in someone else's share** is checked only by the server's 402 mid-run. Accept, or add a server check that a run's total would fit, which tells editors roughly how much room the owner has?
7. **Cancel deletes forever** what the run made, all or nothing. Confirm, rather than keeping finished files.
8. **Metadata.** One PDF leaves out image metadata by default; Convert keeps it unless asked. Confirm the difference.
9. **The limits** of section 3, above all 4 GiB and 10,000 entries for extraction and 256 MiB for PDF work. (Extraction's 256 MiB per entry is gone: entries past it stream.)

Open for step 11 (2026-11-17):

13. **wasm-vips needs threads, and a tools worker gets none.** wasm-vips's README (checked 2026-11-17) says a site using it must be cross-origin isolated: `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Opener-Policy: same-origin` on the page and on its script. That is for SharedArrayBuffer, which its Emscripten threads use, and those threads are workers it starts itself. HushOS sends COOP `same-origin` but no COEP, and a tools worker's policy refuses any worker of its own (`worker-src 'none'`) and any script load. So the stock build cannot run in a tools worker as built here. The ways on: a single-threaded build of wasm-vips (Emscripten without `-pthread`), slower on large images, which fits the policy as it is; or COEP `require-corp` on the whole app (every cross-origin resource, the object store's included, would need CORP or CORS headers) plus a narrow exception for the worker's own thread workers, which reopens part of what the policy closes. The recommendation is the single-threaded build, measured on the oldest supported iPhone before (e) ships. Nothing was added.

Open in editing-design.md that bear on milestone 1 (that document's decisions are not changed here):

10. **When the stale check fires.** Until milestone 2's `versionOf`, a stale save is caught at upload completion, not at begin: the bytes go up and are then aborted or attached as a copy. Accept that for milestone 1, or move the begin-time check forward?
11. **Family folders.** editing-design.md names owners, editors, viewers and link visitors. Confirm that family members edit family files, refused while the folder is read-only on the device or its keys changed.
12. **Text above 8 MiB** opens read-only there. Should the large-file card's Continue allow editing up to a higher ceiling, or stay read-only? This note assumes read-only.

## Owner decisions (2026-10-19)

The open questions above are answered as recommended, with two changes:

- **Results and reload (4):** accepted that a tool's results don't survive a reload, but while any result is still waiting to upload, the page asks before it unloads (`beforeunload`), so a reload or close isn't silent. One listener asks for everything that would be lost (uploads, results waiting to upload, results not yet handed over: `apps/web/src/lib/platform/leave-guard.ts`), so the browser never asks twice.
- **Text over 8 MiB (12):** opens read only, with the large-file card offering editing behind a warning about memory and speed, up to the text ceiling.
- **PDF writing:** `@cantoo/pdf-lib` (MIT; 2.7.1, actively released, though its maintainers promise support only for their own roadmap), pinned to an exact version and run in a worker; vendored if it goes quiet. pdf.js stays the reader (rendering, PDF to images, page thumbnails).
- **HEIC (1):** convert only where the browser decodes HEIC; a software decoder waits for a licence and patent check. **wasm-vips and HEIC (2):** verified in that PR.
- **Save a copy (5):** its stash is sealed in the worker under a key derived from the account key and deleted on an explicit lock or sign-out (done; drive-design.md, the queued-upload journal). The copy uploads from the in-memory byte source of section 2, which landed with it, so it is never a Blob.
- **Out of room in someone else's share (6):** a clear "no room" message and a clean-up; the owner's free space is never revealed.
- **Cancel (7):** all or nothing, Trash for editors. **Metadata (8):** One PDF drops image metadata by default; Convert keeps it unless asked. **Limits (9):** as above. **Stale save (10):** accepted until milestone 2. **Family members edit family files (11):** yes.
