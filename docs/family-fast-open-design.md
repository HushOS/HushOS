# Family folders, opening fast

Step 7 of `docs/fast-open-design.md`: a family folder opens as fast as the person's own drive does. Rules 1 to 9 of that note apply unchanged; this note adds what a family needs on top. Traced on main at #630 (2026-12-16). Nothing here is built.

## 1. Today

No client draws a family folder from the device. Every client waits for the family's sync, and the phones also wait for the own catalogue.

**iPhone and Mac** (the kit under `apps/ios/Packages/HushOSKit/Sources/HushOSKit/`, the app under `apps/ios/App/`):

- The family pass runs after the own `sync()` (`Drive/DriveStore.swift:2553–2558`).
- Opening a family folder:
    1. A family check, if the last one is more than three minutes old (`Families/Families.swift:655`).
    2. The own `sync` (`DriveStore.swift:1392–1399`). The device-first path there serves only the own drive.
    3. A listing from the server.
- A check (`FamilySync.swift:718`) runs one family after another, every step in order:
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
    - The mirror keeps one workspace (`Vault+Catalogue.swift:556–561`).
    - Area keys are held in memory.
- `pullArea` doesn't take `withFeedTurn`, though `Vault+Catalogue.swift:35` says family pulls do.
- There are no signposts for families.

**Android** (under `apps/android/app/src/main/kotlin/com/hushos/app/`):

- The family pass runs after the own catalogue (`ui/drive/DriveViewModel.kt:1533–1561`).
- A folder tap:
    1. The same check if the last one is older than 180 s (`FamiliesModel.kt:2055`).
    2. Server pages (`data/vault/Vault.kt:2266–2292`).
    3. Serial opens, two per row.
- `Batch.kt:122` refuses families.
- `AreaIndex` is held in memory and starts from cursor 0.
- The mirror keeps one workspace (`Catalogue.kt:350`). Its `nodes` and `purged` tables are keyed by `id` alone (`Mirror.kt:30–44`).
- There are no trace sections for families.

**Web**:

- `FamiliesGate` waits for `/drive/capabilities` (`families-gate.tsx:12–33`).
- Route 2.
- The family sync (`lib/groups/sync.ts:573`), in order:
    - route 5;
    - routes 25 and 6 together;
    - `groupOpenArea`;
    - maybe a self-grant;
    - the root;
    - `settlePin`.

    That is at least three round trips in a row.

- After a reload, a folder below the top adds one listing per area tried (`spaces.ts:643–653`).
- A family client waits for `openIdentity()` (`packages/drive/src/client.ts:1030`). Only then does the workspace's IndexedDB mirror answer.
- Records are judged in the keyed worker (`groupVerify`). The signature pool refuses them (`verifyPreflight`, `packages/crypto/src/session.ts:1364`).

**Writes.** Each family create draws an epoch:

- iPhone: `Vault+Epochs.swift:14`.
- Android: `Vault.kt:488–498`.
- Web folders: `client.ts:2256–2267`.

The web upload queue pools up to 200 epochs per workspace, families included, and nothing invalidates the pool (`packages/drive/src/transfers.ts:755–778`).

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
    - Android's needs a migration to the same key, with every lookup, tombstone and purge scoped by workspace.
    - Thumbnails, keyed by version id on both phones (`Mirror.swift:50`, `Mirror.kt:244–268`), become scoped by workspace too, and existing entries are evicted.
    - A build clears only workspaces that are neither the own nor in the inventory.
    - Family pulls move onto the crate's `Feed`, one per workspace: they resume from their cursor and take the feed turn.
