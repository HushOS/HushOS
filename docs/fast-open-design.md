# Opening fast

Asked for 2026-12-14: on every client, the drive is there the moment it opens. What is on the device shows first; the server and the rest of the tree follow in the background.

## 1. What holds the first rows back today

Traced through the code on 2026-12-14, and timed on an iPhone. No client draws from what it already has on the device. Each one waits on the server, or on the whole tree, or on both.

**iPhone and Mac** (HushOSKit). Measured on an iPhone 16 Pro, reopening a drive of 10,021 items, with a test server over Tailscale:

- `Open drive` takes 1.6–1.75 s.
- About 0.6 s of that is `Build catalogue`, which opens all 10,021 rows. The rest is waiting on the network.
- What waits on the network:
    - `Vault.readWorkspace` asks the server for the workspace every time. It uses the copy on the device only when the server can't be reached.
    - `DriveStore.refresh(folder:)` pulls the feed before it lists the folder. That pull took about 1 s.
    - The crate's feed session also asks the server before it reads the rows on the device (`feed.rs`, `kept` → `ReadRows`).

**Android**:

- A full-screen spinner waits for the session check.
- `loadRoot` fetches the identity and the workspace.
- Then the catalogue pulls the feed to its head, reads every row from SQLite, and decrypts every row, one at a time. No folder lists until that is done (`Catalogue.kt` 316). `refresh` then pulls the feed a second time.
- There are no timing marks at all.

**Web**:

- The session check, then opening the drive. That waits for:
    - the workspace;
    - the identity;
    - the rollback marks, which fetch the settings.
- Then the folder is listed from the server: every page arrives before any row is decrypted.
- Then the rows wait for the signature check. That fetches the settings a second time and reads the contact guard.
- The catalogue in IndexedDB is not used for the first paint:
    - The build pulls the feed first, then reads the whole tree, then decrypts all of it.
    - `localListing` answers only once all of that is `ready`.
- Every crypto call goes through one worker that takes one request at a time. The catalogue build, sharing, tags and thumbnail downloads all queue there beside the first listing.

**Decryption is not the main cost.** Opening a whole tree of 10,000 items takes about 0.3 s on the iPhone. Opening one folder of 500 takes a fraction of that. The cost is in the order things happen: the network before the device, and the whole tree before one folder.

## 2. The rules

1. **The device first.** Each item is read from the device when the device has it, and from the server only when it doesn't:
    - the session;
    - the workspace and its key;
    - the open folder's rows.

    Then the server is asked, and the screen is updated if anything changed. A first open ever, with nothing on the device, lists the open folder from the server, as it does today.

2. **The open folder first.** To draw a folder, a client opens:
    - the chain of folders above it, for their keys;
    - the folder's own children.

    Nothing else. Reading the device's copy decrypts nothing: it gives the tree's shape (ids, parents, kinds) in about 15 ms on the iPhone, so the order is known before anything opens. A key is sealed under its parent's, so no row opens before the folders above it, but only one chain is needed. The order:
    1. The chain to the open folder, top down. The breadcrumb needs those names anyway.
    2. The open folder's children. The first rows draw here.
    3. What is likely to be opened next: the open folder's subfolders, and the siblings along the chain.
    4. Everything else, level by level, in background batches. Opening another folder moves its chain and children to the front.

    A file's version envelope (its size and thumbnail details) opens when its row is drawn, and in the background pass, before search or Recent answer from the catalogue.

3. **Nothing waits on the network to draw.** These are fetched after the rows are on screen:
    - the identity, which only signing needs;
    - the trust set and the rollback marks;
    - sharing, tags, account figures and families.

    A mark that hasn't been checked yet shows nothing; it never shows "Couldn't check" just because the check is still pending. "Couldn't check" is still the only answer for a check that ran and failed, so marks still fail closed (docs/integrity-design.md, round 3).

    As built (step 3, 2026-12-15):
    - **The web** draws from its saved workspace and fills in marks when the signers arrive.
    - **The phones** already drew without the network after step 2.
    - **Marks are still checked against signers fetched from the server, not stored ones.** Keeping the identity and the settings document on the device, guarded against rollback, would touch the integrity code for marks about a second sooner, so it was left out.
    - **The iPhone still waits on the server for a session with no recorded verdict** (the first launch after signing in from another app). Opening it at once was built, but four review rounds kept finding P1s in account switching, for a case the measured reopens never hit, so it was dropped (branch `feat/fast-open-apple3`). Three fixes from it that also apply to main are carried separately.

