# hushos-client

What a HushOS client does, decided once for every native app: which changes to ask for, what to keep on disk, and what to open in what order. `docs/client-design.md` is the plan.

- No app uses it yet, though both phones' builds now carry it (`crates/hushos-native`). The first piece is the change feed and the shape of the tree.
- `hushos-core`, below it, seals, opens and checks. This crate holds no keys and no names.
- The web has its own version in `packages/drive`. Both run `fixtures/feed-scenarios.json`.
- The repository's root `AGENTS.md` applies here too.

## Rules

- `#![forbid(unsafe_code)]`.
- No I/O, no clock, no threads and no runtime. A session gives the app a step, and the app answers (`FeedStep`, `FeedAnswer`). CI compiles the crate for `wasm32-unknown-unknown`, which refuses a dependency that needs more. It doesn't refuse `std::fs` or `SystemTime`, so that is for review.
- The app may stop between any two steps. Whatever a step leaves on disk has to be whole.
- Two processes may share one mirror, and either may be the only one running. Nothing is shared between two `Feed`s but the disk, and every commit says what state it expects.
- Nothing global. A desktop holds several accounts.
- Swift and Kotlin come from UniFFI behind the `uniffi` feature, off by default and turned on by `hushos-native`.
    - The public types are exported where they are. `src/bindings.rs` is `Feed` again behind a lock, for languages whose objects any thread may reach. It decides nothing.
    - No exported parameter may be named after a C keyword, as in `hushos-core`.

## The feed (`feed.rs`)

- **A feed is state, not a log.** Each item comes once, at its latest change, so a folder can come after what is inside it, or on the next page.
- **The tree takes a pull's changes all at once, at the end of the feed.** Halfway, a folder may be gone and what was moved out of it still inside. Finder would delete those files and fetch them again.
    - Pages already asked for wait in `Pending`, across sessions too, so a sync that broke off carries on.
- **A folder deleted for good leaves a marker** (`RowKind::Gone`) in the mirror and the tree.
    - The server names only the folder, and what was inside it when its job runs, up to 15 minutes later. Those rows keep something above them, so they are hidden and aren't taken for a page that was missed.
    - Never drop them with the folder. One may have been moved out first, and what is inside it never comes again.
    - The marker goes once nothing is under it. A file leaves none.
- **A sync starts where this tree stands**, not where the mirror does. Another process may have moved the mirror past changes this tree never had.
    - Only within the mirror the tree came from. After a clear, the mirror is filled first and the tree read from it.
    - Never from 0. The server has no `resync` to say there, and the mirror may need one.
- **The mirror says whether it is whole** (`MirrorState::whole`): as it was at the end of the feed, not between two pages of a sync.
    - A tree is read from a mirror that isn't whole only with no network and nothing built yet, and the report then says `partial`. Never tell Finder that what is missing from one is gone.
- **A page that lost to another process's commit is asked for again**, never written over what that one kept. An item that changed in between is neither on the page as it is now nor on disk as the page had it, and the mirror would be called whole without it.
- **`resync` is heeded on every page**, except while filling from nothing. The server says it there of every page below the tombstones it has dropped, and it means nothing.
    - The mirror keeps when the fill began (`filling_since`), so one cut off again and again carries on. After 30 days it starts over: a tombstone lasts 90, so nothing deleted since a younger one began can have left the feed.
    - One session is taken to be shorter than that.
- **A row without a folder at the end of the feed is a page that was missed.** The mirror is cleared and filled, once a session. What still has no folder after that is so at the server (`vouched`).
- **The report is what the app was last told against what is so now** (`owed`). A session that ended without a report owes it to the next one.
- **A row is opened again** when it changed, or when a key above it changed or first opened. One that would not open is tried again only then, or when the tree is read from the mirror again.
    - The step names each row's version, since another process may have moved the mirror on. A row opened as a version it isn't can leave what is inside under an old key.

## Changes made on the person's disk (`disk.rs`)

Plain functions, for every app with a folder in the computer's file manager. They decide and never ask.

- `save_over`: a save replaces only the version it started from, or one this computer published from that same version and never heard of.
- `stays_on_disk`: what the computer and its apps leave behind. A name a person might give their own file is never one: a file left out by mistake isn't backed up, and nobody notices.
- `conflict_name`, `free_name`: whatever the case of the names there, and never longer than a file system takes.

## Tests

- `tests/scenarios.rs` runs the shared scenarios. Add one for every fault found, with its outcome written by hand.
    - The web's runner is `packages/drive/src/feed-scenarios.test.ts`. Its `WRONG` list names what the web still gets wrong.
- `tests/random.rs` makes up a server and up to three processes, and takes every step in any order. It prints the seed of a failure.
    - After a change to a rule, run many: `SEEDS=200000 cargo test --release -p hushos-client --test random`.
- `ClientLibraryTests` in HushOSKit and on Android take one first sync through the bindings, to show that the library holds this crate and that its types cross. The rules are tested here.
- `tests/common/mod.rs` is the server, the disk and the app they share. Its `Disk` is the smallest store that keeps the contract.