- **An inventory** per account of the workspaces proven to be a family's: the id derived under the family, and a grant that checked. The records are not proof: older Apple records hold unproven hints, and the web writes roster areas before route 25 proves them. An entry stays until its cleanup has finished. Sign-out, wipes and route 2 reconciliation all work from it.
- **The kept area key.** It uses the seal the device record already has (`crates/hushos-core/src/account/device_record.rs`: a key derived from the account root, bound to the account, the family and the store), under a store name of its own, with the workspace and the key version bound in. No new construction. It is written only after the settlement of 3.3. A root rotation makes it unreadable, and that family waits for its sync once.
- **What is stored.** A versioned schema of the node as the server serves it: envelopes, epochs, suites, signatures and signers, re-key records, nested versions. Absent and null are kept distinct, because `signedNodeOf` reads a missing signature as unsigned. Nothing that was opened or decorated is stored. `AreaState` and `DriveNode` carry plaintext, and today's mirror stores whatever it is handed (`packages/drive/src/mirror.ts:136–150`).
- **Who wrote it: the members' keys and names.** The member list is kept encrypted today, but it isn't enough for the marks.
    - **What the list can do.** It names each member's Ed25519 key in full, and that is what signs a file or folder today. So a row signed with the key the list names can be checked from the list alone (`group_writer_trust` and `groupWriterTrust` with no `served` or `links`; both sides have a test). It has only the digest of a member's ML-DSA key.
    - **What is missing** is held in memory only, on every client:
        - from route 6, each member's identity as served and the links between their old and new keys. Without them a row reads "Couldn't check" when it was signed with a key since replaced, when its signature is bad, or when this person's pin of the writer differs from the list. File signatures that are hybrid (`docs/identity-v3-design.md`) will need the whole ML-DSA key too;
        - from route 3, names and addresses. Without them Info can't say which member added something.
    - **Today every row would say "Couldn't check"** offline, also those the list can vouch for: the phones judge nothing until route 6 has answered (`verdicts` in both `FamilySync`), and every client first loads this person's settings, with their pins, from the server.
    - **So route 6's identities and links and route 3's names and addresses are kept too,** encrypted beside the member list with the device record's seal, under a store name of their own. They are written only after an accepted sync and deleted with the member list. They are for the marks and Info only: a write, a share, a key change and anything else that signs, seals or opens loads its own from the server, as today. What the web keeps is decided in this step.
    - **This person's own keys and pins have to be there as well,** as the guard allows them. Their own rows are judged by their own keys. A pin that didn't load must never pass for no pin: a writer whose keys differ from the ones this person checked would read as verified by the family, where online it says "Keys don't match". How they are kept is settled in this step. Until they load, the mark is "Couldn't check".
- **"Nothing decrypted on disk"** holds for this store. Keep Downloaded stores decrypted copies by design (`Drive/Offline.swift:5–15`).
- **State on the device**, kept durably and checked before every device open, across tabs, processes and extensions.
    - **Membership, per family:** `member` or `removed`. These mark it `removed`:
        - a confirmed leave;
        - `not-member`;
        - an accepted roster showing this account left;
        - a new invitation accepted after the old membership ended, once route 5 or the roster establishes it.

        Route 2 alone can't establish a removal, because an old invitation status can arrive after admission. A family held as active that route 2 shows as `accepted` stops drawing and is asked about on its own. Today `sync.ts:585–586` returns `waiting` without a roster check. Admission starts the family afresh.

    - **Trust, per family:** `ok` or `suspended` (a fork, an older or split chain). Only a later settled acceptance clears it.
    - **A leave intent, per family**, written before the request is sent. While it stands, nothing draws.
        - A definitive refusal clears the intent and nothing else.
        - Otherwise it stands until a removal is established, or until a sync begun after the request was answered or given up on accepts a roster with this account active.
        - The preview, the billing step and the leave run in separate transactions (`packages/db/src/groups.ts:2232–2254`), so a leave can still land after such a sync. The worst case is one more launch drawing the old snapshot, the residual a removal heard late already has.
    - **Per workspace:** `retired`; `cleanup pending`; and a durable `confirmed` mark (3.2, 3.3).