4. **Background work never gets in the way.**
    - On the web, the worker serves the screen first: listings and the rows on screen go ahead of the catalogue batches and the share mounts. Thumbnail downloads move out of the worker, which only decrypts them.

    As built on the web (2026-12-15): not built.
    - Web step 4 was built: background requests held in the page behind the screen's, share mounts and catalogue batches in that background lane, the feed's checks queued, and thumbnails fetched on the page.
    - It was measured, and gave no gain on a reopen. `open:catalogue-ready` was 3.6–3.8 s with it against 3.6–3.7 s on main, and the first rows didn't change; the whole gain was rule 6's pool.
    - It was dropped because its reordering caused races in four review rounds, all of the same kind. A late background batch, share mount or listing put an older key back. A check queued before a trust change published a verdict under the old trust set. A queued share mount opened after its granter was removed. The fix tried, the worker refusing an older key epoch plus a trust revision on every check, in turn broke the older snapshots that reports open.
    - Request order and thumbnail fetching stay as before. A future web step 4 needs that ordering solved first.
    - On the phones and the Mac, the background opening runs at utility priority and gives way to the visible folder.

5. **Names stay sealed on disk.** Nothing decrypted is written to disk. Each launch opens the visible folder again, which is cheap; only the background work opens the rest. A sealed snapshot of the opened names, one bulk decrypt instead of 10,000 key unwraps, is held back (question 1).

