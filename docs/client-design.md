# hushos-client: one client for the phones and the desktop

This document plans `crates/hushos-client`, a Rust crate that decides what a HushOS client does: which page of changes to ask for, what to keep, what to open and in what order. It sits above `crates/hushos-core`, which seals, opens and checks. The apps keep the network, the storage, the key store and every screen.

Today that logic is written in Swift, again in Kotlin, and again in TypeScript for the web. Windows and Linux would need a fourth version. This plan makes the next version the one the native apps share.

It builds on `docs/drive-design.md` (Native clients, sync, and file-system providers) and covers the crate, its first piece, and the Mac app that uses it from the start. Windows and Linux get their own design later.

## Decisions

Settled with the owner (2026-12-02):

- **The name is `hushos-client`.**
- **The crate comes before the Windows and Linux apps**, and the phones move onto it one piece at a time.
- **The Mac app starts with it**, so the crate is never shaped by phones alone.

The crate and its first piece are built (step 1 of section 8), and both phones' builds carry it (step 2). The Mac's and the iPhone's saves from disk go by its rules since 2026-12-04 (`disk.rs`). No app uses the feed yet. `crates/hushos-client/AGENTS.md` holds the rules as they are in the code.

Decided in this document, for the owner to confirm or overturn:

- **The crate returns steps; it never does them.** It says "ask for changes since 41" and the app answers with the page (section 2).
- **The first piece holds no keys and no names.** It is the change feed, the mirror's rules and the shape of the tree (section 3).
- **Storage stays in the apps for now**, behind one small contract (section 4).
- **No WebAssembly in the web app yet.** CI compiles the crate for the browser from the first pull request, so the door stays open (section 6).
- **The web runs the same scenarios as Rust**, so the two implementations that remain can't drift quietly (section 5).

## 1. Why now

### What is written more than once

| What                                                      | Swift                              | Kotlin                      | Web                                                     |
| --------------------------------------------------------- | ---------------------------------- | --------------------------- | ------------------------------------------------------- |
| The feed and the catalogue                                | `Vault+Catalogue.swift`, 370 lines | `Catalogue.kt`, 293 lines   | part of `packages/drive/src/client.ts`                  |
| The mirror on disk                                        | `Mirror.swift`, 152 lines          | `Mirror.kt`, 173 lines      | `packages/drive/src/mirror.ts`                          |
| All client logic under the screens, native parts included | `HushOSKit`, about 32,400 lines    | `data/`, about 38,600 lines | `packages/drive`, `packages/crypto`, `apps/web/src/lib` |

### They already disagree

Reading the three feeds side by side for this document found four differences.

| Case                                                 | Web                                                              | iPhone                                     | Android                                  |
| ---------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------- |
| A folder deleted forever, until 2026-12-02           | What was inside goes with it at once (`dropBelow`, `removeTree`) | Only the folder went                       | Only the folder went                     |
| Where a sync starts                                  | Where this tab's catalogue stands                                | Where the shared mirror stands             | Where this vault's catalogue stands      |
| Someone else clears the mirror during a pull         | The page is refused and the pull goes back                       | Prevented by a turn, within one vault only | A generation number and a refilling flag |
| Fields of a row this version of the app doesn't know | Kept                                                             | Lost: the row is decoded and encoded again | Kept: the server's JSON is stored        |

**The first one was a bug people could see**, fixed on both phones, and the web's rule with it, before this work starts.

- A folder in the trash hides what is inside it. When the folder was deleted forever, the phones dropped only the folder's row, and an item whose parent isn't known counts as live (`catalogueAll`).
- So its files came back in Recent and search until the server's purge job deleted them. That job runs every 15 minutes (`packages/jobs/src/worker.ts`).
- A cold start during that time found rows without a parent, took that for a missed page, and downloaded the whole tree again.
- The web never showed them. Nothing carried the rule across.
- The web's own rule was not safe either. It dropped the contents from disk when a pull broke off too. If a folder had been moved out of the deleted one first, and that change was on the page that never came, what was inside it was missing from search and Recent on that browser from the next load on. All three now hide the contents instead and drop nothing until the server says so. A browser's mirror from before that is fetched again once, since nothing in it says what is missing.

The second and third are safe on iPhone today because the app process has one vault and the Files extension never changes the mirror's rows or cursor. They stop being safe as soon as a second process does, which a Mac makes likely. Starting from the mirror also lost changes on an iPhone with one vault, when a long sync broke off partway, until the app was opened again. That was fixed with the first.

