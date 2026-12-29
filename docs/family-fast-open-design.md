# Family folders, opening fast

Step 7 of `docs/fast-open-design.md`: a family folder opens as fast as the person's own drive does. Rules 1 to 9 of that note apply unchanged; this note adds what a family needs on top. Traced on main at #630 (2026-12-16), and again at #787 (2026-12-22). That was before any client drew a family folder from the device; the web does now (section 5, PR 7). What has landed since the first trace is said where it belongs, and line numbers that moved are given as function names.

## 1. Today

No client draws a family folder from the device. Every client waits for the family's sync, and the phones also wait for the own catalogue.

**iPhone and Mac** (the kit under `apps/ios/Packages/HushOSKit/Sources/HushOSKit/`, the app under `apps/ios/App/`):

- The family pass runs after the own `sync()` (`Drive/DriveStore.swift`).
- Opening a family folder:
    1. A family check, if the last one is more than three minutes old (`Families/Families.swift`).
    2. The own `sync` (`DriveStore.refresh(folder:)`). The device-first path there serves only the own drive.
    3. A listing from the server.
- A check (`FamilySync.check`) runs one family after another, every step in order:
    - `GET /groups`;
    - route 5 pages;
    - route 25 (once per pass);
    - route 6 pages;
    - a self-grant `PUT` when one is missing;
    - settling the pin (a write only if it moved);
    - `GET /groups/{id}`.

    The settings read is reused for a short while (`Account/Settings.swift:492–510`). So a check costs about four to six round trips, more when it is cold. Then comes one round trip per page of the listing.

- Decrypts:
    - the record, and new rosters' signatures;
    - the area key, which opens directly under the account root when a current self-grant exists, and otherwise through the grant's KEM unwrap (`crates/hushos-core/src/groups/area_open.rs:330–369`);
    - the root;
    - then two calls per row, one row at a time (`Vault.swift:873–883`).

    `open_batch` refuses families (`Vault+Batch.swift:69`).