- **Cleanup:** the kept key first, then rows, thumbnails, view and inventory entry. It is retried until done and never reported as finished before then.
    - A removal cleans every workspace of the family; a retirement cleans only its own.
    - Each workspace carries a **store generation**, kept on the device and raised before cleanup begins. (3.3's acceptance generation is another thing: in memory, one per attempt.) Every write into the store, thumbnails included, checks the account's and the workspace's store generations in the same transaction, serialized against cleanup. Today a thumbnail fetch can land after a wipe, and on iOS after sign-out too (`Vault+Catalogue.swift:870–879`).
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

- The family list comes from the inventory.
- `FamiliesGate` and `FamilySpaceScope` (`family-space.tsx:58–98`) take a provisional path, with capabilities kept from the last session.
- A folder below the top is found in the admitted workspaces' snapshots, and its chain up to that workspace's root is checked. Today `areaOf` opens clients and lists from the server until it finds the folder (`spaces.ts:639–653`).

**The snapshot is frozen.** The device ledger reads the store once, before any pull of that workspace starts, and never again:

- the crate's `ReadRows` step before `Ask`, on the phones;
- the mirror before the feed, on the web.

Thumbnails drawn before confirmation come only from the store's cached ones. Nothing is fetched and opened with device keys.

A pull's pages are written to the store for the live ledger, but they are not eligible for a later launch's snapshot. Both phones' mirrors and the web's overwrite rows in place, so the durable `confirmed` mark carries this: a pull clears it in the same transaction as its first page's write, and it is set again in the transaction that records the head, once the workspace is confirmed (3.3). A launch draws only a workspace whose mark is set. So pages from a pull that later failed, or that ran across a removal, never reach a device draw; the cost is that the next launch waits for that family's sync.

The feed should also check membership inside its own transaction, not before it (`packages/drive/src/server.ts:3311–3314`).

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
- Until then, device rows are inert. The family client's `ready` waits on the web; today it covers the own drive only (`client.ts:1251–1270`).
- The family feed runs whether or not IndexedDB or the catalogue is ready.

**A row restored from an older copy of the store,** beside a current cursor, is a residual the own drive shares. What the server refuses on such a row:

- a new child must name the parent's current key epoch (`packages/db/src/drive.ts:1027`, `:2085`);
- a rename or a new version must name the current metadata or version;
- a share or link is checked against the node's own epoch (`:1324–1336`) but not its version, so a name and contents changed under the same epoch would pass. A move into a shared folder has the same gap. **In a family folder, every action that takes a row's content somewhere else (a move, share, link or copy) will name the row's change sequence, and the server will refuse a mismatch.** This server change also closes the same gap in the own drive.
- **moves and restores to the top rewrap a key, so in a family folder the server will require the item's `keyEpoch` and check it atomically.** It is optional today, the phones don't send it, and a restore to the top has no such check (`:1143–1205`, `:1501–1533`). This server change and the phones sending the epoch come before any device draw.
- trash takes ids alone (`:4563–4588`): it trashes the current item, whatever name the row showed.

When the sync answers:

- **Re-keyed since** (someone else removed): the new grant replaces the kept key.
- **This account removed:** `removed`, rows withdrawn, cleanup.
    - On the web, route 2 omissions are reconciled against the union of records, inventory, live clients and pending removals. Each omitted family is asked about on its own (route 5, from 0 without a record), as the phones do (`FamilySync.swift:510–552`). Today `syncAll` walks only route 2's list.
    - A feed 404 alone settles nothing: an active member without a self-grant, a retired folder and a removed member all get it (`packages/drive/src/server.ts:399–402`). It withdraws that workspace's rows and asks the group routes.
- **A folder retired on the chain:** `retired`, its rows withdrawn, its cleanup.
- **Fork, an older or split chain:** `suspended`, rows withdrawn, store kept. On the web these refusals are carried apart from network failures; today a repeated split is a generic failure that keeps the screen (`spaces.ts:352–356`).
- **401, 403, sign-out:** rule 9, unchanged.

**What a removed member can see.** The device ledger opens only the launch's snapshot, so nothing fetched after a removal is opened with device keys. What else a removed member could read is unchanged by this note (`groups-threat-model.md` 3.5, including its withheld-removal residual).

### 3.4 Opening rows in batches

A new core call, `AreaLedger::open_batch`, serves both ledgers. The generic batch resolver doesn't reproduce `open_listed_node`: it takes the current parent key without the exact epoch check, opens previous envelopes as plain node keys, and skips roots (`batch.rs:299–398`). So:

- **Cache hits first.** A row whose key the ledger already holds at that epoch is taken as the serial path takes it, with the extra area-version condition for roots (`area_ledger.rs:1058–1097`).
- **Waves by depth.** For a miss, the parent is resolved by the ledger's own resolver (current, previous, pending, previous-root, with the exact epoch), and only after the parent was admitted.
- **In parallel:** only the key unwrap and the metadata open.
- **Admission in batch order:** the root and previous-root rules run serially. A key that opened is kept even when its metadata didn't open.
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
- The comment at `client.ts:2256` and step 7 of the fast-open note are corrected: the reason is liveness, not keys.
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
- A store restored from an older copy shows older rows, as the own drive's would. Writes that depend on them are refused (3.3), except a trash, which acts on the current item. The guard catches an older chain at the sync.

## 5. Order of the work

Client parity: each PR changes the web, the iPhone with the Mac, and Android, with the core where it applies.

1. **Marks and the numbers before.**
    - Marks: `open:family-rows` and `open:family-ready` on the web; `Family rows` and `Build family index` signposts; Android `Trace` sections and `HushOS.open` lines.
    - Data: a test family with a 2,000-item folder and the 10,021-item tree.
    - Cases, measured apart: a reopen; a launch into a family folder; a cold check, a warm one, and one with a missing self-grant.
    - Places: the iPhone 16 Pro; the Mac, by a new interval in `FamilyEnumerator` (today's `List folder` is the own drive's enumerator); Chromium against a production build; the Android emulator.
    - Also the own drive's first rows with families present.
2. **Server preconditions:**
    - the item's `keyEpoch` sent by every client on moves and restores, including the web's restore to the top, which drops it today (`client.ts:4181–4194`, `api.ts:684–688`), and then required in family folders;
    - the feed checking membership in its own transaction.

    Two changes go out on their own and nothing here waits for them: moves, shares, links and copies naming the change sequence (the own drive has the same gap today), and epoch pools for uploads on the phones (3.6).

3. **Family state on the device:** the per-family and per-workspace state, the inventory, the web's route 2 reconciliation, refusals carried apart, generations, and the self-grant before the feed. All of it is worth having without fast open, with tests before any device draw.
4. **Core:**
    - the kept key under the device record's seal;
    - the guard check against the record;
    - the device ledger;
    - `AreaLedger::open_batch`, with the TS twin, fixtures and fuzz.
5. **The store:** the Android migration, scoped thumbnails, the schema, kept keys, the members' keys and names for the marks (3.1), family pulls on `Feed`. Nothing draws from it yet.
6. **Draw from the device** (3.2, 3.3), with batches on the phones and the web's provisional gates. This is the change that should be felt.
7. **The numbers after**, written here. The web's pool for family records (3.5) is decided from them.

## 6. Decided

By the owner, 2026-12-19:

1. **Offline family rows have no time limit.** A family on a flight must still see its folder, and a limit would protect little: a kept file already outlives a removal it hasn't heard of, and 3.5 accepts that.
2. **The Files and Finder extensions stay on the live path for now.** They are read-only today (`apps/ios/Files/FamilyFileProvider.swift:60–72`), but they run in their own processes with cached listings and decrypted copies. The cost is that the Mac, which opens family folders only in Finder, gets no faster from this step. A device path for `FamilyEnumerator` would be its own design, with a change to rule 9.
3. **New folders don't pool epochs.** A server rule could allow it (in a family folder, refuse a new node whose epoch isn't above a running target), but it needs one contract across every insertion path (batched folders, uploads begun before a run, conflict copies, copies), a reason carried through the API, and strict `>`, since equality marks a run's progress (`packages/db/src/groups.ts:997–1009`). Revisit if family folder creation shows in the numbers.
4. **The sidebar's family list draws before route 2,** from the inventory, named from the stored roots.