6. **Rows open in batches, across cores.** A row needs only its parent's key, so siblings open at once; only depth goes in order.
    - Today each row is three or four separate calls into the core, plus a JSON decode in Swift. On the iPhone that is about 29 µs a row, and the cipher itself is a microsecond or two of it.
    - Instead, one core call opens a batch of rows and spreads them over the cores. The app files the results in one pass.
    - The folder on screen gets the fast cores. The background batches run on the efficiency cores, so a launch doesn't cost battery and heat.
    - On the web, a pool of two to four workers.

    As built on the web (step 5, 2026-12-15): the pool checks signatures and holds no keys at all.
    - Measured in Chromium, a batch of 400 rows takes about 20 ms to open and about 100 ms to verify. Opening rows is not worth spreading; checking the Ed25519 signatures is.
    - Checking needs no secret. It needs public keys and public records, except for a re-keyed record, whose origin opens under the node's key.
    - So the worker that holds the keys stays the only one that does. Next to it run helper workers, up to four workers in all with one core left to the page (`hardwareConcurrency`): three helpers at most, none on a two-core device. They start when Drive opens.
    - A driveVerify of 48 records or more is split across the helpers (`driveVerifyAs`, `packages/auth/src/crypto-transport.ts`), one share per 48 records and no more than there are helpers, when at least two checks would then run at once. A check that would run in one place goes to the keyed worker whole: one helper's share alone is only a preflight and a round trip more. Each is told this account's own public signing keys, which the keyed worker reads from the identity it opened (`driveOwnSigner`). A key the page passes for this account never stands in for them.
    - Before it says whose records are this account's own, the keyed worker runs every check driveVerify makes before the signatures (`verifyPreflight`). It refuses a family folder, whose records are judged only by the family's member list, and a trust set that doesn't read. A helper's ledger is empty, so it can't tell a family folder from any other workspace. On a refusal the keyed worker is asked the whole question, and its refusal is the answer.
    - Re-keyed records stay with the keyed worker, and a helper refuses them.
    - A pooled check is one unit in the keyed worker's order, as one driveVerify is on a single worker. From its preflight until every share, fallback and re-keyed part is back and merged, nothing else goes to the keyed worker, and what is asked meanwhile waits behind it in order. Only the work inside the check runs in parallel. So verdicts land in the order they were asked, an open asked after a listing lands after its checks, nothing runs between a refused preflight and its retry, and one identity answers for the whole check. The turn is held until every part has settled, and once a part has failed no fallback goes out for it. A request held meanwhile takes its buffers at once, as a post would, so a caller letting go of them (a tool's outputs dropped on cancel) can't make the later post fail and lock the account. Only a draft sealed as the lock comes, and an upload's cancel, go straight through; neither reads what a check reads. A cancel that passes the page answers the part sends it names that still wait there, as the worker answers a send it overtook, so none of them reaches the worker after it and is taken for a resume.
    - Security: no account, workspace, node or content key is ever sent to a helper. A helper receives nothing the page doesn't already hold, so a helper adds nothing for an attacker to take, and has nothing to forget. Helpers still end with the keyed worker: on a lock, on sign-out, or when it fails.
    - A helper that errs, stops answering or answers with anything malformed is dropped, and the keyed worker checks its share. So is one whose answer doesn't hold, at every place asked, a verdict from the Integrity contract for exactly that record and version. An `unchecked` from a helper counts as a failed share too: it is a check that couldn't run there, which the keyed worker may run. A failure costs time, never a verdict.
    - Measured on the 10,021-item drive (local production builds, Chromium on a 12-core Mac, 8 reloads of Home and of Files each, interleaved with main at #615). `open:catalogue-ready` after `open:drive-opened`, median: Home 3.18 s on main and 2.07 s with the pool, Files 2.99 s and 1.56 s.
    - `open:first-rows` after `open:drive-opened`, median: Home 185 ms on main and 223 ms with the pool, Files 163 ms and 188 ms, within each other's ranges (Home 173–224 against 165–317 ms). The first rows' batch is small and isn't pooled; the helpers starting as Drive opens may account for the few tens of milliseconds.
    - An earlier run against #614 gave the same picture: catalogue-ready 3.6–3.7 s on main against 1.8–2.2 s with the pool.
    - **While the tree is built, its batches overlap** (2026-12-23). One after the other, each batch's check waited for its open and the next open for that check, so the keyed worker and the helpers stood still in turn, more than half of the time.
        - The tree's own opens and checks, and what its photos say, now run beside one another, as one unit. Everything else asked meanwhile waits behind them, and what is asked after that waits behind it, as before. A check of re-keyed records is not one of them: it reads the keys an open may replace.
        - Two checks are with the workers at a time. The rest wait on the page and go in the feed's order, each by the people trusted when it goes. A lock drops them, and the next session's don't wait for what is left of them.
        - The rows are all open seconds before the last check is in. What a poll hears meanwhile is taken in at once and checked after those that wait, so a save or a new folder waits for that news and not for the checks. News that names all it changed is filed by itself; the device's whole copy is read again only for what no change names (a deletion, a folder missed).
        - What is checked, and what a row may do before its check is in, didn't change.
        - Measured on a new device (production build, Chromium, a busy 12-core Mac, medians of three rounds and more), from the first row opened to the last one checked: 50,113 rows 8.5 s before and 5.7 s after, 5,023 rows 0.82 s and 0.54 s. 19 of 20 frames came within 17 ms in both. A folder made while the last checks are awaited: 0.2 to 0.5 s, just after another device changed something. Before, none could be made until every check was in.

7. **A row shown from the device can disappear.** An item deleted elsewhere may show for the moment until the feed arrives, then go. Every sync app does this.

8. **Recent draws from the device's copy without the whole tree.** Every client already orders Recent by the server's updated time (set by a rename, a move or a new version, and not by a key rotation) and keeps 60 rows, a folder standing in for what changed inside it: `collapseRecent` on the web, `Opened.changed` on the iPhone, `changedMillis` on Android. That stays. What changes is when it can answer: the updated times and parents are plain fields of the device's copy, so the 60 are picked there without decrypting anything, and only they open, with the folders above them. Recent then draws about as fast as one folder.

9. **Rows from the device are for showing, never for writing** (found in step 2's review, 2026-12-15). The device's copy can be days old: another device may have re-keyed a folder (when access was taken away), moved or renamed an item, or the server may have refused this account since. A write that wrapped an old key would make a folder and everything below it unreadable for good. So:
    - The saved workspace and the device's rows serve only the first draw of the app's own lists. Writes, tags and settings documents, the Files and Finder extensions, rotations and shares use the server's confirmed workspace, as before step 2.
    - The web shows device rows as placeholders. A row takes no action (menus, drag and drop, shortcuts, the palette, uploads into its folder) until this session's feed has reached the server's head and taken it in. Files dropped or pasted meanwhile are kept, and go into the folder the address names at that moment, once a check and a listing asked for after it allow it (`lib/drive/transfers/held-files.ts`). Only the folder list and Home's Recent receive device rows; the Move dialog, search, tags and the palette see only rows the feed has confirmed.
    - As built on the web (2026-12-19), writes are gated below every caller, and nothing waits inside an operation:
        - **One gate on every request.** Every Drive request the browser sends goes through one object, `driveApi`, wrapped once by the write gate (`packages/drive/src/write-gate.ts`). Each `DriveApi` method is classed by its route in `DRIVE_ROUTES`: a read (an explicit list), a write, or one of two exemptions. The table is typed over `DriveApi`, and a test sends every request as the app does and fails if a route that isn't a GET is classed as a read. `rotationWork` is a write, though it is a GET: its first empty page finishes the rotation.
        - **Refused at once.** While a client that drew rows from the device (or built its catalogue) for a workspace isn't at the head, a write there is refused before anything is sent. It says another device changed the folder only when such a change was heard of; that HushOS hasn't caught up and to check the connection only when bringing the feed in has failed; otherwise, that it is still catching up. The client's sealing worker operations ask the same gate. A caller's local side effects (a stop's ledger entry, a save run's record of what it publishes) run once the write is admitted; its final throwing checks (a grant's stop, a cancel, a session, a family's write state) then run synchronously with the gate's second look at the head and the send. A refusal is `WriteRefused`, which every rollback reads as unsent. The one exception is a stop's revoke: once its ledger entry is out, it is sent.
        - **Some presses wait first, outside operations too.** A page just opened is still taking its feed in. Move to Trash, Restore, Delete forever, a family's Empty Trash (it names its items), and stopping a share or a link wait for that before anything is read or planned for them, five seconds at most for the whole press (`awaitFeed`, `changedSince`). A save run's clean-up waits as long, before each batch to the Trash and before its delete forever: what it made may have landed without its answer, and the feed then names it first. Only what the server deletes as the run made it waits; a folder that goes as it was counted is refused at once while the feed is behind. When the last place is in, all are compared with what was on screen, at once, right before anything is sent. What changed since, whoever changed it, stays and is said to, with every picked folder it is in and what was picked inside that. A place that isn't in after the five seconds, or was closed meanwhile, stays whole for this press, even if it catches up a moment later. The rest goes through the gate as it would have. Everything else, and what empties a place whole, is refused at once.
        - **Queued work waits outside operations**, for at most 15 s at a time, in `admitWrite`: the transfer manager before it mints or seals, and again whenever a begin, completion or attach was refused as behind; a rotation between two batches. What waits brings the feed in itself, at longer and longer intervals, one loop for all of it, since the app's poll stops while its tab is hidden. A key change this tab is making is no such wait: one batch can take minutes, so an upload held back by it says so, gives up its slot and goes on once the keys settle, however the batch ended. An editor's save kept waiting a second looks for itself whether someone else saved meanwhile, since that takes only a read, and asks about it without waiting for the feed. A place's client closing meanwhile fails that work only.
        - **At the head** compares change numbers. The server takes one for each item a write changes, and none for a write that changes none (an upload begun or cancelled, an earlier version discarded, a write refused): those take only the workspace's lock. A write's reply names the numbers it took, also for a share or a link, which change their item. The test databases fail any transaction that takes a number no item holds. Every number up to the newest heard of (each feed page's head, also partway through a pull; the shared mirror's cursor when a pull reads it; every `changeSeq` in a listing or a reply; a confirmed workspace's) must be filed here or be one of this session's own, with no hole between them. So its own writes, however many at once, never close the gate, and a hole is another device's change. A completion sent again answers with the file as it is by then, so only one that published it (`published`) counts as this session's own. After a write whose reply doesn't name what it changed (the Trash emptied), or one that leaves a hole, the feed is pulled before the write resolves. A write refused as behind brings the feed in too, so trying it again works.
        - **Also at the head:** no build may be pending (a cold build's snapshot must match its pull; a rebuild waits for every row to reopen), and no failure or resync owed (each cleared by a catch-up filed after it; a build whose own pull failed is answered by the next full refile). No drawn row may wait to reopen, nor any row the worker holds, or has an unanswered open for, at another key epoch. Every row a build or refile files sets a key-epoch floor that a later answer must reach before it goes to the worker. A resync partway through an incremental pull starts it over; a fill from nothing starts over only when a tombstone past its first page's head was dropped.
        - **A rotation** holds every other write from a batch's first part until its keys settle and the feed is filed. The batch's own later parts go whatever is heard meanwhile. A batch overtaken by news before its first part is dropped unsent and made again.
        - **Exemptions.** Items this session made itself (folders, copies, siblings, uploads' new files), learnt only from replies that echo what the request minted, may be removed while behind, as long as every change the feed names of them is its own, and an upload it began may be completed; nothing is wrapped under them. `abortUpload` and `allocateEpochs` wrap no key and change no item.
        - **A save run's clean-up** puts what it made in the Trash, then says what that was, from the ids it minted and never from the feed; the server deletes it forever only while it is still exactly that (docs/file-tools-design.md, section 2).
        - **What is shown** settles per row and never goes back for a failed poll: only the feed changes or removes a row.
    - The iPhone, the Mac and Android let a write wait until this session's pull has reached the head, and take writes and feed sessions in turn, so no write is prepared while rows are being reopened. A write that can't catch up is refused before anything is sent, with its own error, so a share or link revoke puts its ledger back, and queued uploads try again later instead of failing.
    - A refusal of the drive (404 `not-found` from its workspace or its feed, or a session that ended) or a sign-out heard anywhere withdraws everything drawn from the device: the lists, search and Recent, and the device's copy of a refused workspace.
    - The server also refuses a move, or a restore to the top folder, whose envelope wraps a key from another epoch than the item's, when the request names the epoch (`keyEpoch`). Every client sends it, and wraps a key only once it has checked that the key is its row's. The phone apps up to 1.15.0 send none, so a request without one is still taken; it becomes required once the released apps all send it. Neither goes ahead while a running key change holds the item where it is (`heldByRotation`, 409 `rotating`).
    - A share or a link names the item's change number (`changeSeq`) as the person saw it, and the server refuses another: a new name or new contents under the same key pass the check of the epoch. Every share and link moves that number too and answers with the new one, which the next from the same sheet names. A client that is refused reads the item again and sends again, up to three times, only while its name and contents are still the ones it showed: others may be sharing it at the same moment. It is optional for the same apps, for the same reason. A move between one's own files and a family folder already names it (`moveOf`).

## 3. Where each rule lives

- **The crate** (iPhone and Mac):
    - The first session of a process reads the rows on the device before it asks the server: `ReadRows` before `Ask`.
    - It reports a tree built from the device, marked as not yet at the server's head.
    - `Feed::want(folder)` puts that folder's chain and children first in the open step.

    These are rule changes to the crate, so they come with scenario tests and with the Lean model and random replay updated. Neither app's files change for these rules.

- **The core** (`crates/hushos-core`, `drive/batch.rs`): `open_batch` opens a batch of rows across threads the caller limits, each after the row it is under, through the per-row functions, so the answers are the ones opening them one at a time gives. The apps decide what goes in and file what comes out (rule 6).
- **HushOSKit**:
    - The workspace is read from the device first.
    - Rows open in batches (`Vault+Batch.swift`): what the screens asked for on the actor and the performance cores; the rest decoded and opened away from the actor at utility QoS on two threads (rule 4).
    - `refresh(folder:)` draws from the catalogue before it syncs.
    - The open waits on nothing from the network.
    - A `First rows` signpost interval, from the drive's first open to the first rows the top folder or Recent shows, beside `Open drive` and `Build catalogue`.
- **Android**, in its own code until it moves onto the crate:
    - The same rules in `Catalogue.kt`: read from SQLite first, open the wanted folder first, answer a folder once its chain is open.
    - The spinner shows only when no session is stored.
    - `Open drive` and `First rows` as `Trace` sections, and their times since the process started in the log (`adb logcat -s HushOS.open`).
    - Rows open in batches (`data/vault/Batch.kt`): early opens on every core; the build and syncs on two threads at background priority.
- **Web** (`packages/drive`):
    - The catalogue reads the snapshot in IndexedDB first.
    - `localListing` answers for a folder as soon as its chain and children are open, not once the whole tree is.
    - The feed pull follows.
    - Decryption starts as each page of a listing arrives.
    - The workspace the server last served is kept in the mirror's database, per account (`workspace:<user>`, beside the phones' `workspace:<user>` document). A reload opens its grant and draws; the server's is asked behind it, and a different grant or top folder draws the drive again. Everything but drawing (writes, documents, checks, shares, uploads, the upgrade and rotation passes) waits for the server's workspace and the identity (`DriveClient.ready`). A refusal deletes the kept copy with the rest.
    - The first draw files catalogue rows as they open, their signature checks pending: a pending row shows no mark and takes no action until its verdict is in. What the feed brings after is filed checked, so a row once settled never goes back to waiting.
    - The settings are fetched once: the trust set's read under the guard's lock is the one the settings query holds. The rollback marks open with the settings key kept beside them, and the server's is compared when the settings arrive.
    - The worker gets a priority queue, and thumbnail fetches leave it. (Not built: see rule 4.)
    - A pool of helper workers checks signatures (rule 6).
    - User Timing marks: `open:unlocked`, `open:drive-opened`, `open:first-rows` (the page shown with its rows) and `open:catalogue-ready`.

## 4. The order of the work

The client-parity rule applies: each pull request changes the web, the iPhone and the Mac, and Android together.

1. **Marks and the numbers before.** Add a `First rows` mark on every client, and Android's first marks of any kind. Take the numbers before:
    - the iPhone 16 Pro;
    - the Mac app, by `Build catalogue`: it lists in Finder, which has no `First rows` of ours;
    - Chrome and Safari on the Mac, against a production build of the web app, not the development server;
    - an Android emulator.

    Each one on a reopen of the 10,021-item drive, and on the iPhone a first open too. There is no real Android phone yet, so Android's numbers are an emulator's, comparable only with each other.

2. **The device first.** Rules 1, 2 and 8, together with the crate's `ReadRows`-first change and `want`. This is the change that should be felt.
3. **Nothing on the network to draw.** Rule 3: identity, trust and marks off the path, with the marks checked from the device.
4. **Background work out of the way.** Rule 4: the worker's priority queue, thumbnails out of the worker, utility priority on the phones.
5. **Batches across cores.** Rule 6: a batch open in `hushos-core`, used by the iPhone, the Mac and Android, and a worker pool on the web.
6. **The numbers after**, taken the same way as the numbers before, and written in here.
7. **Family folders.** Not built yet; next after the release. Today, family folders get none of steps 2 to 5 on the phones and the Mac: each family folder's index lives in memory, is pulled from the start of its feed each launch after the own catalogue is built, and its rows open one at a time through the family's ledger (the mirror on disk holds one workspace per device). On the web a family folder has its own IndexedDB copy and catalogue, but waits on the family sync for its keys before drawing, and the signature pool refuses it (its records are judged by the member list). Step 7 gives family folders the same treatment: a device store that holds several workspaces, each wiped when its family is left; family keys opened from the device before the family sync answers; batches; and the pool able to judge family records. It also settles the epoch pools: the web's upload queue keeps a per-workspace epoch pool for family folders too, and a pooled epoch older than a key change another device started may leave a new node under an older key, so family writes allocate per write until that is settled.
8. **Every screen.** After the release, the same treatment for every screen on every client: Shared, Trash, Contacts, Account, two-step and device approvals, opening a file, the public share page, sign-up, sign-in and sign-out. Each starts with timing marks; the work is the same as here: fewer requests in a row, the device first, and showing at once only what is safe to undo.

### The numbers after (2026-12-16, main at #628)

Measured as the numbers before were, on a production build against the 10,021-item drive. Medians, with ranges.

| Web, Chromium, 150 ms latency  | Before (#612)     | Step 3 (#615) | After                |
| ------------------------------ | ----------------- | ------------- | -------------------- |
| Home first rows                | 901 ms (871–954)  | 492 ms        | **447 ms (426–489)** |
| Files first rows               | 923 ms (916–1075) | 463 ms        | **444 ms (396–596)** |
| Drive opened                   | ~480 ms           | ~300 ms       | 275–304 ms           |
| Catalogue ready (Home / Files) | 3.9 s / 3.7 s     | 3.3 s / 3.4 s | **2.2 s / 1.8 s**    |

| Web, Chromium, unthrottled     | Before           | After                |
| ------------------------------ | ---------------- | -------------------- |
| Home first rows                | 308 ms (266–533) | 293 ms (269–305)     |
| Files first rows               | 434 ms (269–657) | **254 ms (247–262)** |
| Catalogue ready (Home / Files) | ~3.7 s           | **1.9 s / 1.5 s**    |

| Android emulator, from process start | Before           | Step 2 | After                  |
| ------------------------------------ | ---------------- | ------ | ---------------------- |
| Recent's first rows                  | 4.6 s (3.8–10.0) | 4.2 s  | **0.70 s (0.62–0.79)** |
| Catalogue build ended                | 4.6 s            | 4.1 s  | **2.4 s (2.1–2.5)**    |

| iPhone 16 Pro, Release, 8 reopens (main #629)            | Before (#612) | Step 2 (#613) | After                |
| -------------------------------------------------------- | ------------- | ------------- | -------------------- |
| First rows (Recent), from the start of `Open drive`      | 1.89 s        | 152 ms        | **160 ms (158–195)** |
| Build catalogue                                          | ~750 ms       | ~420 ms       | ~695 ms (601–703)    |
| Open drive (the whole span, background opening included) | ~1.9 s        | ~1.6 s        | ~1.85 s              |

On the iPhone the first rows meet the target. The background build is slower than at step 2 (about 695 ms against 420 ms): since step 4 it runs at utility priority on two threads and gives way to the screen, which costs time and saves battery and heat. It is off the path to the first rows; whether it should take a faster class once the screen is idle is a question for the next round.

What is short of the targets: unthrottled, the web's Home moved little (308 → 293 ms); its gain is a tighter range, and Home's first rows still come about 40 ms after Files'. The web's first rows at 150 ms latency are still above 200 ms after the drive screen appears: about 290 ms of unlock (the route's session check and the key restore) is on the path (open question 2).

### Writes

Each request from users near Cloudflare's Singapore edge costs about 280 ms of distance to the origin in Germany; the server spends 5–25 ms. Creating a folder made four requests in a row. Now, on every client:

- The own drive skips the epoch request: the server accepts any epoch up to 10,000 there without an allocation (`epochWasAllocated`). Family folders and shares still allocate just before each write.
- A new folder and a queued upload show at once as pending rows, inert until the server confirms them; a failure removes them.
- The confirmed row comes from the write's own answer, not a re-list; a landed upload refreshes only its folder.

| Web, 300 ms latency  | Before  | After                       |
| -------------------- | ------- | --------------------------- |
| New folder on screen | 940 ms  | **4 ms**                    |
| New folder confirmed | 940 ms  | **325 ms** (one round trip) |
| Upload row on screen | 1978 ms | **5 ms**                    |

On the Android emulator, a new folder's row shows at once and is confirmed 66–192 ms later. Writes right after launch still wait for the whole catalogue build (rule 9); waiting only for the catch-up and the parent's chain is a follow-up.

The targets, on a reopen of 10,021 items with the device's copy:

- The first rows appear within 200 ms of the drive screen appearing on the iPhone, the Mac and the web.
- No network request is on that path.
- Scrolling and opening folders don't stutter while the background work runs.

On a first open, the open folder appears after one listing round trip plus the time to decrypt that folder.

## 5. Open questions

1. **A sealed snapshot of the opened tree?** It would hold the opened names in one blob, sealed under the device's key and deleted on sign-out. Opening the whole tree would then take one bulk decrypt instead of one key unwrap per item. The cost is a second cache that has to be kept in step with the feed's cursor. Recommendation: not now. After step 6 the background opening is ~1.5–2.4 s and off the path to the first rows, so it is still not needed.
2. **The web's session check** is a server round trip before the route loads. It stays: the cookie is the session. It can run in parallel with restoring the device's keys rather than before it.