- Storage:
    - The family index is held in memory only, pulled from cursor 0 at every launch (`Vault+FamilyIndex.swift:4–73`).
    - The mirror keeps one workspace; the index says so itself (`Vault+FamilyIndex.swift`, its first comment).
    - Files kept offline from a family are in a store of their own, listed without a connection by name and without a mark (`Drive/OfflineFamilies.swift`; sealed in #783 and #787, `docs/phone-lock-design.md`). That list is not the folder: it holds only what was kept.
    - Area keys are held in memory.
- `pullArea` doesn't take `withFeedTurn`, though the comment on `withFeedTurn` says family pulls do. A kept copy's look pulls the same feed since, so there are two callers.
- There are no signposts for families.

**Android** (under `apps/android/app/src/main/kotlin/com/hushos/app/`):

- The family pass runs after the own catalogue (`DriveViewModel.indexFamilies`).
- A folder tap:
    1. The same check if the last one is older than 180 s (`FamiliesModel.refreshFolder`).
    2. Server pages.
    3. Serial opens, two per row.
- `Batch.kt:122` refuses families.
- `AreaIndex` is held in memory and starts from cursor 0.
- The mirror keeps one workspace. Its `nodes` and `purged` tables are keyed by `id` alone (`Mirror.kt`, `onCreate` and `onOpen`).
- There are no trace sections for families.

**Web**:

- `FamiliesGate` waits for `/drive/capabilities` (`families-gate.tsx:12–33`).
- Route 2.
- The family sync (`syncLocked` in `lib/groups/sync.ts`), in order:
    - the settings;
    - route 5;
    - routes 25 and 6 together;
    - `groupOpenArea`;
    - maybe a self-grant;
    - the root;
    - `settlePin`.

    That is at least four round trips in a row, after route 2 and before the folder's own.

- After a reload, a folder below the top adds one listing per area tried (`areaOf` in `lib/families/spaces.ts`).
- A family client waits for `openIdentity()` (`open` in `packages/drive/src/client.ts`). Only then does the workspace's IndexedDB mirror answer: a family folder has had its own copy on the device all along, and it is the keys that come late.
- The write gate (rule 9) covers family clients as it does the own drive: once a client built its catalogue from the device's copy, no write to that workspace leaves before its feed is at the head. So on the web a row from the device already can't be written from, whatever this note adds.
- Records are judged in the keyed worker (`groupVerify`). The signature pool refuses them (`verifyPreflight` in `packages/crypto/src/session.ts`).

**Writes.** Each family create draws an epoch:

- iPhone: `Vault+Epochs.swift:14`.
- Android: `Vault.kt`.
- Web folders: `folderEpochs` in `client.ts`.

The web upload queue pools up to 200 epochs per workspace, families included, and nothing invalidates the pool (`takeEpoch` in `packages/drive/src/transfers.ts`).

### The web's numbers before (2026-12-22, main at #786)

First rows after a reload, from the start of the page load. Chromium, a production build, 150 ms latency, medians of 5 to 7. The Mac was busy with other work and the test server spoke HTTP/1.1, so read these as sizes, not as ranges to hold a change to. The rows are empty folders, on a drive and a family folder of about 11,000 items each.

| Folder opened                                | Own drive                                | Family folder                      |
| -------------------------------------------- | ---------------------------------------- | ---------------------------------- |
| 1,000 items                                  | 488 ms, only the session check before it | **2,865 ms**, 10 requests in a row |
| 1,000 items, while the family had only those | 536 ms, the same                         | 1,542 ms, 6 in a row               |
| 10,000 items in one folder                   | 1,539 ms                                 | **7,300 ms**, 25 in a row          |
| The top folder, from Home with the app open  | 84 ms, no request                        | **1,071 ms**, 2 to 4 in a row      |

- The two times for 1,000 items differ by `areaOf`: asked before the client has read its copy, it doesn't know the folder and lists it from the server, a page at a time. A small tree is read in time, a large one isn't.
- A folder of 10,000 is slow on the own drive too. `localListing` answers only once every child is open, so nothing shows until 10,000 rows are, or the server's 20 pages are in. That isn't a family's matter and isn't part of this note.

## 2. Goal and targets

The own drive's targets apply to a family folder reopened with its copy on the device:

- The first rows within 200 ms of the folder screen, on the iPhone and the web. The Mac opens family folders only in Finder, through the live `FamilyEnumerator` (`apps/ios/Files/FamilyFileProvider.swift:133–150`), which stays live (decision 2), so the Mac is measured but held to no target here.
- No request on that path, apart from the web's session check (fast-open note, question 2).
- With families present, the own drive's first rows stay within today's ranges.
- Family rows open in batches.

## 3. The design

The design rests on **two ledgers per family**:

- **The device ledger** is read-only. It is opened from what the device kept, and it opens only rows that were on the device when the launch began.
- **The live ledger** is today's ledger, with today's write rules and outbox, unchanged. It is filled only from what the server serves this session.

Nothing crosses between them: no keys (workspace, node, previous or pending), no lineage, no root observations, no opened-row caches.

The device ledger has no write functions at all. It needs no identity and holds no signing authority.

### 3.1 Device storage

- **Several workspaces per store.**
    - The iPhone's mirror is already keyed by `(workspace_id, id)`.
    - Android's gives families tables of their own in the same file, shaped as the iPhone's, and leaves the own drive's `nodes` and `purged` as they are (decided 2026-12-23): a migration of somebody's own copy would be a risk for no gain today. Two shapes are not the aim. They end when Android's own drive moves to the shared feed (`docs/client-design.md`, step 4).
    - Whatever empties the store empties those tables too: a sign-out, a wipe, an account removed, another account signing in.
    - Thumbnails say whose they are on both phones, and a removed family's go by workspace (built, #645).
    - A build clears only workspaces that are neither the own nor in the inventory.
    - Family pulls move onto the crate's `Feed`, one per workspace: they resume from their cursor and take the feed turn.
- **An inventory** per account of the workspaces proven to be a family's: the id derived under the family, and a grant that checked. The records are not proof: older Apple records hold unproven hints, and the web writes roster areas before route 25 proves them. An entry stays until its cleanup has finished. Sign-out, wipes and route 2 reconciliation all work from it.
- **The kept area key.** It uses the seal the device record already has (`crates/hushos-core/src/account/device_record.rs`: a key derived from the account root, bound to the account, the family and the store), under a store name of its own, with the workspace and the key version bound in. No new construction. It is written only after the settlement of 3.3. A root rotation makes it unreadable, and that family waits for its sync once.
- **What is stored.** A versioned schema of the node as the server serves it: envelopes, epochs, suites, signatures and signers, re-key records, nested versions. Absent and null are kept distinct, because `signedNodeOf` reads a missing signature as unsigned. Since #679 and #743 a row can also be `frozen` (set aside in a key change because nothing opened it) and its name or a version `unopened`, and the feed says whether the server kept replaced envelopes (`kept`): all of it is stored as served, and a device row that doesn't open says nothing until the live ledger has looked, since that look needs the server. Nothing that was opened or decorated is stored. `AreaState` and `DriveNode` carry plaintext, and today's mirror stores whatever it is handed (`packages/drive/src/mirror.ts`).
- **Who wrote it: the members' keys and names.** The member list is kept encrypted today, but it isn't enough for the marks.
    - **What the list can do.** It names each member's Ed25519 key in full, and that is what signs a file or folder today. So a row signed with the key the list names can be checked from the list alone (`group_writer_trust` and `groupWriterTrust` with no `served` or `links`; both sides have a test). It has only the digest of a member's ML-DSA key.
    - **What is missing** is held in memory only, on every client:
        - from route 6, each member's identity as served and the links between their old and new keys. Without them a row reads "Couldn't check" when it was signed with a key since replaced, when its signature is bad, or when this person's pin of the writer differs from the list. File signatures that are hybrid (`docs/identity-v3-design.md`) will need the whole ML-DSA key too;
        - from route 3, names and addresses. Without them Info can't say which member added something.
    - **Today every row would say "Couldn't check"** offline, also those the list can vouch for: the phones judge nothing until route 6 has answered (`verdicts` in both `FamilySync`), and every client first loads this person's settings, with their pins, from the server.
    - **So route 6's identities and links and route 3's names and addresses are kept too,** encrypted beside the member list with the device record's seal, under a store name of their own. They are written only after an accepted sync and deleted with the member list. They are for the marks and Info only: a write, a share, a key change and anything else that signs, seals or opens loads its own from the server, as today. The web keeps none of it, and there is no TypeScript twin on purpose: it shows no mark until its check has answered, so nothing would read them, and code nobody calls is no safeguard.
    - **This person's own keys and pins have to be there as well,** as the guard allows them. Their own rows are judged by their own keys. A pin that didn't load must never pass for no pin: a writer whose keys differ from the ones this person checked would read as verified by the family, where online it says "Keys don't match". They are kept in the same record, as the last accepted check judged by them, with a word for the contacts they came from: a contact checked, changed or removed on the device since closes the record, and so do another member list and another key of this account's. Until they load, the mark is "Couldn't check".
- **"Nothing decrypted on disk"** holds for this store. Keep Downloaded stores decrypted copies by design (`Drive/Offline.swift:5–15`).
- **State on the device**, kept durably and checked before every device open, across tabs, processes and extensions.
    - **Membership, per family:** `member` or `removed`. These mark it `removed`:
        - a confirmed leave;
        - `not-member`;
        - an accepted roster showing this account left;
        - a new invitation accepted after the old membership ended, once route 5 or the roster establishes it.

        Route 2 alone can't establish a removal, because an old invitation status can arrive after admission. A family held as active that route 2 shows as `accepted` is synced as a member's, and is wiped only when the accepted roster shows this account left (built on the web, #646). It stops drawing meanwhile. Admission starts the family afresh.

    - **Trust, per family:** `ok` or `suspended` (a fork, an older or split chain). Only a later settled acceptance clears it.
    - **A leave intent, per family**, written before the request is sent. While it stands, nothing draws.
        - A definitive refusal clears the intent and nothing else.
        - Otherwise it stands until a removal is established, or until a sync begun after the request was answered or given up on accepts a roster with this account active.
        - The preview, the billing step and the leave run in separate transactions (`packages/db/src/groups.ts`), so a leave can still land after such a sync. The worst case is one more launch drawing the old snapshot, the residual a removal heard late already has.
        - The iPhone writes such a mark before it sends a leave (`Offline.leaving`), for the notice about kept files only. Nothing checks it before drawing.
    - **Per workspace:** `retired`; `cleanup pending`; and a durable `confirmed` mark (3.2, 3.3).
- **Cleanup:** the kept key first, then rows, thumbnails, view and inventory entry. It is retried until done and never reported as finished before then.
    - A removal cleans every workspace of the family; a retirement cleans only its own.
    - Each workspace carries a **store generation**, kept on the device and raised before cleanup begins. (3.3's acceptance generation is another thing: in memory, one per attempt.) Every write into the store, thumbnails included, checks the account's and the workspace's store generations in the same transaction, serialized against cleanup. Since #645 what was fetched before a sign-out or a removal is refused under the wipe's own lock or transaction, on every client, and the web binds each store to the session it began in (#661). What is missing is the generation per workspace, kept across a restart.
    - The guard and join evidence stay, as today. Sign-out deletes everything.

### 3.2 Opening the device ledger

Before any device row of a family shows:

1. The family is `member` and `ok`, with no leave intent, and the workspace is neither `retired` nor in cleanup.
2. The record opens with a format 2 cache. On its latest roster this account is active, and the workspace is in the inventory and not in `retired_areas`.
3. The family guard opens locally.
    - On the phones the settings key's envelope is kept beside it (`FamilyGuard.swift:14`).
    - The web uses the envelope the rollback marks keep, never `authClient.settings()`.

    A core call checks the record against every mark the guard holds, as acceptance does (`group_trust.rs:1594–1638`): the first Ed25519 key and the ML-DSA digest, the roster digest at the guard's version, and the group key at its version. The kept key's version must be at least the guard's floor for the area. The guard is stored before the record, so a crash can leave it ahead: a record that doesn't reach the guard's roster and key versions fails this step.

4. The kept key commits to `area_keys[ws][v - 1]`.
5. The stored root opens under it, and `area_roots[ws][v - 1]` is non-null and checks.

If any step fails, the family waits for the sync, as today.

**The cost:** no round trips. The decrypts are the record, the guard, one key unseal, one commitment and the root, then a batch.

On the web:

- One client, two answers. The client draws from its mirror as soon as the device keys are in the worker, and the write gate keeps every write until the feed is at the head. The device ledger is needed for keys and for what a removed member may still open, not to stop writes.
- The family list comes from the inventory.
- `FamiliesGate` and `FamilySpaceScope` (`family-space.tsx`) take a provisional path, with capabilities kept from the last session.
- A folder below the top is found in the admitted workspaces' snapshots, and its chain up to that workspace's root is checked. Today `areaOf` opens clients and lists from the server until it finds the folder.

**The snapshot is frozen.** The device ledger reads the store once, before any pull of that workspace starts, and never again:

- the crate's `ReadRows` step before `Ask`, on the phones;
- the mirror before the feed, on the web.

Thumbnails drawn before confirmation come only from the store's cached ones. Nothing is fetched and opened with device keys.

A pull's pages are written to the store for the live ledger, but they are not eligible for a later launch's snapshot. Both phones' mirrors and the web's overwrite rows in place, so the durable `confirmed` mark carries this: a pull clears it in the same transaction as its first page's write, and it is set again in the transaction that records the head, once the workspace is confirmed (3.3). A launch draws only a workspace whose mark is set. So pages from a pull that later failed, or that ran across a removal, never reach a device draw; the cost is that the next launch waits for that family's sync.

The feed should also check membership inside its own transaction, not before it (`changes` in `packages/drive/src/server.ts`; still so at #787).

### 3.3 Confirming, and when the sync answers

The live sync runs as today, in today's order:

1. acceptance;
2. the areas opened, with their `pinArea` proofs;
3. `settlePin`.

Two changes come with it:

- **Acceptance generations.** Each acceptance attempt gets a generation. When `settlePin` accepts again (`pins.ts:73–104`), the areas and their proofs are prepared again for that attempt, not carried over. Work finishing under an earlier generation is dropped. Kept keys are written only after the floors they imply are settled.
    - Each acceptance is bound to the settings mark it was checked against.
    - If settlement finds a different mark, the keyed worker or the core checks that mark against the accepted history (`group-trust.ts:1468–1477`) before merging, and accepts again if it isn't there.
    - Today `mergePin` compares digests only at equal versions (`packages/crypto/src/trust/pins.ts:319–347`). That gap exists without this note and is fixed with it.
- **A self-grant before the feed.** When a self-grant is missing, the `PUT` follows a successful settlement, before the feed, so a new member's feed can answer at all (`packages/db/src/membership.ts:14–35`).

A workspace is **confirmed** in an acceptance generation when:

- that generation's settlement (`settlePin`) has finished;
- its grant at the chain's latest version for it has opened;
- its served root has opened and checked;
- its feed, started after all of those, has reached the head.

Each workspace is confirmed on its own, so one family folder without a current grant doesn't hold up the others.

Then:

- The device ledger's part for that workspace is dropped and its keys zeroed.
- The live ledger makes a fresh opening plan over all of the store's rows, unchanged rows included. A feed that brought nothing new still leaves every row opened live.
- Rows act from then on, as the own drive's do under rule 9.
- Until then, device rows are inert. The family client's `ready` waits on the web; today it covers the own drive only (`readyNow` in `client.ts`).
- The family feed runs whether or not IndexedDB or the catalogue is ready.

**A row restored from an older copy of the store,** beside a current cursor, is a residual the own drive shares. What the server refuses on such a row:

- a new child must name the parent's current key epoch (`packages/db/src/drive.ts`);
- a rename or a new version must name the current metadata or version;
- a share or link was checked against the node's own epoch but not its version, so a name and contents changed under the same epoch would have passed. **Every share and link names the row's change sequence, and the server refuses a mismatch** (built, #654, in every drive). A move, a restore to the top and a rename name it when the key they wrap was opened from that very row; without it the server keeps what they replace (#679). It stays optional on the wire, since the phone apps up to 1.15.0 don't send it. A copy names the version it copies, not the row.
- **moves and restores to the top rewrap a key, so they name the item's `keyEpoch` and the server checks it atomically** (built, #654; every client sends it since 1.15.1). A request without one is still taken. In a family folder it becomes required before the phones draw from the device; the web needs nothing more, since its gate holds the write.
- trash takes ids alone: it trashes the current item, whatever name the row showed.

When the sync answers:

- **Re-keyed since** (someone else removed): the new grant replaces the kept key.
- **This account removed:** `removed`, rows withdrawn, cleanup.
    - On the web, route 2 omissions are reconciled against the union of records, inventory, live clients and pending removals. Each omitted family is asked about on its own (route 5, from 0 without a record), as the phones do. Built on the web too (#646, `heldFamilies` and `askUnlisted`), but from the records, the open clients and the pin's mirrors: there is no inventory to work from yet.
    - A feed 404 alone settles nothing: an active member without a self-grant, a retired folder and a removed member all get it (`requireMember` in `packages/drive/src/server.ts`). It withdraws that workspace's rows and asks the group routes.
- **A folder retired on the chain:** `retired`, its rows withdrawn, its cleanup.
- **Fork, an older or split chain:** `suspended`, rows withdrawn, store kept. On the web these refusals are carried apart from network failures; today a repeated split is a generic failure that keeps the screen, and what a refusal withdraws from search is remembered for the tab only (`refused` in `spaces.ts`).
- **401, 403, sign-out:** rule 9, unchanged.

**What a removed member can see.** The device ledger opens only the launch's snapshot, so nothing fetched after a removal is opened with device keys. What else a removed member could read is unchanged by this note (`groups-threat-model.md` 3.5, including its withheld-removal residual).

### 3.4 Opening rows in batches

A new core call, `AreaLedger::open_batch`, serves both ledgers. The generic batch resolver doesn't reproduce `open_listed_node`: it takes the current parent key without the exact epoch check, opens previous envelopes as plain node keys, and skips roots (`batch.rs:299–398`). So:

- **Cache hits first.** A row whose key the ledger already holds at that epoch is taken as the serial path takes it, with the extra area-version condition for roots (`open_listed_node` in `area_ledger.rs`).
- **Waves by depth.** For a miss, the parent is resolved by the ledger's own resolver (current, previous, pending, previous-root, with the exact epoch), and only after the parent was admitted.
- **In parallel:** only the key unwrap and the metadata open.
- **Admission in batch order:** the root and previous-root rules run serially. A key that opened is kept even when its metadata didn't open.
- **Kept envelopes and frozen rows stay out of the batch.** Looking for another key that opens an item (`judge_look`, `put_back_kept`, #735 and #743) asks the server and may write, so it is the live ledger's, row by row, as today.
- **Holding it to that:** fixtures for mid-rotation roots, pending keys, failed metadata, interrupted batches, cached nodes with unavailable parents, and roots reopened under another area version. They run against the TS twin and the `area_ledger` fuzz target.

The apps drop their family refusals (`Vault+Batch.swift:69`, `Batch.kt:122`).

### 3.5 The web's signature pool

A helper can't judge family records: its ledger is empty, and the verdict is trust policy. `recordVerdicts.check` (`group-verdicts.ts:114–139`) dispatches:

- unsigned records first;
- this account's own records against identity-derived keys;
- missing signers against null;
- everyone else through `groupVerdictOf` (`group-trust.ts:2499–2531`), which decides former members, key conflicts, the personal fallback, `via`, and when a bad signature reads `unchecked`.

So that dispatch, the short cuts and the own keys all stay in the keyed worker. Only the `integrityOf` calls it would make are handed out:

- The keyed worker names the exact `TrustedSigner` it would pass (current and retired keys, `seen`).
- A helper returns `integrityOf`'s result.
- The keyed worker finishes the verdict within the ordered turn, falling back to its own check when a result is missing or malformed.

Re-keyed records stay in the keyed worker.

Not part of this step: build it later, and only if the numbers show a family catalogue waiting on its checks.

### 3.6 Epoch pools

**Security.** A pooled family epoch can't leave a node under an old key. The node's key is fresh, and the server pins the wrap:

- `parentKeyEpoch` must equal the parent's current `key_epoch`, or the server answers `stale`.
- Under a folder a running rotation hasn't reached, the server answers `rotating` (`underUnrotatedParent`, `drive.ts:290`).
- The client wraps only under a key rooted at the area's write version (`wrapKeyFor`, `area-ledger.ts:934`).

The epoch is a number the family accepts up to its counter (`epochWasAllocated`, `drive.ts:548`):

- A rotation starts, under the workspace lock, only with a target above every carried epoch (`rotations.ts:83–105`). A node at or above the target therefore landed after the start, with a fresh key, whenever its epoch was drawn.
- A pooled, lower epoch only makes a node likelier to be rotation work, and work below the target is re-keyed (`area-ledger.ts:1082`).
- A removed member's pool is refused at the write (`nextChangeSeq` with the writer, and `standing`).

**Liveness.** A pooled epoch below a running target, used under a re-keyed parent, makes a node the run treats as fresh (`rotations.ts:378–391`). `underUnrotatedParent`, though, judges it by its own epoch (`drive.ts:297`). So children and new versions inside it get `rotating` until the run ends.

**Decision:**

- Family **uploads** pool on every client, as the web's already do.
- Family **folders** draw at the write.
- A pool carries a generation, so a refill that lands after the pool was dropped is discarded. It is dropped on a write version change, on leaving, and on `rotating`.
- The comment on `folderEpochs` and step 7 of the fast-open note are corrected: the reason is liveness, not keys.
- Server tests: a pooled epoch from before a finished roster rotation lands under the re-keyed root; the same with an old `parentKeyEpoch` answers `stale`.

## 4. Threats and invariants

1. **Nothing fetched after a removal is opened with device keys.** The device ledger holds only the launch's snapshot.
2. **Nothing from the device writes or acts.** The device ledger has no write functions, keys never cross, and a row acts only once its workspace is confirmed in the current acceptance generation and the live ledger has opened it.
3. **The server can't move a device back.** Admission checks every guard mark. Refusals persist as `suspended` across restarts, and a refused leave never clears them.
4. **No key the roster doesn't name.** The kept key and the root must match non-null commitments, at or above the guard's floor.
5. **Leaving and removal survive crashes.** The state is written first, and cleanup is retried. Sign-out deletes everything.
6. **Only served fields and sealed secrets in the store.** Helpers return only signature results.
7. **Marks fail closed.**

Residuals:

- A removed member's device shows its snapshot until it hears of the removal, and offline with no limit. This is within 3.5's residual, but the window is new.
- A lost, unlocked device's store shows each family tree's shape, as the own drive's does.
- A store restored from an older copy shows older rows, as the own drive's would, and what the family's state said then: a family suspended, being left or removed since would draw its old snapshot until the sync. Writes that depend on them are refused (3.3), except a trash, which acts on the current item. The guard catches an older chain at the sync.

## 5. Order of the work

The web goes first: it already has a copy of each family folder and the write gate, so only the keys come late there. The core's part follows, then the phones, whose files are being changed by the sealed kept files (`docs/phone-lock-design.md`). So most of these PRs change one client; what the others get, and when, is said in each.

**Alone, in any order.** Each is worth having without the rest.

1. **The server's feed** checks membership in the transaction that reads the page.
2. **Marks and the numbers before,** on the web: `open:family-rows` and `open:family-ready`, and this note.
3. **The history check when two marks merge** (3.2), in `packages/crypto` and the core together, since both have the gap: `settlePin`, `mergePin` and `merge_pin`.
4. **The pooled epochs** of the web's upload queue (3.6).

**The web.**

5. **Family state on the device:** the inventory, `suspended` and removed kept across a restart, refusals carried apart from failures, store generations, acceptance generations, and the self-grant after settlement. With tests, and before any device draw.
    - Built. `FamilyState` in `apps/web/src/lib/groups/store.ts` holds the membership, the trust, the leave intent and the folders whose key opened here under the family. It is written in one transaction per change, and before what follows from it: a wipe notes `removed` first, a leave is noted before it is asked.
    - It is sealed by the worker as the member list's record is: the same key, bound to the account, the family and a name of its own. One that was changed, or that belongs to another family, opens as "don't draw" until a check is accepted again. Only the folder ids lie beside it in the clear, for a wipe while the account is locked. A change that ends drawing and can't be sealed, because the account was locked meanwhile, deletes the sealed state instead, which also means "don't draw". What sealing can't catch is an older copy of it put back, alone or with the whole store: that is the residual of section 4, and the guard catches it at the sync.
    - A write of it is bound to the session it began in: after a sign-out in any tab it lands nowhere.
    - An acceptance's areas and proofs belong to it. When settlement accepts again, they are opened again, and nothing is kept, sent or handed to a folder's client before settlement is through.
    - A refusal (`lib/groups/refused.ts`) withdraws the family from search and Recent as a fork does. The worker names it where it judges what was served; a check that got no answer, or failed at anything else, changes nothing.
    - The store generation per workspace needed nothing new here: each family folder has its own mirror database, whose id is written when it is made and checked by every write in the same transaction (`TreeMirror.database` in `packages/drive/src/mirror.ts`). A cleanup deletes the database, and a pull begun before it is refused.
    - Left for 7: the `confirmed` mark, and the checks before a draw that read this state.
6. **The kept keys:** the area key, and the members' keys and names for the marks (3.1), sealed and wiped with the family. One PR with 7 if 5 and this turn out small, since keys nothing uses are hard to review alone.
7. **The draw from the device** (3.2, 3.3): the device ledger in the worker, the provisional gates, the sidebar from the inventory. This is the change that should be felt. Then the numbers again, written here; the pool for family records (3.5) is decided from them.
    - Built, 6 and 7 together, web only. The worker seals a folder's key after an accepted and settled check (`groupKeepArea`), with the folder, the key's version and the family's name in the seal. It lies in the family's state row, so every write that ends the drawing takes the keys with it.
    - The device ledger is an area ledger of its own (`packages/crypto/src/groups/device-ledgers.ts`). `groupOpenDevice` holds the member list to the family guard and to the pin kept with it (`acceptKept`), and takes a key only at the version the list has now, never below the guard's, and only where the list names the top folder. `groupReadDevice` alone reads it. No write finds one.
    - The `confirmed` mark is in the mirror (`TreeMirror.confirmed`): a pull clears it with its first page and sets it again with the head, if the check stood accepted when the pull began and still does.
    - The page reads each folder's rows once, before the check has answered (`apps/web/src/lib/families/device-family.ts`, `packages/drive/src/device-reader.ts`). A folder's rows go when its own client has its catalogue ready, or at once when the check refuses the family, no longer names the folder, or the account is locked. A check that got no answer leaves them, as it leaves a page of a family accepted before, with whatever is open in it, under the writing rules it has: only an answer closes a family. What stands for a family in a tab is one word (`families-keys.ts`), the latest answer to a check of it. Each check writes it before it lets go of the family's lock (`tell` in `lib/groups/sync.ts`), so the last one asked is the last one told, and an end or a refusal is told the moment it is found. The page, the search, a move and the work in the background ask for the word as they go, and a folder is opened by it alone (`openArea`). A check that got no answer writes none; the page asks again every half minute while it is in front, and looks at what another tab was told meanwhile (`closedHere`). This browser's own storage failing before there was an answer says nothing either (`onThisDevice`); any other failure closes the family until a check accepts it. What a page reads of the server beside the check (the list of families, the plan, whether there are families at all) is dropped as a refusal of it arrives, so no later request without an answer shows it again (`goesWhenRefused`). Nothing is drawn for a family a check has already judged since the unlock (`familyJudged`): what that check closed may not be on the disk yet.
    - Until then a row can't be opened, chosen or changed, and it carries no mark. Tags, shares and access are not asked for it.
    - Not in it: the members' keys and names. On the web a mark waits for the check and never says "Couldn't check" meanwhile, so nothing would read them yet; they come with the phones' store (8 and 10), where every row says so offline today. Links and files opened from a family row wait for the check too.
    - After a reload, the family's own page (the list of its folders) still asks for the account's families first, one request. A folder's page and the sidebar don't.
    - The numbers, 2026-12-23, against main at #854. Chromium, production builds behind an HTTP/2 proxy, 150 ms latency, medians of 5, the Mac busy: sizes, not ranges to hold a change to. They don't compare with section 1's, which were taken over HTTP/1.1. The own drive's Home didn't move.

        | First rows of a family folder               | Before                        | With the draw from the device | Of that, after the unlock |
        | ------------------------------------------- | ----------------------------- | ----------------------------- | ------------------------- |
        | The top folder, after a reload              | 1,135 ms, 5 requests in a row | **493 ms**, the session check | 729 → 105 ms              |
        | 1,000 items, after a reload                 | 1,206 ms, 5 in a row          | **650 ms**, 2 in a row        | 820 → 243 ms              |
        | The top folder, from Home with the app open | 392 ms, 2 in a row            | **35 ms**, none waited for    |                           |

    - Rows can be opened and changed as late as before, about 1.1 s in the top folder and 1.6 s in the one of 1,000: the check decides that, and its requests are the same. 243 ms for 1,000 items is just over the target of 200; opening rows in batches (3.4) is what is left there.
    - The top folder from Home is fast by the check just made, up to five minutes old, not by the device's copy (`answerFor` in `apps/web/src/lib/families/families.ts`). It is drawn from and no more: the rows act, and managing and sharing are offered, once the page's own check has answered.

**The core,** after 7 has shown the shape holds, and after identity v3's seals and lists, which change the same signature checks:

8. the kept keys under the device record's seal, the guard check against the record, and the device ledger;
    - Built (`crates/hushos-core/src/groups/device_ledger.rs`). Nothing calls it yet. Both languages are held to the same cases, with members on identity versions 2 and 3 side by side (`fixtures/device-ledger-cases.json`).
    - A row read from the device gives its name and details, never its key. So a download from a family row waits for the check on the phones too, as on the web. A thumbnail already on the phone and a file kept offline need no key.
    - Who wrote a row, judged by the kept list, came after it with the members' keys and names (`crates/hushos-core/src/groups/device_people.rs`). A signature that fits none of the kept keys reads "Couldn't check" there and never "Unverified": its writer may have new keys since, or have joined since. Nor does the device vouch for anyone the list doesn't name, whoever this person checked. An answer of the check, accepted or refused, closes the record, so no mark from the device stays beside it. Words that aren't the ones a kept signature covers, and a member whose keys differ from the ones this person checked, are said as online.
    - The core won't keep a folder's key unless the app hands it the guard it stored, and that guard covers the accepted list.
9. `AreaLedger::open_batch`, with the TypeScript twin, fixtures and fuzz.
    - Built (`crates/hushos-core/src/groups/area_batch.rs`), with `read_device_batch` for a family read from the device. Nothing calls them yet.
    - It decides nothing of its own. Every row goes through `open_listed_node`, in the batch's order and under one hold of the ledger. What runs in parallel before that is only the opening of each envelope under the parent key it is likely wrapped under, and the ledger takes the result only where it comes to the same parent key. So the cache, the roots, the previous keys and a walk's pending keys follow the serial rules without a second copy of them.
    - The web has no batch: libsodium runs on the worker's one thread, so there is nothing to spread. Its twin is the same rows opened one at a time, in shared scenarios and in the fuzz target (`openBatch` in `area-ledger-scenarios.json`).
    - Timed once on GitHub's 4-core Linux machine (2026-12-23): 10,000 rows with names take 62 ms on 4 threads and 117 ms one at a time. The ledger is held for about 16 of the 62, one row after another, so that is where to look first if a phone is slow.

**The phones,** after the sealed kept files are in:

10. **The store:** Android's tables for families, the schema, the inventory and states, the kept keys and the members' keys and names, family pulls on `Feed`. Nothing draws from it yet. `Family rows` and `Build family index` signposts and Android's `Trace` sections come with it, for the numbers before.
    - **The states and the inventory** are one row per family, made by the core (`crates/hushos-core/src/groups/stored_family.rs`) and stored by the phones in a file beside the family's record. The row holds the sealed state, the folders' ids in the clear and their sealed keys. So a change that ends the drawing takes the keys with it in one write, and the copies can be found and deleted while the account is locked. The rules are the web's (`kept-state.ts` and `keepState` in `sync.ts`).
    - **The families' rows** are on the device (`FamilyMirror.kt`, `Mirror.swift`), and both phones pull them on the crate's `Feed`: a later launch asks only for what changed. Nothing is opened from them before the feed was read to its head in that run. The `confirmed` mark is set by the check that read a folder to its end and opened its top, and any page kept after it takes it away. A refusal keeps the sealed rows; a removal, a retired folder and an unreadable record delete them.
    - A workspace's store generation (3.1) is a count of the times it was let go of. It outlives the rows, and a write that began under an earlier one is refused in the same transaction.
    - A refusal the disk wouldn't take is written by the next check. If the app ends before that, the folder keeps its `confirmed` mark, so the draw at launch goes by the family's own state (`suspended`) as well, never by the mark alone.
11. **The draw from the device,** with batches, on the iPhone and Android together. The server requires `keyEpoch` in family folders before this one is released. That turns away moves and restores from phone apps up to 1.15.0, so the owner hears of it first.
    - An accepted newer list ends nothing by itself. A folder it re-keyed or deleted stays readable from the device until the app calls `close_device` for it, so both apps do that when the check answers, for the folders whose key or place in the list changed. A refused list ends it in the core, and nothing opens from the device again in that session until a list is accepted.
    - **A leave without an answer:** a launch finds the family's row leaving, and no leave is under way. When a check begun since then still has this account in the family, the app says so to the core (`Stays`). Without that the family stays hidden from the device for good.
    - No leave is sent while the account is locked: the row can't say that one is out then, and a check that ends late would let the family show again.
    - The word a member record is bound to (`contacts`) is made from the pins themselves, changes synced from other devices included. The core can't tell an older set from a newer one.
12. **The numbers after,** written here. The old and the new build are measured in turns in one sitting, on the same machine.

Measured apart on the phones: a reopen; a launch into a family folder; a cold check, a warm one, and one with a missing self-grant; the own drive's first rows with families present. On the iOS simulator and the Android emulator, before and after on the same machine at a similar load, and on a real phone if the owner offers one; the Mac by an interval in `FamilyEnumerator`. A simulator's numbers compare only with each other, and are never given as a phone's.

## 6. Decided

By the owner, 2026-12-19:

1. **Offline family rows have no time limit.** A family on a flight must still see its folder, and a limit would protect little: a kept file already outlives a removal it hasn't heard of, and 3.5 accepts that.
2. **The Files and Finder extensions stay on the live path for now.** They are read-only today (`apps/ios/Files/FamilyFileProvider.swift:60–72`), but they run in their own processes with cached listings and decrypted copies. The cost is that the Mac, which opens family folders only in Finder, gets no faster from this step. A device path for `FamilyEnumerator` would be its own design, with a change to rule 9.
3. **New folders don't pool epochs.** A server rule could allow it (in a family folder, refuse a new node whose epoch isn't above a running target), but it needs one contract across every insertion path (batched folders, uploads begun before a run, conflict copies, copies), a reason carried through the API, and strict `>`, since equality marks a run's progress (`packages/db/src/groups.ts:997–1009`). Revisit if family folder creation shows in the numbers.
4. **The sidebar's family list draws before route 2,** from the inventory, named from the stored roots.