## 2. How the crate works

### Three layers

| Layer           | Holds                                                                | Never holds                           |
| --------------- | -------------------------------------------------------------------- | ------------------------------------- |
| `hushos-core`   | Sealing, opening, signatures, trust verdicts, file formats           | I/O, or the order of a client's steps |
| `hushos-client` | The order of steps, what a reply means, what to keep, what to retry  | I/O, threads, a clock, a runtime      |
| The app         | Requests, the database, the key store, background transfers, screens | Rules another app also needs          |

`hushos-core`'s rule, "No I/O", holds for `hushos-client` too.

### Steps, not callbacks

The app starts a session, does the step it is given, and answers. The session then gives the next step.

```rust
pub enum FeedStep {
    /// Read the mirror's state: its generation and cursor.
    ReadState,
    /// GET changes?since=&limit=, answered with the body as it came.
    Ask { since: u64, limit: u32 },
    /// One transaction on the mirror, answered with Committed or Moved.
    Commit { batch: MirrorBatch },
    /// Read every row's shape, with the state they stand at, in one transaction.
    ReadRows,
    /// Open these rows from the mirror, in this order, at the version named. Parents come first.
    Open { rows: Vec<OpenRow> },
    /// Done: what changed, where it was and is, and whether the server was reached.
    Finished { report: SyncReport },
}
```

Why steps rather than the crate calling the app's network code:

- **The app can be stopped between any two steps.** iOS suspends, Android ends a job, a laptop closes its lid. Every commit is whole, so the next session starts from what was kept.
- **It fits how each app already works:** a Swift actor, Kotlin worker threads, and later a Rust process on Windows.
- **It can be tested without a network.** A test is a list of answers and the steps expected.
- **It leaves uploads possible.** Background `URLSession` and WorkManager move the bytes themselves, so the crate could never be the one calling.

Rules for every session:

- **One session at a time per mirror in a process.** A second `begin` while one runs is an error, not a wait. The apps already take turns (`withFeedTurn`, `syncLock`), and a missing turn should fail a test rather than corrupt a mirror.
- **No globals.** Everything hangs off one object per account and workspace, so a desktop can hold several accounts.
- **No time comes in.** A fill from nothing is judged by the server's change numbers, never by a clock (`crates/hushos-client/AGENTS.md`). Reading one would also fail in a browser.
- **A failed step is an answer too:** unreachable, refused, or signed out. The session decides what that means. Today each app decides for itself.

### What the Mac asks for that a phone doesn't

These are requirements for the first piece, so that it isn't phone-shaped:

- **Two processes over one mirror.** The app and the Finder extension run apart, and either may be the only one running. Every commit says what state it expects, and the store refuses it if that has changed.
- **Runs for weeks.** Memory must not grow with the number of syncs. A pull cut off by sleep resumes.
- **Large trees.** 100,000 items is the size to measure, not 2,000.
- **Finder needs to know what changed.** The report names each item, and the folders it left and entered.

## 3. The first piece: the feed and the tree

**In:**

- Asking for pages, starting over on `resync`, and carrying on a refill that stopped halfway
- What each commit writes, deletes and expects
- The tree's shape: id, parent, kind, change number, and whether it is trashed
- The order to open rows in, and which ones to open again after a folder's key changed
- What is live: not trashed, with no trashed or missing folder above it
- What a rebuild owes the next sync, after a failure in between too

**Out, for now:**

