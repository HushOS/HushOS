# hushos-client

What a HushOS client does, decided once for every native app: which changes to ask for, what to keep on disk, and what to open in what order. `docs/client-design.md` is the plan.

- The iPhone and the Mac (`HushOSKit`) build their catalogue from its feed since step 4. Android carries it (`crates/hushos-native`) but doesn't use it yet. The first piece is the change feed and the shape of the tree.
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
- **`resync` is heeded on every page**, except while a fill from nothing has heard of every deletion of what it holds. The server says it of every page below the tombstones it has dropped.
    - The mirror keeps where the server was when the fill began (`filling_from`, the first page's `head`), so one cut off again and again carries on, for however long.
    - A deletion made since has a higher number. So the fill goes on while a page's `droppedThrough` is no further than where it began, and starts over once it is.
    - No clock is asked, the device's or the server's. How long the server keeps a deletion matters to no rule here.
- **A row without a folder at the end of the feed is a page that was missed.** The mirror is cleared and filled, once a session. What still has no folder after that is so at the server (`vouched`).
- **The device first** (`docs/fast-open-design.md`, rule 1; 2026-12-15). A `Feed`'s first session reads the rows on the device (`ReadRows`) before it asks the server, when the mirror is whole: it builds the tree, opens it, and reports `built` with `reached_head` false and no failure. The app begins another session at once, which asks from where the tree stands and reports the changes against it.
    - Only from a whole mirror. An empty one, or one cut off halfway through a sync, is asked first, as before: half a sync is shown only for want of a network.
    - A mirror another process leaves halfway between the `ReadState` and the `ReadRows` is brought to the end first (`Session::early`). Once a session.
    - A row read from the device may be gone at the server. It shows until that session's changes say so, as any sync app's does.
- **What the app shows opens first** (rule 2). `want(folder)`: the folders above it, it, and what it holds. `want_rows(ids)` (Recent): each, with the folders above it. The newest want first, eight kept, across sessions.
    - An `Open` step hands what is wanted, alone, so the app draws before anything else opens: only the chains and folders named are climbed for it. Then the rest a level at a time, in steps of at most 2,000 (`open_at_most`). A want made while a step is out changes the next one.
    - The rest is put in order once and kept (`Tree::queue`), dropped by any change to what stands where. Rows handed and not answered stay at its front, so a session given up between two steps leaves none out. Sorting what was left before every step made 100,000 rows take seconds (`tree.rs` has a test that fails on it).
    - What is wanted can't break the order: a row is handed only after its folder, which is handed or opened, or failed and takes the row with it.
- **The report is what the app was last told against what is so now** (`owed`). A session that ended without a report owes it to the next one.
    - A `built` report has no changes: the app lists afresh and lets go of what the tree doesn't show. Since batches, that includes rows opened in a session cancelled between two `Open` steps.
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

## Proofs (`proofs/`)

The feed's rules in Lean, with what is always true of them, whatever happens, in any order, with any number of processes.

- **What is proven** (`Feed/Right.lean`, at the end):
    1. A session that says it reached the end has a tree that is right up to some change no earlier than where the server was when it began. With nothing changed since, the tree is the workspace, item for item.
    2. Whatever is cut off or fails, the mirror is right up to its cursor. So is every tree up to where it stands.
    3. The mirror never goes back, except by a clear, which says so.
- **What isn't,** and is the tests' to check: that a session ever ends, what is opened and in what order (what the app wants, and the batches: `tree.rs`, `sessions.rs`, and `random.rs`, which wants at random and opens one to four rows a step), the list of changes in a report, whether a row is shown (`Standing`), when a marker may go, that a mirror called whole is, and the bodies of rows. A row's shape can be right and its body old: the end of a key rotation clears a field at the server and gives the item no new number.
- **What is outside the model: this device's own writes** (`Feed::note`, `hide`, `trash`, `reopen`, added 2026-12-14). The model and the random runs take no local writes, and with none the tree is the model's, row for row. With one, the tree answers the write until the feed catches up: a noted row isn't replaced by an older one, a hidden row stands as trashed or gone, a refill keeps a noted row only while it is past the mirror's cursor. Those rules are tested in `tree.rs`, not proven or replayed. Extending the model and the replay to take local writes is still to do.
- **What is taken for granted** (`Feed/Server.lean`, `Feed/World.lean`):
    - Of the server: every change takes the next number, a page says where the workspace was and how far its deletions had been dropped as it was served, and an id is never used again. A file whose first upload isn't finished is in no feed, and the server refuses every change to it by its id, so cancelling the upload takes away nothing a device heard of.
    - Of the app: an answer is to the step of the session running. One that comes after `cancel` has to be dropped, as the crate can't tell it from the next session's.
    - Of the device: a mirror nobody puts an older copy of in its place. Nothing of its clock.
- **`Feed/Model.lean` is `feed.rs`, function for function.** Change both, or the comparison stops. The device-first read is in it (`Session.early`, in `start` and `rows`); `start_ok` and `rows_ok` cover it, and the five results hold unchanged. Run the replay after any change:

```sh
cd crates/hushos-client/proofs && lake build     # the proofs; Lean itself comes with elan
cd - && TRACE=/tmp/trace.txt SEEDS=2000 cargo test --release -p hushos-client --test random
crates/hushos-client/proofs/.lake/build/bin/replay /tmp/trace.txt 2000
```

- A proof that no longer holds after a change is either a fault in the change or a rule nobody needed. Find out which before making it pass.
- **The proofs and the tests catch different mistakes** (2026-12-05). With a fill allowed to go on for 89 days (when a clock decided it), or a tree followed from position 0, all tests pass and the proofs don't. With a cleared mirror followed, or a partial tree, the proofs hold and the tests fail, since what suffers is what can be opened.