- **Opening rows.** The app opens them as today, with its keys and its trust checks. The crate sees envelopes as bytes it doesn't read.
- **Names**, so also sorting, search and Recent, which break ties by name.
- **Family folders and shares**, which have their own feeds and rules.
- **Writing** of any kind. (Since then: what becomes of a change made in the computer's file manager, as plain functions in `disk.rs`. The app still sends it.)

Nothing in this piece can lose a file or a key. If it goes wrong, the mirror is cleared and fetched again. That is why it goes first.

### Which behaviour wins

Where the three differ today:

- **A folder deleted forever hides its contents at once, and drops none of them** until each one's own deletion arrives (the rule on all three since 2026-12-02). One may have been moved out first, and what is inside it is never sent again.
- **Nothing is live under a folder that is trashed or confirmed gone.** A folder that is only being read again doesn't hide what is inside it. Rows whose parent was never seen wait, and are never listed.
- **A sync starts where this catalogue stands**, not where the mirror does (the web's and Android's rule).
- **A commit states the generation and cursor it expects** (the web's refusal and Android's generation, as one rule).
- **The tree takes a whole sync at once.** Halfway through, a folder may be gone while what was moved out of it still looks inside. Finder would delete those files and download them again. (The web and the phones file a sync at its end too. The phones lost what had arrived when it broke off, and this keeps it.)
- **A row is kept as the server sent it**, so a field this version doesn't know survives until an app that does (the web's and Android's rule).

Three rules are new, and no client has them yet:

- **A folder deleted forever leaves a marker in the mirror**, in its place, until nothing is under it. What was inside still has something above it, so the phones' separate list of such folders, and the rows they hold back for them, aren't needed.
- **A first download that is cut off carries on**, however often. A phone that is suspended every few seconds starts over today once the server has dropped any deletion, because the next try looks like a device that is months behind. The mirror keeps where the server was when the fill began, and each page says how far the server has dropped deletions.
- **"Start over" is heeded on every page**, not only the first. The server says it when it has dropped a deletion this device never heard of, which can happen between two pages. Filling from nothing is the exception, where it says so on every page and means nothing.

The iPhone's mirror holds rows with fields dropped, so it moves to a new generation once, which fetches the tree again. That costs each iPhone one full download of its list of files, not of the files.

## 4. Storage

The app gives the crate a store with one contract:

- `state(workspace)`: the generation, the cursor, whether the rows are whole (as they were at the end of the feed, not halfway through a sync), and where the server was when a fill from nothing that isn't done began
- `commit(batch)`: puts, deletes, the new cursor, and a clear if asked for, in one transaction. It is refused as `Moved` when the state isn't the one the batch expects.
- `rows(workspace)`: every row's shape with the state they stand at, read together. The shape is six small fields the store keeps in columns beside the server's JSON, so building the tree reads no JSON back.

`Mirror.swift` and `Mirror.kt` become that and little else. Thumbnails and sealed documents stay in them as they are.

**Why not SQLite inside the crate now.** It would be less code in the end, and Windows and Linux will need it. But Android and the crate would each bring their own copy of SQLite, and two copies opening one file in one process can corrupt it, because closing a file in one drops the other's locks. Moving safely means moving the thumbnails and documents as well. A Rust store comes with the Windows and Linux work, and the phones can take it later if it proves better.

**What has to be measured:** rows cross between Rust and the app twice, once in the page and once in the commit. (Reading the tree back no longer adds a third.) At 100,000 rows that may cost too much. If it does, the app keeps the page and the commit names rows by id.

## 5. Tests

- **Shared scenarios**, in `crates/hushos-client/fixtures/feed-scenarios.json`: what the server holds, what fails, what another process does in between, then the outcome. Rust runs them through the crate. The web runs them through `packages/drive` with its in-memory mirror. They are written by hand with stated outcomes, as the join scenarios in `hushos-core` are.
- **The scenarios start from the tests we have:** `CatalogueFeedTests.swift`, `client.catalogue.test.ts`, `mirror.test.ts` and `FilesChangesTest.kt`. Each one was written for a real fault. The deleted folder in section 1 is added.
- **A random one:** a made-up server, with changes, drops, failures and a second process in any order. At the end the mirror must equal the server, and every difference must have been reported. A failing order is printed so it can become a scenario.
- **The phones keep their own tests**, which then check the joins: the store's contract, the turn, and what Files is told.
- **What they found when they were written:**
    - The web lost files in one scenario: a folder moved out of a deleted one came back empty after a reload, when a sync broke off between the two (section 1). That is fixed. It still misses a deletion the server forgets between two pages, which is listed in the web's runner as an expected failure until it is fixed.
    - The server had a fault of its own, fixed on 2026-12-03. When the newest change in a workspace was a deletion it had since dropped, a device that filled from nothing was told to start over on every sync.
- **CI must be told about the crate.** The Rust job runs `cargo test -p hushos-core` by name, so a new crate would go untested without an error. `core:check` already covers the workspace.

## 6. WebAssembly

**Not in the web app yet, but compiled for it from the first pull request.**

What we know:

- `hushos-core` builds for WebAssembly without its Swift and Kotlin bindings (`wasm32-wasip2`, tried on 2026-12-02). The browser's target, `wasm32-unknown-unknown`, has not been tried. It needs the `getrandom` crates told to use the browser's random numbers.
- Our content security policy already allows WebAssembly, for the image and PDF tools.

Why not now:

- **The web has the most careful version of this code.** It handles several tabs over one mirror, and it already follows most of the rules in section 3. Replacing it first would risk the best one to fix the others.
- **Two implementations check each other.** Shared fixtures and differential fuzzing between Rust and TypeScript find faults that one implementation can't see in itself. That matters most for the cryptography.
- **It would load for everyone.** The image and PDF tools load only when used. A client would load at every sign-in, and we don't know its size yet.
- **The keys live in a worker**, and the catalogue lives on the page. Moving the client means redrawing that line, which is a security change and needs its own design.

What we do from the start, because it is cheap now and expensive later:

- CI checks that the crate compiles for `wasm32-unknown-unknown`.
- No clock, threads, files or sockets in the crate, which section 2 already says.

**When to look again:** after the trust rules have moved (section 8, piece 2). Then measure the compressed size and the time to open 10,000 rows against today's worker. The likeliest first use is a piece the web doesn't have yet, not a replacement.

## 7. The Mac app

### What we know

Since step 2 (2026-12-03):

- The Rust crates build for Apple silicon Macs, in the one library the apps load (`crates/hushos-native`).
- `HushOSKit` compiles for macOS, and its whole suite passes there. CI runs it.
- Running it found what a Mac does differently. Each of these is settled in the kit:
    - **The shared folder and the keychain answer any program,** where iOS refuses one outside the app group. The kit now refuses for itself (`AppGroup.container`), and asks for the data protection keychain. A test shows that a program outside the group can't write there.
    - **The temporary folder is shared with everything the person runs,** and a sign-out empties it. The kit keeps to a folder of its own (`AppGroup.temporary`).
    - **Text drawn on a picture came out with other pixels.** It is drawn as on a phone now.
    - **A Mac called itself "iPhone"** when it signed in. It says "Mac".

And since step 3 (2026-12-03), on one Mac with a made-up account: the app is signed, the keychain and the shared folder work between it and its Finder extension, files open in Finder byte for byte, what changes on the web reaches Finder in about 20 seconds, and signing out takes everything of the account with it. `apps/macos/AGENTS.md` has what that taught.

### The first version

- **Finder:** HushOS in the sidebar, with files that download when opened. It uses `NSFileProviderReplicatedExtension`, as the iPhone does, and starts from the same sources in `apps/ios/Files`.
- **A small SwiftUI app:** sign in, storage, sign out, and a menu bar item, in the system's own window and controls. Transfers and settings wait for something to show. It is not the phone app made wider: 33 of that app's 59 files use UIKit.
- **Not in it:** viewers, editors, sharing screens and family management. The app opens the web for those.

It lives in `apps/macos` with its own XcodeGen project, and uses `HushOSKit` and `HushOSCore` where they are.

### What to settle before it ships

- **The keychain.** The kit asks for the data protection keychain, and a program outside the app group is refused (`MacKeychainTests`). The signed app and its Finder extension both read what one of them wrote, under the app group's name, as on the iPhone.
- **The app group and signing.** Settled (owner, 2026-12-03): the iPhone app's bundle ids and app group, so one App Store listing can hold both. Each has a development profile for this Mac. Nothing is made for distribution yet.
- **Turning it on.** macOS adds the location switched off, and only the person can turn it on, in Finder. The app shows them the button to press.
- **Saving from Finder.** Settled (owner, 2026-12-04: two-way, before families and the Lean trial). It runs on the Swift client, whose uploads the iPhone has long used, with the rules in the shared client so that Windows and Linux decide the same. Piece 3 moves the rest.
- **What Finder keeps in the clear.** Opened files lie decrypted in `~/Library/CloudStorage`, as any provider's do, until they are freed or the account signs out. Whether Time Machine, File Sharing and Spotlight reach them has to be stated, and settled where we can.
- **What Finder does that Files doesn't.** Settled in `apps/macos/AGENTS.md` (Saving from Finder): `.DS_Store`, locks and links stay on the Mac, and so do tags and attributes. Documents that are really folders are refused, with words, until HushOS has a form for them.
- **Changes made elsewhere, with the app closed.** Settled (owner, 2026-12-04): the server sends word through the push relay, and macOS wakes the Finder extension (`docs/devices-design.md` 13). The privacy policy has to say so before the app ships.
- **Keep on this Mac** and freeing space, which macOS offers and iOS doesn't.
- **Where it is sold:** the Mac App Store, a notarised download, or both. That decides updates too.
- **Intel Macs.** Only Apple silicon has been built.

## 8. Order of work

Each step is one pull request or a few, and leaves every app working.

1. **The crate, used by nobody.** The feed and tree, the shared scenarios in Rust and on the web, the CI job and the browser compile check. Built 2026-12-02. Its version stays fixed until an app ships it, as `hushos-webp`'s does.
2. **Builds.** One library for each app holding both crates (`crates/hushos-native`), with Swift and Kotlin for each, since two Rust libraries in one app clash. A macOS slice. `HushOSKit` compiled and tested for macOS in CI. Built 2026-12-03.
    - The core is now compiled with link-time optimisation, which the workspace's profile always asked for. Most likely Cargo left it out while the core was also built as a Rust library. The functions and the bindings are the same.
3. **The Mac app's first run:** sign in, and a read-only Finder location on this Mac only. Built 2026-12-03 (`apps/macos`). It runs on today's Swift client. Then saving from Finder (built 2026-12-04), families' folders in Finder (read only, built 2026-12-04), and the Lean trial on the feed's rules (owner, 2026-12-04).
4. **iPhone, Android and Mac move to the crate together**, and the Swift and Kotlin it replaces are deleted in the same pull request. The iPhone and the Mac move as one, because both use `HushOSKit`.
    - The iPhone and the Mac moved first, on their own (owner, 2026-12-07): there was no Android phone to measure on. Android keeps its own code until its numbers before can be taken. The Swift the move replaced was deleted in the same pull request.
    - The Files extension still reads the server's feed from its own anchor and keeps no catalogue. Whether it moves is a separate decision.
5. **Stop and judge** (below).

Then, if it goes on:

| Piece                          | Why in this order                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| 2. Contacts and rollback rules | Mostly decisions, with little network. A difference between apps here is a security fault. |
| 3. Saves, uploads, conflicts   | The rules for a save from disk are in. The apps still move the bytes.                      |
| 4. Key rotation                | A fault here can lock someone out of their files, so it waits until the pattern is proven. |
| 5. Families                    | The largest. A desktop can ship without it.                                                |

### When to stop

After step 4 we look at what it cost. We stop, and keep the crate for the desktop only, if any of these is true:

- An app keeps its own copy of something the crate decides: what is inside what, what is live, trashed or gone, what is opened. An app holds what only it can make (opened names and keys, thumbnails) by id, and asks the crate the rest.
- A change to one of the crate's rules would touch an app's files. Only a change to the crate's interface may.
- The join between an app and the crate has a fault of its own in the release after its review rounds settled.
- Opening a drive of 10,000 items is more than 10% slower on a mid-range Android phone, or 100,000 items doesn't open at all where it did before.
- The iPhone's Files extension uses more than 10% more memory at its peak.
- More than one fault that the scenarios missed reaches a release.

The first three replaced a count of lines (owner, 2026-12-14): code added to join an app was not to be more than half of what was deleted. The iPhone's first move failed it, 373 lines added against 277 deleted, but the count said nothing of why, and punished checks the old code never had. The cause was two copies of the tree, one in the crate and one in the app, kept in step by hand: all 19 findings of the two review rounds were in the app's side of that join, none in the crate. These three checks name that instead.

The numbers before the change are measured at the start of step 4, from the commit before it, on the devices the numbers after it will come from: an iPhone and a mid-range Android phone. They were meant for step 2, but a simulator's speed and memory say little about either.

### The numbers before (iPhone, 2026-12-07)

An iPhone 16 Pro on iOS 27.2.1, a Release build of `main` at #608, and a drive of 10,021 items: 20 folders of 500 small files under the top folder, on a test server reached over Tailscale. Recorded with `xctrace` (Activity Monitor and Points of Interest), the app launched by Instruments, from the marks #607 added: `Open drive`, `Build catalogue` with `Pull feed`, `Read mirror` and `File catalogue` inside it, and the Files extension's `List folder`.

| What                                                                       | Before                    |
| -------------------------------------------------------------------------- | ------------------------- |
| `Build catalogue` on a reopen, nothing new to pull (5 runs)                | 412 ms median (360–474)   |
| ↳ `Read mirror`                                                            | 131 ms (96–155)           |
| ↳ `File catalogue`, 10,021 rows                                            | 187 ms (185–189)          |
| `Open drive`, end to end (3 runs)                                          | 1.58 s median (1.55–1.79) |
| Files extension, peak memory while listing four folders of 500             | 7.9 MB (4.4 MB before)    |
| Files extension, `List folder` of 500 items                                | 1.8–1.9 s                 |
| First open after sign-in: the whole feed's 22 pages, from the server's log | about 10 s                |

- `Build catalogue` is what the crate replaces, so it is the 10% that counts for speed. The Files extension lists each folder from the server and keeps no catalogue, so its 7.9 MB is the baseline for the 10% on memory.
- The first measurement of `Open drive` never ended: Recent sorted the whole drive, making two date formatters for each comparison. #608 fixed that before these numbers were taken.
- The first open's recording was lost (`xctrace` hung on stop), so that line comes from the server's request log and includes the network.
- Not measured yet: a mid-range Android phone.

### The numbers after (iPhone, 2026-12-14)

Recorded the same way, on the same phone, drive and server, from a Release build of the pull request that moved the iPhone and the Mac. The first reopen after the install is left out: it builds the new index, and its marks were cut short. Seven reopens:

| What                                      | Before | After                   |
| ----------------------------------------- | ------ | ----------------------- |
| `Build catalogue` on a reopen             | 412 ms | 451 ms median (371–680) |
| ↳ `Read mirror`, the tree's shape         | 131 ms | 2 ms                    |
| ↳ `File catalogue`, 10,021 rows           | 187 ms | 278 ms (277–470)        |
| ↳ the two together, all done on the phone | 318 ms | 280 ms                  |
| `Open drive`, end to end                  | 1.58 s | 1.60 s median           |

- `Build catalogue` is 9.5% slower, inside the 10%. It includes a round trip to the server for the workspace and the feed's pull, which vary by more than that from run to run. The part done on the phone alone is 12% faster.
- The rows' bodies are now decoded from JSON in `File catalogue` (98 ms); before, `Read mirror` did it. The three slowest `File catalogue` runs read the table cold from the disk; the four fast ones found it cached.
- The first measurement of this pull request was 58% slower: the table was read through its key's index, one jump on disk per row. The shape now has a covering index, and the bodies are read in the order they lie on disk.
- Not measured again: the Files extension's memory, since its code did not change; a first open; Android, which did not move.

### Judged (step 5, 2026-12-14)

The iPhone and the Mac stay on the crate. The checks:

- **An app keeps no copy of what the crate decides.** Passes. The vault keeps opened names and keys by id, the rows that don't open, and two sets of ids:
    - the ids the screens were told are gone (`removedRows`), so Info closes and kept files are checked;
    - the ids the feed named as deleted from this drive (`feedDeleted`), which only says whose a legacy offline entry is, and is never taken as proof.

    Where things are and what is live, trashed or gone is asked of the crate.

- **A change to a crate rule touches no app files.** Passes, for the changes made since the move. The refusal of a late answer and the trash that hides a folder's contents changed the crate's rules; the app's side changed only where the interface did (`note` returns the ids it refused).
- **The join has no fault of its own in the release after its review rounds settled.** Not judged until that release has been out.
- **Speed.** Passes, as above. The memory check on the Files extension doesn't apply: its code is unchanged.
- **Faults the scenarios missed reaching a release.** None yet.

Left open: six findings of the second review round, all races between a write made here and the feed, kept as follow-ups by the bounded review rule. Also, the Lean model and the random replay don't cover the writes made here yet.

### Not part of this

- Rewriting a phone app in one go
- Moving background transfers, push, passkeys, or the key store: they stay native for good
- Changing what the server sends
- Choosing a UI for Windows and Linux

## 9. Open questions

1. **Is the Mac app public before Finder can write?** It saves since 2026-12-04. What is left before that: where it is sold, updates, and what it keeps in the clear.
2. **What does CI cost for macOS?** Settled: about ten minutes for each of four jobs, and up to 18 when the Rust core has to be built, on four Macs side by side, and often no Mac. GitHub cancels a job none took after a quarter of an hour, so HushOSKit has a workflow of its own that no pull request waits for (`.github/workflows/kit.yml`): on `main`, by hand, and on a pull request labelled `mac`.
3. **When does the public roadmap change?** Settled: "Desktop apps" moved to Now with step 3, where `CONTRIBUTING.md` already had it.
