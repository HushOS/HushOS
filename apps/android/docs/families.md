# Families on Android

Read this before changing `data/families/`, `data/FamilyWalkWork.kt`, `data/vault/VaultFamilies.kt`, `data/drive/FamilyKeeps.kt`, `data/drive/KeptRemovals.kt`, `files/ProviderFamilies.kt` or `ui/families/`, or anything else that reads or writes a family folder. Paths are under `app/src/main/kotlin/com/hushos/app/`, as in [AGENTS.md](../AGENTS.md). What it shares with the other clients is in [docs/families-clients.md](../../../docs/families-clients.md): read that first.

Plan: `docs/groups-mobile-plan.md` ("Android 1 to 6"). The Android code is the twin of the iOS families work (iOS 1, iOS 3 as #243 rewrote it, and #244's removal handling) and follows the web where iOS has no counterpart.

## Group routes

- `data/families/GroupsApi.kt` reads routes 2, 3, 5, 6, 14, 15, 23 and 25, and sends the managing routes (see [Managing members](#managing-members-invite-and-let-them-in)).
- No answer is `FamilySync.transient`, by [the shared list](../../../docs/families-clients.md#answers-from-the-server); `noAnswer` and `busy` (`Answers.kt`) have its statuses, and `ApiError.silent`, `NotFound.silent` and `AuthFailure.silent` say that a refusal wasn't HushOS's own (`ownRefusal`). `isJson` tells an answer that doesn't read from a page in its place. A page keeps its mark (`page` on `GroupsApiError`, `AuthUnreachable` and `Unreachable`) from whichever route the check asked, so that `FamilySync.saves` waits after it.
    - `FamilyState.Failed.of` sets `transient` and `outdated` where the error arose; `FamilyState.letsGo` reads them. Nothing compares the words.
    - A state that let go stays through a later look without an answer (`FamilyState.staysClosed`).
    - A families' list that didn't come is judged by `FamilyListFailure`, and `FamiliesModel.listFailed` closes what it says. `NewestList.refused` stands until a list comes, whoever asked: `refreshFamily` then asks for the list instead, and `show` drops what a check that was out found. Tests: `aRefusedListClosesWhatIsShownAndAGoodOneOpensIt`, `onlyAListThatComesOpensAFamilyAfterARefusedOne`.
    - Of two lists, the one asked for later says what is so: whatever an earlier one ends with after it, a list, a refusal or nothing, is answered with that (`NewestList.ended`, in one step). A family asked about while it is closed and a check of it is still out is checked again as that ends, by the list as it is then (`checkAfter`). Tests: `anEarlierListRefusedLateClosesNothing`, `aListThatComesDuringACheckOpensTheFamily`.
    - A refusal of the list closes what is open in the app at once, whichever vault of the session met it (`FamiliesModel.closeRefused`, told by `NewestList`), and has Files load its roots again (`ProviderFamilies.due`).
    - Whether a family may be written to is `FamilyWrites`' to say, one for each vault: its last check that ended accepted began after the last refusal of the list, whichever vault of the session met that, and none stands. An editor's save asks it (`FamilySync.saves`), and so does `finalWriteGate` for every write (`waits`, also before its first check ended), which then is `GuardLate`. Nothing keeps that answer. A list that comes opens nothing by itself: a family is `due` a check, which the live sync asks for at its next tick, the Files app as it is next used (`ProviderFamilies.due`), and a job for itself as it runs (`FamilyUploads`, which waits while the list is refused). Tests: `aSaveGoesAgainOnceTheFamilyWasCheckedSinceTheRefusal`, `tryAgainAfterARefusalElsewhereAsksForTheList`, `anUploadWaitsOutARefusedList`.
- A refusal is `GroupsApiError`. `sendCall` answers a `CallAnswer` (status 0 is no answer) and never throws for a refusal.
- The family-write number is `GROUP_WRITE`, on `call` and `raw`; its 426 is said by `callWords`. Test: `FamilyManageTest.anUnknownOutcomeResendsTheSameBytes`.

## Sync and records

- `data/families/FamilySync.kt` (`Vault.families`, one per vault) is the web's `sync.ts` + `pins.ts` over the core's `AreaLedger` (`Vault.areaLedger`). A sync:
    1. hands settings to the ledger first (`useForFamilies`, `use_settings_envelope`);
    2. calls `accept_served` with the device record;
    3. stores the guard the acceptance hands back, before the record (`FamilyRecords`, `noBackupFilesDir/groups/<user>_<group>.json`, never over a later roster version);
    4. opens route 25's folders with `open_family_area` and lists them through the ledger;
    5. settles the settings pin by compare-and-set (`saveGroupPin`, with the `familyChecks` marker and `before` records in the same save, `FamilySettings.kt`).
- One family at a time (`exclusive`, a `ReentrantLock` per family).
- The core takes user ids lowercase (`Vault.familyUserId`). The web fixture's account id is uppercase, so tests depend on it.

## The family guard

[The rules](../../../docs/families-clients.md#the-family-guard) are shared. Here:

- `data/families/FamilyGuard.kt`, in `noBackupFilesDir/guard/<slot>.families.json`, written under the contact guard's lock and generation.
- Only a confirmed `NoSuchFileException` reads as absent (`GuardFile.read`, also used by the contact guard). Any other read error is `GuardUnreadable`.
- The two-phase forget is `forgetInCore`.
- The barrier is `familyGuardOwed`, checked by `refuseFamilyWrite` (every write's entry), `sendingIntoFamily` (before each send) and `requireGuardKept`.
- Those three wait in `awaitingGuards` while a debt's check is running (its `left` is null), then refuse with `GuardUnsaved`, or `GuardLate` after `guardWaitMs`. Never waited for under `familyCopiesLock`.
- A guard is owed per acceptance (`GuardDebt` in the session's `guardDebts`).
    - Shared by every vault of the session, whose syncs and turns are separate.
    - An acceptance discharges only its own debt.
    - One whose guard couldn't be stored stays owed, holding the barrier, until a stored guard covers its pin (`mergePin` behind, or merged without moving ahead), or its own vault's core lets the family go.

## Family sessions

- A session's family state lives in `FamilySessions`: proven folders, holds, owed guards, invalidations, purges, and its end.
- It is shared by every Vault of the session in the process: the app's, the Files app provider's, and each job's `jobVault`.
- It is seeded from the device records' folders (`seedFamilyAreas`).
- Closing a vault ends it for all; the next vault starts a fresh one.

## Family workspaces and what shares left

- Nodes of a family workspace open only through `open_listed_node` (`Vault.open`), and are served only when the ledger opened them (`NodeCache.viaLedger`). That mark, the key and the row are one entry and change in one step.
- A row stays until its newer copy is open and takes its place (`Vault.open`, `NodeCache.put`): the screens take a missing one for gone. A family's that doesn't open goes with its key, never what landed meanwhile (`NodeCache.drop`).
- A share into a proven, let-go-of or still-held family workspace is refused at mount.
- The last check before anything is kept is made under `FamilyCopies.LOCK`.
    - That covers a share's root, a row opened under other keys, and a write's answer.
    - Route 25's proof (`noteFamilyWorkspaces`) and every forget take the same lock.
- `familyNodes` keeps their workspace, so a folder whose family let go of it is listed there again and refused by the core.
- Proving a workspace (`noteFamilyWorkspaces`) empties it of what a share left of it:
    - kept files and folders (`Offline`), never those kept as this very family's (`Offline.Family`);
    - the whole `opened/share/<workspace>` folder, where a received share's opened copies go (`Vault.openedCopyFolder`);
    - copies under `opened/`, `files/` and `edits/` by node id;
    - through `drainFamilyPurged`, On this phone's rows and thumbnails.
- The own drive's opened copies stay at `opened/<node>`. Flat ones the mirror doesn't hold are swept at start.

## Joining and checking

- Joining is `data/families/FamilyJoin.kt`, in [the shared order](../../../docs/families-clients.md#joining). A join that lands schedules the family work at once (`FamiliesModel.joined`).
- `/join#invite=` parses as an `AppLink.Join`.
    - It reaches the app both as `hushos://join` and through the verified https filter's `/join` path.
    - `LinkFilterTest`: the manifest hands it to `LinkActivity`, and nothing the app can't do (such as `/join/other` or billing) leaves the browser.
- `data/families/FamilyCheck.kt`:
    - `memberStandings`: one guarded read (`guardedStandings`);
    - `checkCode`: the sync's outcome handed back;
    - `checkMatch`: `pair_match`, with the check record and a verified pin committed as any trust act.

## Writes in family folders

[Writes and moves](../../../docs/families-clients.md#writes-and-moves) has the rules. Here:

- Family folders allow a new folder, an upload, a rename, a move within the folder, a move to or from one's own files, a copy within the folder (`Vault.copy`), Move to Trash and its Undo, Restore and Delete forever from the Trash, a new version (an upload's Replace), and an earlier version restored or deleted.
- A move across is `Vault.moveAcross`: `moveOf` is `MoveOf`, signed as a copy by `movePrior`; a source that changed is `movedMeanwhile`; the destination's folder is `createFolder(moving = true)`.
- Each Vault write runs in `writing {}` (`writingSuspend` for the batches).
- It decides at its entry, per workspace, whether it writes as a family's (`familyTarget`). `WriteIntent` records it. A family write needs:
    - the folder proven by route 25;
    - held by this vault's ledger;
    - the guard kept;
    - the core's `require_writable`.
- The key at the epoch opened is `writableKey`.
- The form of a record signed again is `FamilySync.prior`, over the guard-filtered pins (`trustAndPins`, never the raw settings pins), asked of the sync that registered itself as the vault's `familyJudge`.
- A write's answer is kept as the ledger's row (`viaLedger`).
- `Vault.openByLedger` is the only way into the ledger. Within a write it asks whether the folder still stands as when the write began, in one step with the opening under `FamilyCopies.LOCK`. A family's own check opens outside the write (`outsideWrite`).
- The key of a file that came through a link is `unheld_node_key`'s; the ledger gets it from the published row (`takeIn`).
- What family folders don't offer is refused by `refuseFamilyWrite` (`FamilyUnavailable`, iOS's words):
    - reports;
    - copies in or out, a walk;
    - a restore under the account's top folder. One whose folder is in the Trash too goes under its family folder's own (`Vault.restore`'s `top`, listed afresh, its key wrapped by the ledger).
- Keeping has its own check, `keptFor`: see [Kept files of family folders](#kept-files-of-family-folders).
- Delete forever is `Vault.purge`.

## The final write gate

- Every write's last word is `DriveApi.beforeWrite` → `Vault.finalWriteGate`, right before it is sent and under `FamilyCopies.LOCK`.
- It refuses:
    - a closed session;
    - a workspace held by a family whose guard is owed;
    - a family folder the write didn't decide at its entry to write as the family's (begun on a share's or this account's path);
    - a write whose folder was let go of since it began.
- A family write passes `familyTarget` again. Only reports and upload aborts skip it.

## Family uploads

- Uploads into family folders go on the transfer queue (`TransferQueue.upload` with its `Family`, tagged `family:<group>`) and finish after the app closes.
- The job's own vault accepts the family itself on every run (`FamilyUploads`).
    - Through `Vault.jobFamilies`: a `FamilySync` that never sweeps family copies.
    - It lists the folder through its ledger, then uploads through the same write path.
- A family route 2 no longer lists, with no not-member come back, is asked about directly (`FamilySync.notMember`, route 5).
    - So a process that died between the family's wipe and the end of its uploads, leaving no record, still ends them as a removal.
- No answer from the group routes or inside the family's sync, and one the app can't use (`FamilyState.Failed.again`), makes the run the network's.
- A completion refused because a key change reached the file or its folder while the parts went up is `KeyChangeConflict` in a family upload.
    - The server answers 409 `conflict` with `data.conflicted` (`packages/db/src/drive.ts` `finishCompleting`); `ApiError.data` keeps it.
    - It is waited out like `rotating`: aborted, the family opened again and the file sealed afresh.
    - For a new version it counts only while the server's `currentVersionId` is still the version replaced. Someone else's newer version stays an ordinary conflict.
- A key change not reached yet is waited out inside the run: the ledger's refusal, the server's 409 `rotating`, or `stale` once waited.
    - A look every 30 s (`FamilyUploads.waitingOutKeyChanges`), for half an hour.
    - Its row says "Finishing a key change…" (`KeyChangeWaits`, kept across runs).
    - The wait is the job's own (`runUpload`'s `waitKey`, the worker's id), never its ledger key's. A Retry starts its half hour afresh, and its row says so.

## Ending a family's uploads

- A removal ends every queued upload of the family (`TransferQueue.endFamily`), from the app's sync or a job's.
- Each job's reservations are settled first.
- A job whose upload landed after all ends as uploaded, never as a failure, and a failed row of it is removed.
    - Landed means settleJob's LANDED, a landed row, or a `LandedJobs` mark; `dropJob` says so.
    - Whichever settle hears it counts (the first, or dropJob's).
    - Its `LandedJobs` mark says so; it stays while WorkManager still lists the job.
    - The panel never rebuilds a row from its FAILED WorkManager entry (`TransferQueue.recordUnrecordedFailures`).
- Each other queued job's row is written before its job is cancelled; then its reservation is settled and its copy deleted.
- Failed jobs' copies go, and their rows say so.
- It ends by moving `FailedTransfers.changes`, which the panel's `watchQueue` combines in.
    - Why: WorkManager's own updates miss a family whose only uploads had failed already.
- It is tied to the session that found the removal, and ends only that account's jobs.
    - It writes each row under the lock a wipe moves the generation in.
    - It stops, before and after every step that can block, once that session isn't the one signed in or its caller stopped.
    - The app's cleanup is cancelled with its vault.
    - So an old account's removal never touches a new account's uploads.

## Family screens

- `ui/families/FamiliesModel.kt` (`DriveViewModel.families`):
    - route 2 with `listReconciling`;
    - each family's state and marks;
    - the removal bookkeeping in `FamilyFolders`;
    - the invitation and member-check sheets `Main` draws, so they outlive their screen.
- `ui/families/Families.kt`:
    - the family's row at the top of Files (`FamilyPlaceRow`, over the sort button), and its row in Settings (`FamilySettingsRows`);
    - `FamilyPage`, one family as one page in four parts (`FamilyPart`): Folders, People, Sharing, and Plan and storage (gone only once the server said there is nothing in it, `FamilyPlanShown`). Files' row opens it at its folders, Settings' row at its people; the hard warning and what else is wrong or under way stand above every part. The part's way to add is the button at the foot (`AddButton`), a manager's only; Rename family, Technical details and Leave family are in the bar's menu (`PageMenu`). A member's row says Verified, "Account changed", or "Couldn’t check"; "Not verified" is in its menu;
    - `FamilyRoute`, one saved value in Files (`FilesScreen` in `ui/drive/FilesScreen.kt`) and one in Settings: the page at its folders, the page at its people, or a folder opened. A `family:` request (a join) opens the folders in Files, a `letin:` one the people in Settings, and a page already open goes to its people (`letInOpening`); a leave goes back to the tab's own page (`onLeft`);
    - the count on Files' row: who waits to be let in (`waitingIn`), read once a minute while Files' top is on screen (`countWaiting`), a manager's only;
    - the folder through `BrowseScreen`, its offers from `FolderCapabilities` as any folder's. A removed folder says so, with no search.
- `ui/families/FamilyJoin.kt` (`InvitationSheet`, `JoinContent`) and `ui/families/FamilyCheck.kt` (`MemberCheckSheet`).
- What the folder screen offers is `ui/drive/FolderCapabilities.kt` (docs/folder-capabilities.md), for My files, a family folder and a share alike: the item sheet (one menu), the selection bar, the + menu, the paste bar, Info, Versions and the move picker read it and nothing else turns an action on or off.
    - `placeOf`: a family item is `Family(writable, waiting)`: `FamiliesModel.writable` (accepted, openable, `AreaWrite.WRITABLE`) and `FamiliesModel.waiting` (route 25's key change hasn't reached the folder yet: its key or its parent's below the run's target, the web's `waitsForKeyChange`; judged at the folder on screen, or at an item's own folder for its tools).
    - A selection's actions are its items' own (`FolderCapabilities.forSelection`): at the top of an editor's folder share, files chosen there still convert, though the share's top takes nothing beside itself.
    - Writable: Copy (within the folder), Rename, Move, Colour, Move to Trash, Upload and paste, Restore and delete an earlier version. Not waiting too: New folder, Upload folder, Edit, Convert, Edit pages, Extract, Compress. Always: Send a copy, Info, Versions.
    - Share (people, links, Who can open as a way in): `Family.mayShare` (the family's setting for this person, `AcceptedRosters.mayShare` as `FamilyView.mayShare`), writable, not waiting. See [Sharing from family folders](#sharing-from-family-folders).
    - Keep on this phone: always, writable or not ([Kept files of family folders](#kept-files-of-family-folders)).
    - Not offered: Save a copy, Report.
    - A copy pasted across a family folder's edge says `COPY_STAYS` in the paste bar; only Move crosses.
    - Shared keeps Android's answers: Versions for an editor only.
    - Move starts at the family's top folder, and asks the folder chosen itself (`takesMoved`). All places lists Files and every family folder that takes the items (`FamiliesModel.writableTops`, then `FolderCapabilities`: files where it takes uploads, folders where it takes a new folder); a share is offered only to items already in it, and items in a share never leave it.
- The lists outside the folder screen read the same: Home and search through `ItemActions` (a family file there offers what its folder does, written through the family's gate), the Trash's Restore and Delete forever by `restore` (below), and Shared's received sheet by `ListCapabilities.of(place, top = true)` (an editor's top item is renamed, coloured and has its versions; never moved, copied or trashed from there). Renaming or colouring a share's top refreshes Shared, not its owner's folder (`DriveViewModel.isShareTop`).
- The Trash is one screen for My files and the family folders (`TrashScreen`, `TrashPlace` in `ui/drive/TrashPlace.kt`, as iOS's and the web's); a segmented control picks, only for someone in a family.
    - `DriveState.trashes` holds each place's rows and what is under way in it. The family's goes with the family (`FamiliesModel.clear`), and the state with the session.
    - `FamiliesModel.refreshTrash` asks every openable folder (`Vault.familyTrash`, opened by the ledger) and says when one was left out (`TrashList.unopened`) or a row didn't open (`TrashList.unread`, with the folders above it, so the confirm knows which go with a deleted folder). It shows only while the family stands as it did when the read began (`trashMark`, `trashStands`: the session, the family's state, each folder's `familyEpoch`).
    - Runs are `TrashRuns` (restore, purge) and `EmptyTrashPlan`; each request is `DriveViewModel.sendTrash`, which stops the run once `trashStands` says no. The vault holds it to the Trash it came from and asks `trashMayWrite` (`TrashGate`: the family's accepted check, which a check with no answer isn't) right before each time it is sent, past the final gate (`onSend`), which can wait for a family check. A listed row whose path holds another workspace's folder is not opened (`unread`). A row goes to its place's top when the server says its folder is in the Trash, whatever older folder is held here. My files' Trash is read and drained through the session gate (`FamiliesModel.refreshOwnTrash`, `drainOwnTrash`), so an ended session's 401 signs nobody out. My files' Empty Trash then drains the server's batches; the family's asks only for what is listed.
    - Tests: `TrashPlaceTest`, `FamilyTrashTest`, `FamilyTrashModelTest`.
- Tests: `FolderCapabilitiesTest` (the table, cell for cell), `FamilyWritesTest`, `FamilyCopyVersionsTest`.

## Sharing from family folders

[The rules](../../../docs/families-clients.md#sharing-from-family-folders) are shared. Code: `data/families/FamilyShares.kt`, `ui/families/FamilySharing.kt`.

- The setting: `FamilySync.setSharing`, narrowing asked by `FamiliesModel.askSharing`.
- `Vault.share` and `Vault.createLink` are family writes (`writing {}` + `familyTarget`), keyed by `writableKey`, their record from `familyShareRecord`. Refusals are worded by `familyShareRefusal`.
- A share or link goes through `grantInFamily`, which alone says what the list comes to owe for it: the mark is read right before the request, what it replaces and its look are kept as soon as it is made, and no definite answer owes a look. `listMade` then lists it.
- The list: `FamilyList` (three tries, one edit of a folder's list at a time in the app), over `areaLedger.openDocument`, `familySharesCheck`, `familySharesSign` and `areaLedger.sealDocument`. Keys that moved on are `keysMoved`, then `catchUpFamily`. An entry is `FamilyListEntry { digest, nodeId, grantee, addedAt }`. One the list didn't take says `FAMILY_UNLISTED`.
- Ending goes through `endGrant`, in both places people end things. `endsOf` says what an end takes off ([the shared rule](../../../docs/family-sharing-design.md), "What an end takes off") from a look at the list before the end is sent, three seconds at most and never repairing it, or else from the mark and the row's record. One that never went out owes nothing.
- What the list is owed is `FamilyOwed`: the core's `FamilyEnd`s (`FamilyEnd.kept`; an earlier release's `node|grantee` is the whole pair) and the looks (`FamilyLook`) an end or a share pays by asking what the server serves as live (`FamilyList.compared`, `servedAmong`). It is kept before the list is asked, and every change goes through `FamilySharesStore.pend`: each end once, each look once by its name and for the latest list (`FamilyOwed.once`), and whether that is stored. An edit goes by its own memory only for what couldn't be kept. A share or end pays its own look, `settleOwedRemovals` all of them at each family check; until an end's is paid it is said as `END_UNLISTED`. A share's look carries the document version its list is sent as (`FamilyLook.from`): only a list read or stored at that version or later pays it, and one that waits for that doesn't bring the background pass back sooner (`FamilyOwed.isDue`). `readCheckedList` takes what is owed before each read (`ListRead.owed`); `repairFamilyList` goes by no more than that, and names the records an open end takes off before the repair is sent; where that isn't stored none is, and the next check tries again.
- `FamilySharesStore` (`noBackupFilesDir/groups/<user>_<workspace>.shares`, wiped with the family records) keeps the folder's mark, what is owed (`pending`, `looks`) and item key changes this phone started (`node@target`). A file that is there and doesn't read is never written over, and the repair signs nothing without it (`readWhole`); an ordinary check still reads it as nothing kept.
    - A family that ends leaves its mark alone there (`FamilySharesStore.end`, in `FamilySync.wipe` before the record goes), and `FamilySessionState.listsEnded` keeps late answers from owing it again until a check ends accepted.
    - `keepSeen`, from `seeFamilyShares` alone, keeps the list's records whole. `keepMark` is every other read and write (`movedMark`). Never pass a read of the list to `keepSeen` elsewhere.
    - Both merge into what is stored (`mergeMarks`, the web's; on a tie the later records win), under `FamilyCopies.LOCK`.
    - A vault uses its own `Vault.familyShares`, never `FamilySharesStore.of`: it is bound to the session it was made in (the wipe's generation, and the vault not closed), checked under the wipe's lock.
    - A roster call's `carries[].mark` are held with its kept entry (`FamilySharesStore.hold`, `<user>_<outboxId>.marks`, their numbers under `#numbers`), kept when `sendKept` finishes it landed, dropped on any other end.
    - The mark's document number is in `<user>_<workspace>.shares-number`, only ever raised, which a build from before it never rewrites. `mergeMarks` drops rows more than `LIST_VERSIONS_AHEAD` above it.
- A list written out of turn ([the shared rules](../../../docs/families-clients.md#a-list-written-out-of-turn)): `readCheckedList` repairs it (`FamilySharesDoc.repair`, `Vault.repairFamilyList` over `familySharesRepair`, at most `LIST_REPAIRS` a read) in every list update, `seeFamilyShares`, and `settleFamilyList` before `gather`. The repair reads the managers' list with `liveSharesOf`, whole or not at all, never the display's `outsideSharesOf`. What a repair left off is kept in `FamilySharesStore` (`tellEnding`); `FamilySharesEnding` only says there is some, and `FamiliesModel.sayEnding` says it once its family is shown, in `endingWords`.
- Reading the lists is `FamilySync.seeFamilyShares`; a folder that can't be read is skipped.
    - At each family check: `FamiliesModel.refreshFamily`, the end of `runDue`, `FamilyWalkWork`.
    - In a removal too, after the hold and any running walk and before the folders are gathered (`removeInTurn`, again for every rebuild). Whoever has left unmarked is marked left first; the hold is placed right before the read, and again with another read when it took long enough for the hold to lapse (`HOLD_LASTS`).
    - Whether the family stood still is `standing`: the server's head at that view's member list, nobody in `due.markLeft`, everyone active on it served as active. A removal whose family changed under the read (`Looked.CHANGED`) goes round again from a fresh sync. A mark that can't be written costs that folder's alone (`keepLists`).
- New keys for an item: `rekeyFamilyItem` (`POST /drive/nodes/:id/rotation`), then `walkFamilyFolder`, which lists its top only when it is a folder. The top folder is `Rekey.TOP`, another change `BUSY`. What is due is `FamilySync.rekeyDue` in the background pass, over `GET /drive/workspaces/:id/rekeys`, a top folder by `replaceKeys`.
- The walk builds `familyCarry` afresh for each batch, at its first node with shares or links, and sends those through `rotateNodeCarrying`; the carried ones go in `rotated.shares/links/unsealableLinks`.
    - The starting mark is `startMark`; a refusal is `WalkStopped`. Each batch's list is held to the newest mark by `standingCarry` (through `ListWait`): a list written out of turn is repaired, or its shared items wait, and the walk ends as `WalkWaits` (`LIST_WAITS`, `LIST_WAITS_HERE`), which `FamiliesModel` says with the key change and tries again after `LIST_WAIT_MS`, counting no attempt; `rekeyFamilyItem` answers `WAITS`. `FamilyWalkWork` takes neither for a failure: no retry, the hourly check asks again; a pass before `LIST_WAIT_MS` is over leaves the change alone (`FamilySync.listWaits`), and the screen asks for no pass while one waits. A walk a removal has to finish is `walkToFinish`: on a wait it walks again with `endUnvouched`.
    - A list whose envelope doesn't open goes to it as "". The report then says `LIST_UNREADABLE_WORDS`, and `replaceUnreadableList` writes the empty list (`familySharesReplace`).
    - `CarryTally` is the report the family page shows managers. It counts only nodes the server applied (`unsealedFromRemoved`).
- Received: `ShareView.family`, `receivedFrom`, `familyRecordHolds`.
- Shared outside the family (managers): `GET /api/groups/:id/shares` (`outsideShares`, rows outside the family's proven folders dropped), names through the ledger (`familyItemNamed`), End by `endOutside`. Read again when `FamilyView.sharesAsOf` moves: the member list, or a folder's `changeSeq` from route 25, which every item given new keys moves, however short the key change.
- Who can open: `familyWhoCanOpen` over `DriveViewModel.familyGrants`, `familyPath`, `familyWho`; incomplete is `WHO_INCOMPLETE`. Rows are `familyRowWho` over `DriveState.familyGrants`, read by `FamiliesModel.refreshGrants` (`GET /drive/workspaces/:id/grants`), and go with the family, as `familyTags` does.
- Without location and camera details (`ImageClean` over the save path): offered by `cleanIn` (`ui/drive/FolderCapabilities.kt`), refused early by `Vault.shareableAsFamily`. A question that couldn't read everything says `COULDNT_CHECK_WHO`.
- In My files, ending is `endMine`; a share made again since is `SharedAgain`.
- Tests: `FamilySharingTest` (setting, managers' list and End, record and list, re-keys, the recipient's check), `FamilySharesListTest`.

## The stand-in

The rules are in `docs/families-clients.md`, "The stand-in".

- Naming one: `changeStandIn` (`data/families/FamilyStandIn.kt`) over `changePolicies`, which the sharing setting goes through too. The row's entry and the question's words are in `ui/families/StandIn.kt`. Tests: `StandInTest`, `StandInMenuTest`.
- `data/families/Here.kt` (`Here`, `HereFamilies`) holds one act at a time and says "I'm here". `data/families/NewestList.kt` holds the newest list, in the session's `FamilySessionState`, which all its vaults share: the app's, a transfer job's and the Files app's.
- The acts all go through `DriveViewModel.personCame`: `MainActivity.onStart` when `Foreground.entered` says that the app was away (a rotation isn't), `unlock`, a sign-in by hand (`cameIn`), a tapped notice. The Files app's and the share sheet's unlocks don't come there.
- Its clock is `elapsedRealtime`: `System.nanoTime` stands still while the phone sleeps, and an act would hold for longer than its ten minutes.
- `FamiliesModel.readTakeoverAgain` reads the list and the family again after a stop or news. `stopKeys` is the menu's answer to who can stop one, asked only while the family shown has a take-over (`noteStopKeys`).
- `cameBack` asks for the list anew where `refreshFamilies` reused one from before `Foreground.since`.
- The session's newest list outlives the screens' model, so `letGo` ends listening to it when the model is cleared.
- A notice about a stand-in is posted with a tag (`PushNotice.about`), so the next one about the family replaces it.
- Known limit: on a phone without a screen lock, the screen coming on over HushOS counts as a person.

## Leaving a family

[The rules](../../../docs/families-clients.md#leaving) are shared. Here:

- Leave family (`GroupsApi.leave`) is in the family page's menu, held back by `FamilySync.leaveBlocker`, whose reason stands under it. It is off until the member list is read.
- A refusal says the web's words (`leaveWords`; the payer's in the server's own). The plans' words are `FamilyLapsedPlan.endsWhenYouLeave`.
- A leave that lands runs `removedNow`:
    - keys, device record, rows, opened/family copies, kept files (no notice: the dialog says they go when there are any, `Offline.keepsOf`);
    - the sealed thumbnails `forgetWorkspaces` drops from the mirror.
- The dialog's state is the model's (`LeaveAsk`; `askLeave`/`confirmLeave`/`dismissLeave`), drawn by `FamilyPage`, so a rotation or a fold redraws it as it was.
- A landed leave sets `leftFamily` and the page moves on. The account's storage and plan are read by `FamilyHost.accountChanged`.
- Test: `FamilyLeaveTest`.

## Kept files of family folders

Keep on this phone as My files has it (the same sheet rows, mark, panel and On this phone list), with the family's own record, keys and end.

- The record (`Offline.Entry`, `Offline.Folder`) carries `family` (group id, and its name for the notice) and `seq`, how far the folder's feed had been read when it was kept. A record without them reads as before.
    - Records are looked up, replaced and removed by family, workspace and node (`Offline.Key`), never by a node's id alone: `via`, failures, list keys, job names (`TransferQueue.keepWork`) and the screens' marks too. A share of a family's kept file is a second record with a copy of its own.
    - A row's key is `Vault.keepKey`: a family's only when that family's ledger opened the row. `Vault.keptCopy(item)` is the row's way to a copy, `Offline.kept(context, entry)` On this phone's.
    - The bytes are sealed under `kept/family/<group>/<workspace>/<node>/<version>/` (`KeptPlace`), or still readable under `offline/family/…` with the same ids until `KeptReadable` has sealed them. Every id in a path is checked to be a UUID where the path is built; the server picks them.
    - A rename changes the record alone.
    - Two keeps of one file may overlap: `remember` replaces nothing for a version whose copy isn't there, nor for one whose `seq` is behind the record's.
- The bytes come through the family's ledger only: `keptFor` wants the folder's area open and the row opened by the ledger, as a preview does.
    - `KeepWorker` opens the family in its own vault first (`FamilyKeeps.run`, `FamilyUploads.open`). No answer and a refused family both end in `Result.retry()`: it waits, with no failed row, and deletes nothing.
    - The folder's invalidation count is taken before that check and carried to the last record (`epochAt`), so a removal another vault finds meanwhile leaves nothing to write back.
    - `download(sweptToo = false)`: the app's allowlist sweep of `opened/family` never stops a keep.
- One rule for deleting while the family stays (`mayJudge`, asked again with the record under the lock in `forgetByFeed`): the family's latest check that ended, in any vault of the session, ended accepted (`FamilySessionState.acceptedCheck`); this reading of the feed (`AreaIndex.check`) was made under that very check; and it reaches at least to the copy's `seq`.
    - Then it is gone by a row in the Trash (its own or a folder's above it), a tombstone, or the server's own 404 for a node the whole feed leaves out, given again once the family folder was served (`goneByServer`). A row or a folder above it that doesn't open or isn't held says nothing.
    - A check that got no answer, was refused, or never got route 2 takes the standing away, whatever the screens still show (`indexable` goes on listing after no answer; that is for browsing). Nothing is fetched meanwhile either.
    - One family folder route 25 no longer lists takes its copies when that same check ends accepted (`FamilySync.acceptedNow`), never as the folders are read, and without a notice, as a folder deleted in My files does.
- Kept current by the family folder's feed, never by the own catalogue: `DriveViewModel.refreshKeptFamilies` after a pull that changed something, and once a minute on a quiet feed (a fetch that failed changes nothing in it); `Vault.refreshOffline` for loose files, the folder's job for a folder (`familyFolderStale`: a version or a name that differs).
- It goes in the wipe that forgets the family's keys (`FamilySync.wipe`), whichever vault finds the removal. `data/drive/KeptRemovals.kt` is the one journal (`offline/removals.json`, the account's own; not written while the last account's files there are still owed), for a family and for one folder:
    - Noted before the core forgets the family (taken back when the core keeps it: its guard not stored), whether or not anything is kept yet: a first keep may be on its way. While a note stands, what it covers is listed nowhere and nothing new of it is recorded. A wipe holds its note until the folders' counts moved (`holding`), and no other cleanup finishes it before.
    - A disk that takes no note (a full one) has the bytes moved aside or deleted at once instead; when that fails too, the core keeps the family and the next check tries again.
    - Then the folders' invalidation counts move, and `letGoOfKept` finishes it: the notice, the bytes moved aside (`offline/gone/<note>`) and the records in one step under `FamilyCopies.LOCK`, the bytes deleted outside it, the note last, once they are gone. Every step holds the account's generation and reads the note again, so a late cleanup never takes what was kept after a rejoin.
    - A process that died anywhere in it: the next one's first vault finishes it in the background, without a network (`seedFamilyAreas` runs on the main thread at sign-in).
    - Leave family is noted before its request, so whichever vault hears not-member first says nothing. A refusal clears it, and so does a later accepted check with no leave on its way. That note alone deletes nothing.
    - `TransferQueue.endKeeps` ends this account's jobs of the family only (the `account:` tag, and the generation), found by `kept-family:` and `kept-workspace:`, never an upload's `family:`.
    - A family something is kept from is asked about even with no device record (`listReconciling`, `unsettled`).
- A whole family folder: the row's menu on the family page (`KeepFolderItem`), for every member; Rename and Delete family folder stay a manager's.
- The notice is kept on disk until read (`offline/removed.json`, `Offline.Removed`, `sayRemovedKept`); none when the person left from this phone.
- A refused family's copies still open from On this phone, the viewer and the zip viewer, and may be sent on (`keptStands` admits what is recorded as the family's). Files asks the server first, and without an answer goes by its own rule ([Files that are on this phone](../AGENTS.md#files-that-are-on-this-phone)).
- A move between places forgets the copy recorded at the old one (`forgetMovedKept`); what landed is another item.
- Tests: `FamilyKeepsTest`, `KeepRulesTest`, `ProviderFamiliesTest` (`aFileKeptOnThisPhone…`, `aKeptCopyOlderThan…`, `aFamilyFile…`).

## Walks (key rotation of family folders)

[The rules](../../../docs/families-clients.md#walks) are shared. Code: `data/families/FamilyWalks.kt`.

- Route 25's `rotation` is parsed (`SpaceRotation`, carried on `FamilyArea.rotation`). The reason is `ownReasonToWalk`.
- `FamilySync.walk`: one walk per folder in the process (`FamilyWalkLocks`). A run route 25 no longer names was ended elsewhere.
- `Vault.walkFamilyFolder` runs in `writing {}` with `familyTarget` at entry. Children wait in `deferChildren` until their parent's key is confirmed.
- Parents not open at the target are opened by listing them (`openWalkParent`), or from the change feed, stopped once every row above them, up to one the ledger holds, is in.
- Every send goes through `DriveApi.beforeWrite`'s final gate, after `requireWriteStands`.
- The folder's key lock is `FamilyKeyLocks`; `Vault.newNodeKey` and a move's re-wrap derive keys only outside it.
- Sent rows are forgotten, to be opened again through the ledger.
- `FamiliesModel.startWalks` walks what an accepted sync finds, with the web's backoff (`walkWait`).
- The family page shows the web's KeyChangeNotice words (`KeyChanges`).
- Test: `FamilyWalksTest`. FakeDrive keeps previous keys, `prevKeyEnvelope` and re-keyed origins; `FamilyFixture.replaceKeys` is Sam's member list re-keying the folder (option A).

## Background family work

- `data/FamilyWalkWork.kt`: a periodic WorkManager job (hourly, network) while the account is in a family.
    - Plus a one-time job whenever the app finds a walk due or one stops.
- It uses the app's vault when one serves the session (`LiveVaults`: one ledger and one family turn in the process); else a vault of its own.
- Every wipe of a family is queued in `FamilySync.takeRemovals` (`publishRemovals`), whoever runs it, the background work through the app's vault included.
    - Wipes come from a sync's not-member, route 2's reconciliation, a member check, a join or a leave.
    - So is a wipe that couldn't finish (`FamilyState.Failed.removal`).
    - So is any refusal a sync met (a fork, an unchecked chain, a rollback: everything but accepted and no answer).
- The model shows them as its own sync's would be (`applyRemovals` → `show`), and is told (`onRemovals`), so the screens let go of them too.
- An unfinished wipe on a listed family makes the background pass RETRY.
- A WorkManager stop (its window, the network lost) cancels the worker's coroutine but not the blocking pass.
    - So the pass takes `checkStop` (JobStopped, as the transfer workers' `stoppable`).
    - It checks it between families, walks, batches and feed pages, never with a batch's keys pending.
    - A stopped pass sends nothing more, leaves no folder locked, and answers STOPPED (retried).
- A pass answers RETRY for no answer from route 2 or a family's sync, for one the app can't use (`FamilySync.mayPass`, `FamilyState.Failed.again`), and for a refused list while this phone still keeps a family.
- Jobs are per session: a tag, unique names, and input carrying `FamilyWalkWork.sessionKey` (a digest of account and token).
    - A pass works and stops only while its vault is open and still the session signed in (`current`).
    - Stops cancel only its own session's jobs; a job of an ended session does nothing.
- The jobs are cancelled on sign-out, account wipe, and once route 2 lists no family and this phone keeps none (`FamilySync.unsettled`).
    - A family it still keeps whose not-member never came (no answer, a wipe that couldn't finish) keeps the check scheduled, and the pass answers RETRY.
- To prove it live, advance the clock past the period.
    - WorkManager re-checks a periodic job's own period, so `cmd jobscheduler run -f -n androidx.work.systemjobscheduler com.hushos.app <id>` alone runs nothing.

## Managing members: invite and Let them in

[The rules](../../../docs/families-clients.md#inviting-and-letting-in) are shared. Routes used to manage a family:

| Route  | Use                                            | Where                 |
| ------ | ---------------------------------------------- | --------------------- |
| 7      | Mark the departed left                         | `markDepartedLeft`    |
| 8      | Key seal                                       | `GroupsApi`           |
| 11     | Invite, with roles and the signed statement    | `GroupsApi`           |
| 12, 13 | Open invitations, cancel                       | `GroupsApi`           |
| 16     | Pending, served identity and signed invitation | `GroupsApi`           |
| 17     | Admit                                          | `GroupsApi`           |
| 18     | PATCH, for roles                               | `GroupsApi`           |
| 19     | Remove a member                                | `removeMember`        |
| 20     | Leave                                          | `GroupsApi.leave`     |
| 22     | Grants                                         | `GroupsApi`           |
| 24     | Key replacement                                | `replaceKeys`         |
| 26     | Turn down                                      | `GroupsApi`           |
| 27     | Hold                                           | `removeMember`        |
| 28     | Previous root repair                           | `repairPreviousRoots` |
| 29     | A folder to gather for rotation                | `gather`              |
| 30     | Delete a family folder                         | `deleteFolder`        |

- Invite someone: `FamilySync.invite(summary, email, manages)`. The expiry is `expiresAt` (`INVITATION_SECONDS`). The family is synced first in its turn, since the ledger may hold nothing committed, or not even the account open. A non-manager is the core's `NOT_MANAGER`.
- What the invitation gives, for the dialog: `FamilySync.invitedRoles`. A statement that doesn't verify is logged with `Log.w`, `HushOSFamilies`.
- Let them in: `letIn` in `data/families/FamilyManage.kt`.
    - A changed account is `Changed`, for the account-change notice (`FamilyHost.accountChangedFor`).
    - That person's kept entry goes first (`sendKept(only =)`). Another person's is `Other` and untouched.
    - It returns `Pending` while the entry stays unanswered. It signs anew only after a definite `stale` or a superseded roster, at most three rounds.
    - The invitation is `admitInvitation` (an `AdmitInvitation`), its clock `FamilySync.now`. The group key is opened when the core asks.
    - Holding to the roles shown: `letIn(shown =)`, read back by `stageCall(vet =)` and `stagedRoles`, said as `invitationChanged`. What is shown is written against every kept admission for them, held ones too, before anything is asked (`FamilyOutbox.confirm`); one that gives other roles is dropped once the server says it never landed (`settleWithheld`). Drop it and let them in is held to the roles the dialog showed (`WaitingRow.shown`).
- Route 16 rows whose served identity or invitation doesn't read whole fail the list. Route 3 without a head refuses staging.
- Tests: `FamilyManageTest.aSignedInvitationToManageAdmitsAManagerWithTheFamilysKey`, `anInvitationThatDoesntCheckOutAdmitsAPlainMember`, `anInvitationAdmittedAtItsExpiryAdmitsAPlainMember` (`FamilyFixture.phone(now =)` sets the clock), `anAdmissionGivingOtherRolesThanShownIsNeverSent`, `theClockIsReadWhenTheAdmissionIsStaged`.
- A kept admission for keys the account has since replaced is `OtherKeys`: held, never sent. Let them in offers to drop it (`dropKeptAdmission`).
- Let them in that meets `stale` and finds the person off route 16 is a landing only when the synced member list has them active (`admittedNow`).
    - A list read without them says they aren't waiting any more (another manager turned them down).
    - A sync that didn't read says "Couldn't check {family}. Try again."
- Not now deletes every kept admission of the person first, in the family's turn, and only then sends the decline.
    - A lost answer or a failed delete never leaves one to replay.
- Not-member, from the admit route or any read Let them in or the resume makes, goes through `removedNow` (two-phase, published to the screens).

### Seats and refusal words

- An admission that would need a bought place is refused as 402 `seats`/`full`. `callWords` says the web's seats words, `full` as "Every place in {family} is taken.", with no billing link.
- `callWords` says the web's `refusalCopy` for every code route 17 answers (`pool-full`, `in-family` and the rest of `chainAnswer`, the route's 426/429/413).
    - "Reload and try again" is said as "Try again".
    - Only a code-less answer is the generic retry.
    - `pool-full` drops the web's "or move to a bigger plan": billing is read only on phones.

### Manager screens

- The family page's People shows Invite someone and Waiting to join to a manager (`FamiliesModel.manages`: own entry with `members`), and Invitations under the members, who sent each in its menu.
- The invite, turn-down and cancel dialogs are the model's (`InviteAsk`, `turningDown`, `cancelling`).
- The invite dialog has a Let them manage the family switch row (`InviteAsk.manages`, `inviteManages`), with "They’ll manage the family once they’re in." under it when on.
- Let them in on a waiting row asks once (`LetInAsk`, `askLetIn`/`confirmLetIn`/`dismissLetIn`, `LetInDialog`): "Let {first} in?", "{Name} ({email}) joins {family} and gets the family folders.", plus "{first} will manage the family." only when `invitedRoles` gives `members`. It shows once that check answered (`LetInAsk.roles`). A check that fails (route 6 or the core) shows "HushOS couldn’t check this invitation right now." with Try again (`failed`, `retryLetIn`), and Let them in stays disabled until a check answers. Cancel / Let them in.
- A Let them in that lands says "{first} is in {family}", and ". {first} manages the family." after it when the member list synced after the admission gives them `members` (`letInWords`).
- The invite address lives in the model's `InviteAsk`.
    - Never `rememberSaveable`, which would keep it in the saved-state bundle outside the account wipe.
- A 401 from invite, Not now or Cancel invitation goes to `lostSession`.
- A manager's lists that fail to load keep the rows last read and say why above them, with Try again (`managedErrors`). A 401 goes to `lostSession`.
- Pull to refresh on the family page is `refreshPage`: the families checked, then a manager's lists read again.
    - An accepted invitation changes who waits, not the member list.
- A kept Let them in says "Saved on this device." and its reason in the existing words (no answer, a rate limit, grants still owed), never a promise.
- Not built yet:
    - the automatic Let them in after Continue (the manager presses it again);
    - seats and the join code.

### Notices

- One notice is on screen at a time (`DriveState.notice`), kept by `ui/NoticeQueue.kt`.
- Until-read notices wait their turn and come back after a passing one.
    - So the refusals a resume meets (shown until read, one each) are never replaced unread.
- Cleared on every sign-out.
- Tests: `NoticeQueueTest`; `FamilyManageModelTest`'s host shows notices through the same queue.

## Roles and the organizer handover

[The rules](../../../docs/families-clients.md#roles-and-the-handover) are shared. Here:

- The member-row menu asks through the web's RoleConfirm words (`RoleAsk`, `RoleKind`, `FamiliesModel.askRole`/`confirmRole`, `RoleConfirmDialog`). Check it's {first} is `personalCheck` (their own words when their account changed).
    - Tests: `FamilyRolesTest.managingTheFamilyNeedsNoCheckAndSealsTheKeyToThem`, `theHandoverGivesBillingThenLetsGoOfIt`; `FamilyManageModelTest.managingTheFamilyIsConfirmedOnceAndLandsWithoutACheck`.
- `changeRole` (route 18, PATCH, `roles_body`):
    - Grant seals the key to them.
    - Take carries the succession and seals the new key to every manager who stays.
- `handOver`: billing `To` them, then `StepDown`.

### How a role call runs

- `changeRole` and `handOver` go through `callFor`, which sends that person's kept call first (`sendKept(only = ChainRoute.Member)`).
- The operation is `RoleOperation`, kept in the entry's own file (`FamilyOutbox.Kept.operation`). Another's end goes to `keptEnds`. The billing step that stays pending is `waitsKept`.
- `stale` signs again over the winner. A change that no longer changes anything after a landing or a win is done.
- A sync that got no answer while staging throws (nothing signed, a handover waits) instead of reading as a refusal.
- An ended session's answer to a role change touches nothing of the next session's.
- A role change that doesn't land or fails part way, and a resume that met any handover outcome or failed, read the family again at once.

### The handover record

- [The shared rules](../../../docs/families-clients.md#the-handover-record), kept by `FamilyOutbox.markHandover` in `<user>_<group>.handover`. Billing's call already kept is `billingKept`.
- A handover stopped between its two calls is finished by `finishHandover`.
    - `handed` is told whatever it came to, pending included, before the record goes or is kept.
    - The family page reads the family again on any outcome.
- One that couldn't be staged yet (a change for them still waiting) goes on from its start once that change ends.
- `deleteGroup` takes the record with the family.

### Never two organizers

- A new handover while one to someone else is unfinished settles that one first (its kept calls sent, its last step taken). It is refused while that one still waits.
- While this account and another both hold billing on the synced member list (record or not):
    - the page offers Finish handing over to {first} (`handoverToFinish`, `finishHandingOver`: the last step alone);
    - it hides Make them the organizer;
    - billing to anyone else is refused ("Finish handing over to {first} first").
- That is checked in the staging callback on every freshly synced member list (`callFor(before =)`): a first attempt, a re-sign after `stale`, a resumed handover.
    - The handover's record is then dropped.
    - So is a handover by an account that no longer holds billing there ("{first} is the organizer now").
- The step down is for the person it was handed to only (`stepDown(to)`).
    - On every freshly synced list, a recipient who no longer holds billing (moved to someone else by another device) stops it.
    - This account stays the organizer, and the words say "{first} is the organizer now" (naming who holds it), or "Make someone else the organizer first".

### Testing PATCH

- Unit tests send PATCH through the JVM's HttpURLConnection, which lacks it.
- `FamilyFixture.allowPatch` adds it in the test JVM (`build.gradle.kts` opens java.net for tests only).
- Tests: `FamilyRolesTest`, `FamilyManageModelTest` (the role flow; an overtaken admission said when a later call throws).

## Removing members and deleting family folders

Follows the web's `removal.ts`, `rotations.ts`, `outbox.ts`'s rebuild and `spaces.ts`'s deleteFamilyFolder, over the core's 5b builders. Code: `data/families/FamilyRemoval.kt`.

### `removeMember` (route 19)

1. The removal preview (`remove-preview`) first. `ends-lapsed` plans are confirmed by id.
2. `demoteFirst` takes `members` from them first (the way out of their hold).
3. The hold (route 27) before anything is read, and again before each walk and each gather.
4. Any walk running in a folder is finished (`walk`).
5. Then `removal_body`, with everyone else's new keys taken in on the same list (`takingKeys`).

- A kept removal of them goes first; a second press signs nothing new.
- `left-due` marks the departed left (`takeNewKeys`, route 7) and removes again.
- A list takes in new keys only through `takingKeys`. Whose keys are new, those keys, their signature and the ML-KEM keys come from the one answer of route 6 the call is made from (`stageOver`); route 3's `due.foldIn` only says there is something to do. Somebody missing in that answer, or keys without their signature, is no answer. A person whose removal is kept on this phone is never among them (`RemovalFirst`).
- Kept removals go on with whoever has new keys first (`continueRemovals`).
- Whoever is removed gets no key, so nobody is asked about their new ones (`others`). When a departure waits as well, `removal_body` marks it on the removal's own list: steps 2 and the marking are left out, and the folders' lists of shares don't count as seen.
- Another member's keys no link leads to stop it: `RosterCall.NeedsCheck`.
- No answer about who left or has new keys (`others`) leaves the removal pending, its intent kept. One that leaves out `due.markLeft`, `due.foldIn` or `due.grants`, which every manager is told, or doesn't read, is no answer (`GroupsApi.managersDue`). So is a 200 without this account's identity (`Auth.identity`).
- One that needs somebody's Continue and went on by itself ends with that said: another press can't change it (`CONTINUE_FIRST`).
- On the page of someone who manages no more, a removal that landed is said, or left unsaid where they were let in again (`letGoOfRemovals`).
- A pause by the person being removed offers "Stop managing, then remove", except when a departure and new keys of theirs wait: marking somebody left needs the folders the pause covers.
- `stale` is built over.
- `members-changed` is said as changed.
- Steps (`RemovalStep`) and outcomes (`RemovalEnd`) are the web's.

### Other calls and due work

- `deleteFolder` (route 30, `area_delete_body`).
- `createFolder`: [New family folder](../../../docs/families-clients.md#new-family-folder), its ML-KEM keys from `stageCall`.
- `replaceKeys` (route 24) and `takeNewKeys`, for route 3's due. Route 3's `due` is `GroupDetail.Due`.
- What a pass did is told also where a later step fails (`DuePass`), so the page reads the family again.
- `runDue` runs on a manager's open, after `resumeOutbox`, and after every family check in the foreground that finds `due.markLeft`, `due.rotations` or `due.foldIn` (`newKeysDue`) (`FamiliesModel.finishDue`: a refusal said once a session, and not again within 30 seconds of a landing or a refusal):
    1. a removal kept here of somebody in `due.foldIn` goes on (`continueRemovals`). While it waits, nothing below takes their keys in, nor marks anyone left on a list that would;
    2. `due.markLeft`, and with it the new keys of everyone who stays (`new_keys_body` instead of `mark_left_body`). When that waits for Continue, the pass ends there: the server takes no other member list before it;
    3. `due.foldIn` (`takeNewKeys`): the members whose own signed link leads from the keys the list names to the ones they have, five a call, this account's own first (signed with the keys the list names, from the identity history; what the server serves is opened before it, so a phone that was open when they were replaced takes them too). The same call has the family's key for the managers among them. Keys no link leads to are never taken: whoever has them isn't tried again until the list has another entry for them (`unlinkedKeys`), and the family page says their account changed. Continue there (`letBackIn`) first reads who left, whose removal waits and whether this account still manages the family. Then it makes the keys served now this account's own pin of those who remain, unless it has them already: a lookup that fails holds nobody up whose pin is right. Then it takes everybody waiting back in on one list, with whoever left marked and every folder given new keys. A manager keeps that role only over a checked pin, and the list carries the family's key for them. What is said goes by the list read after it; with no answer to that read, only that it is saved. While somebody waits their row says that their account changed, and They match on the keys they have now takes them back in when nobody else waits;
    4. `due.rotations`;
    5. `repairPreviousRoots` (route 28, `previous_root_repair`, from route 25's root).
- Nothing of due work is staged while the outbox still holds an entry (`DueDone.deferred`).
    - Why: a new roster would overtake a kept removal, which the next resume would drop as superseded.
- A removal meeting `left-due` likewise waits (Pending) while another change is kept.

## Members with version 3 keys

Between an account's upgrade and the member list that names its new keys:

- **What this account signs for the family** counts under the keys the list names, so it is signed with those (`AreaLedger.listed_key_version`, the web's `asListed`). Only an upgrade allows it, which keeps the Ed25519 key. Keys replaced on purpose sign nothing for the family before Continue.
- **Every other change to the family puts the new keys on the list first** (`listNewKeys`), this account's own in the first call, five a call. A removal, a departure and Continue carry them on their own list. An invitation the core refuses to sign lists this account's own keys and is signed again.
- Whoever is owed a folder's key goes on the list in the same call as this account: the server takes no member list while one is owed, and it can be sealed to the listed keys alone. Where only Continue takes their new keys in, no other change is kept (`keepsWaiting`): it says so, and a removal that has to take somebody's managing first ends with it (`CONTINUE_FIRST`).
- **Removing somebody who manages, is owed a folder's key and has new ones** ends with words, since the list that takes their managing can't land before one that takes those keys in. The next check lists them, and the removal goes through; where only Continue takes them in, it says that.
- **More new keys than a call has grants for** (people × folders above 256): the first list takes everyone's and gives every folder a new key, as Continue does. What doesn't fit is filled after it. Where a member no link leads to is owed a folder's key, nothing is signed (`RosterCall.NeedsCheck`).
- **Continue is on the page before a change says to press it** (`lookForUnlinked`): a change can be the first to find a changed account. It is offered for everybody no link leads to (`unlinked_members` in the core), owed a folder's key or not, since Continue takes them all or nobody. `stageOver` looks for them with every call it makes, from the same list and keys, whatever the call comes to; an invitation, a removal and the due work look themselves where they make none.
- **A new folder waits for Continue too** when its key would go to somebody no link leads to, and for their removal when that is confirmed here.
- **Someone whose words were compared stays Verified** along the upgrade their own keys signed, whether the list or this account's record of them has the new keys first (`entry_before_upgrade`, `entry_after_upgrade`). The link doesn't name the ML-KEM key it replaced, so route 6 serves that beside it (`replaced`) with the statement their old keys signed over all four. Without it they aren't shown as checked.

Then the family's own key: with nothing else due and no folder's key change running, the phone of a manager listed with version 3 keys makes the ML-DSA-87 one in a call of its own (route 10, `larger_key_body`). Of two devices one lands; the other reads the family again and makes none.

### Gathering

- `gather` puts route 29's top folder, as a walk maps it (`rotating`), under the next key version. Its shares and links go whole, with their records (`AreaRotation.familyShares`), and `family-shares` is among the documents carried.
- The epoch is drawn after it was read (`Vault.drawFamilyEpoch`, a family write decided at its entry).
- Document kinds come from `folderKinds`, the one answer for staging, rebuilds and rechecks:
    - `tags`, `family-shares` and `add-links`;
    - every kind the call's rotation of that folder already carries;
    - any kind a 409 names. A kind once named is never dropped by a later rebuild or recheck.
- The version of `add-links` this phone keeps is `LinksSeen` (`<user>_<workspace>.links-seen` among the family records), by [the shared rule](../../../docs/families-clients.md#the-folders-links-for-adding-files): read first in `gather`, raised after each `build` of the staging gate and each rebuild, a failed one too.
- Live folders are the committed chain's (`FamilySync.liveAreas`), never route 25's list.
- The rotating builders get `Vault.accountKeyVersion()`, never the identity's.

### Removal screens

- A manager's member menu ends with Remove from family.
    - Disabled, with the web's removeBlocker words, for the only billing holder.
- `RemoveDialog` is one dialog through confirm, the plan's confirm, the steps and the outcome (held, with Stop managing, then remove; changed; pending; failed).
- A family folder row's menu has Delete family folder (`DeleteFolderDialog`, snackbar `“<name>” is deleted`).
- A manager's Folders part has New family folder at its foot (`NewFolderDialog`: Name, Create, as Drive's New folder; snackbar `“<name>” is ready. Everyone in <family> can open it.`). The name is trimmed and checked as a new folder's (`typedName`); a refusal stays on the dialog. Once staged (the outbox holds its entry), anything thrown while sending is said as kept (`FolderEnd.Pending`), never offered as a fresh Create; a kept one another manager's change overtakes is said until read (`sayEnd`, `ChainRoute.Areas`). Sign-out clears the dialog (`reset`).
- The left-due notice (`due.markLeft`, names from route 3's members whatever their state) says the phone is finishing it (`dueRunning`), or will at the next check.

## The family outbox

Code: `data/families/FamilyManage.kt`.

### Files

- `FamilyOutbox`: `noBackupFilesDir/groups/outbox/<user>_<group>_<outboxId>.call`, under `FamilyCopies.LOCK`, wiped with `FamilyRecords.deleteAll`.
- An entry is one file, `<user>_<group>_<outboxId>.call`: a JSON envelope of the core's sealed entry, its recheck marker and its notes.
    - Written beside and moved over in one rename.
    - So no crash leaves a marker or notes describing another version of the call than the one on disk.
    - An older file holding the sealed entry alone reads as that entry, settled, with no notes.
- `<user>_<group>.handover`: the handover record.
- `<user>_<group>.removals`: removal intents.
- `<user>_<group>.unsaid`: words to say about a landed call.
- A wipe takes the family's outbox entries with it (`FamilyOutbox.deleteGroup`, the web's `forgetGroup`).

### No failure reads as absence

- An outbox folder or entry that can't be read throws `OutboxUnreadable`.
    - Never an empty or partial list, so nothing is signed again or skipped.
- A write or delete that doesn't hold throws `OutboxUnsaved`. Both words live in `GuardWords`.
- Only an entry read whole that the core then can't open (Sealed) is lost, with a notice.
    - That is an entry sealed before a master-key change. It is deleted and said lost in the web's `changes-lost` words.

### Sending kept entries (`sendKept`)

- [The shared rules](../../../docs/families-clients.md#sending): the settings pin is `familyPin`, and `outbox_step` decides. No answer is resent up to three times, then kept as `Pending`. Besides the shared answers, `send-grants` posts `grants_body`, and landed, moved or refused drops the entry.
- Owed grants are posted all or none (`sendGrants`). A member whose ML-KEM key route 6 doesn't serve makes it post nothing.
- What a full call left owed is `fillDueGrants`, best effort; a not-member from routes 3, 6 or 22 lets go of the family as every removal does. A manager's `runDue` fills them first at each open (`GroupDetail.Due.grants`). Test: `grantsRouteThreeSaysAreOwedAreFilledAtTheNextOpen`.
- A settings read with no answer or a server error keeps the entry `Pending`. Anything else is thrown, with the entry kept.
- Syncs inside the outbox are `syncRevised`, so whatever they let go of is published too.
- `sendKept` finishes any recheck marker before it sends.
- The resume is lossless: `sendKept` hands every outcome that drops an entry to `told` before deleting it.
- What a call came to is `KeptEnd`, written by `sendKept(saysLater = true)` to `<user>_<group>.ends`. An entry whose end is kept already (a crash before its delete) is finished with that end before anything is sent (`endOf`), never sent again nor said twice.
    - `FamiliesModel.sayCleared` reads them on every family page (a manager demoted since too) and says each once a session (`saidEnds`) in `KeptEnd.notice`'s words (the live resume's `sayEnd` uses the same).
    - Each stays on disk until its notice is closed (`Notice.read` → `dropKeptEnd`; `NoticeQueue.dismiss(id)` reads only the notice the person closed, and a drop that fails leaves it for the next session).
    - An unreadable file is never replaced, and a family's wipe removes it and its `.next`. iOS: `FamilyRecords.UnsaidEnd`.
    - Tests: `FamilyManageTest.aRetiredAdmissionIsStillSaidAfterTheProcessDies`, `aCallWhoseEndWasRecordedIsNeverSentAgain`, `NoticeQueueTest.aNoticeIsReadOnlyWhenItIsClosed`.
    - The model turns a refusal into an until-read notice there.
    - `told` has the route, so the resume says an overtaken call before its entry goes: an admission in the web's `admission-dropped` words, a role change in the web's `stale` words, and a kept removal or deletion as a role change's is.

### Resuming

- `resumeOutbox` sends what a kill or a lock left.
    - The family page runs it before it loads.
    - `FamiliesModel.loadManaged` says each refusal, and re-reads the family after a landing.
- `loadManaged` runs in `familyScope`, never the page's effect. So leaving the page, or a later entry that throws, loses nothing.

### One kept call per family

- [The staging gate](../../../docs/families-clients.md#the-staging-gate) is `stageCall`; `stageAdmit` is it with route 16's identity. It syncs first, checks route 3's head, reads ML-KEM keys, and opens the group key when asked.
- What kept entries come to is queued in `FamilySync.keptEnds`. Unresolved is `Staged.Waiting`: a removal is Pending with its intent kept; anything else is refused with `earlierWaiting`, and `finishHandover` waits too.
- A held admission is retired by `retireOrphan`. One still waiting stays held, dropped from its row (Drop it and let them in).
- Definite answers are never swallowed by a catch:
    - route 16's not-member there is thrown to `notMemberLetsGo` (wiped and published);
    - a sync that let go of the family is `Wiped`;
    - so is not-member in `whoHolds` and in a hold's `members-changed` re-sync;
    - invite, invitations, cancel, pending and Not now let go of the family on not-member (`notMemberWipes`) before throwing it.

### Paired writes across files

Ordered so a crash between them is safe:

- the intent's link before the entry (an intent with no entry is staged anew);
- the intent's retirement before the entry's deletion (the entry left replays to the same end);
- the unsaid words before the entry's deletion (said once: `takeUnsaid` drops repeats).

### Rebuilds and rechecks

- `REBUILD` gathers again and calls `outbox_rebuild` (same roster, keys and self-grants), keeps the new entry under the same id, then sends.
    - `rotating` walks the named run first, only in a folder the call rotates.
    - `epoch-stale`/`root-moved` gather every rotated folder.
    - `document-stale` gathers the named folders and kinds.
    - A removal's hold is placed again first.
- Documents the core carried on empty are read again once, at staging and in every rebuild (the web's refetchReplaced, `finishRecheck`).
- A staged entry carrying emptied documents, and every rebuilt entry, is written with its marker (`FamilyOutbox.put(recheck =)`, `FamilyOutbox.Recheck`: the folders rebuilt and the documents carried on empty).
- `finishRecheck` reads those documents again once, then `FamilyOutbox.settle`s it in one write:
    - the call marked as rebuilt;
    - the rebuilt folders' notes rewritten to what it now carries on empty, per folder (a document a later rebuild read fine loses its note);
    - no marker.
- What still doesn't open is noted in the entry's own file by folder, deleted with it.
- Those words are said once the call lands, whichever open or process sends it (`FamilySync.takeCleared(groupId)`, the model's `sayCleared`).
    - They are kept in `<user>_<group>.unsaid` from the landing until the screens take them.
    - Due work says them before handling a failure.
- `CallEnd.Refused` keeps the server's code and data.

### Removal intents

- A confirmed removal is kept as an intent in `<user>_<group>.removals`, written by `removeKept` before any read or call. It is kept until a definite end: landed, a server's refusal, the person gone, plans changed and asked, the account removed. It holds:
    - whom;
    - the confirmed plan ids;
    - demote first;
    - the membership confirmed, by content and version (`FamilyOutbox.Membership`: the entry's version, roles and keys' commitment).
- The membership is bound two ways:
    - `confirmed`: the entry on the row pressed (`FamilyMember`);
    - `demoted`: the entry its own demotion leaves, written before that demotion is staged.
    - `demoted` has the same keys, the roles without `members`, at the member list version it takes: the version of the list it is staged over, plus one.
    - Never the chain's revision, which a standalone succession moves past it.
- Every entry a removal stages (its demotion, a mark-left, the removal) is linked to its intent before it is written (`stageCall`'s `beforeKept`, `Removal.outboxId`).
- `sendKept`'s `finish` retires the intent with the entry's end when that end is the removal's own:
    - its removal call landed, refused or, outside the removal's own turn (`goesOn`), overtaken;
    - any of its entries refused or lost unopened.
- A step that landed or was overtaken keeps the intent: the removal goes on, bound.
- So does a refusal that only means "not yet" (`removalGoesOn`: `left-due`, `busy`).
    - It ends the call and leaves the continuation to mark the departed left (or wait the moment out) and remove again.
- Plans confirmed after `ends-lapsed` go on with the same removal.
    - `RemovalEnd.EndsLapsed.carried` hands its bindings to the plan's confirmation (`ConfirmPlan.carried`, `removeMember(carried =)`).
    - Only the plan ids are new, so a demotion already made stays its own.
- A pending end of the removal's turn writes the turn's intent again (`RemovalTurn`), since an entry it went on from may have retired it.
- Every read the removal acts on, and the builds over the list they sign, check the binding (`Removal.bound`: an exact match of one of the two).
    - Any other entry ends it as `Moved` while they are still in the family: a role or key change, leaving and being let in again, another manager's account-change continuation at the version the demotion would have taken.
    - `Moved` is said in the web's members-changed words: "{family} changed while you were working on it. Try again."
    - It is `Changed` ("isn’t in {family} any more") only once they are not in the family.
    - The server's `members-changed` is told apart the same way (`membersChanged`).
    - Nothing is staged then.
- An intent without a binding (kept before bindings existed) is never acted on.
- Every failure that may pass is Pending and keeps the intent:
    - a sync or hold with no answer, or the server's "for now";
    - `Staged.Refused(retry)`, a demotion's `RoleEnd.Refused(retry)` or `RoleEnd.Waiting`;
    - a stale mark-left;
    - a thrown failure that is `FamilySync.mayPass`, or any while a call of the removal is still in the outbox (`unresolved`).
- Every pending end says "This isn’t finished. HushOS carries on the next time you open {family}."
- Any other failure is said as it is and drops the intent: after "Try again" only a new press removes anyone.
    - A fork, a family that couldn't be checked, or one that kept changing (`RemovalTurn.unsure`), and a lost session, do so only for a press (`pressed`). One going on by itself was said to be kept, and stays.
- A kept removal found landed is never said from that alone: the family is read, and someone let in again since is removed only by a press on their entry as it is now.
- `resumeOutbox` continues it once nothing is kept (`continueRemovals`, `continued`). The model reads the family again after any continued end.

### Removal tests

- `FamilyRemovalTest` (each case mutation-checked):
    - every live folder rotated and granted only to those who stay, the folder opening at its new key;
    - the hold before any read and again before the gather;
    - a held manager sends nothing and names only route 3's holder;
    - a lapsed plan asked first;
    - an unanswered removal kept and resent, never re-signed, across a relaunch too;
    - `epoch-stale` and `document-stale` rebuilt under the same roster and keys;
    - `left-due` finished on the phone, then the removal;
    - `due.markLeft` and `due.rotations` done at the next open;
    - a deletion is one tombstone;
    - due work waits while a removal is kept, and a removal's mark-left while another change is;
    - a document that stops opening in a rebuild is read again and said when the call lands after a relaunch;
    - a kept removal holds every new call back and goes first after a relaunch;
    - an entry with emptied documents is never sent before its recheck, after a relaunch;
    - a removal stopped by a departure goes on after a relaunch;
    - a first removal whose sync gets no answer is kept before anything is asked, and removed after a relaunch;
    - a demotion that keeps changing keeps the removal;
    - a note goes when a later rebuild reads the document, after a relaunch.
- `FamilyRemovalModelTest`: a session reset drops the removal and deletion dialogs.
- `FamilyManageTest.aRetiredAdmissionIsStillSaidAfterTheProcessDies`.
- The admission tests follow the one-kept-call gate: `anUnresolvedKeptAdmissionHoldsNewCallsBack`, `anotherPersonsKeptRoleChangeGoesFirst`.
    - The two model tests of two kept calls set one aside to build an earlier version's outbox.
- `FamilyFixture` applies 5b calls as the server does: rotation checks, the root re-keyed with its previous key, Maya's grant and self-grant, documents.
- Not tested:
    - the `rotating` rebuild (needs a walk served mid-call);
    - the repair (needs an own previous key from a Drive rotation's commit);
    - shares or links on a family root.
- Managing tests: `FamilyManageTest` (FakeDrive's admit route applies the body over `FamilyFixture`'s chain, or answers as scripted; `FakeDrive.failSettingsReads`; `FakeDrive.another` for a second newcomer) and `ui/FamilyManageModelTest` (refresh, resume notices).

## Families in the Files app

Code: `files/ProviderFamilies.kt`.

### Roots and document ids

- One root per family, `family:<groupId>`, titled the family's name.
- Document ids: `family:<group>` (its folders) and `family:<group>:<workspace>:<node>`.
- Recent stays personal: no `FLAG_SUPPORTS_RECENTS` on family roots, as the web.
- The provider's vault fills its own ledger with its own `FamilySync(sweeps = false, tellsFiles = false)`, made with the vault under `vaultLock`.
- A root is a family that sync accepted. It holds only the folders route 25 proved and the ledger opened (`FamilyArea.openable`).
- These keep the root they had, read only, until a sync accepts the family again (`FamilyRoot.readOnly`: no create flag, direct writes refused):
    - a sync that got no answer;
    - a family route 2 leaves out without a confirmed not-member;
    - a family list that got no answer.
- Anything else drops the root.
- Each root's folders carry the revocation count read before the sync accepted them (`FamilyRoot.Folder.epoch`).
    - A load that gets no answer keeps a cached root only while that count holds.
    - Every family request refuses a folder whose count moved, until a load accepts it again.
- Files is told when a root's title or its create capability changes.

### Loading the roots

- Loads run off the binder thread (`familyLoads`).
- A load is due when none was made, after 5 min (30 s after a failure), or when `FamilyRootsSignal` or a shown folder's revocation count moved.
- Any other vault's sync moves `FamilyRootsSignal`, and notifies the roots URI, when it accepts a family for the first time or publishes a removal (join, leave, removal, fork, refusal).
    - The provider's own sync never moves it, so there is no loop.
- A load tells Files of changed roots, and of each family whose folders changed (`family:<group>` children).
- Every family request first `require`s the root, loading again whenever the roots are due (the signal moved, or past their expiry).
    - So a family left in the app is refused before anything is read or written.
    - And a document Files reopens directly sees a read-only root turn writable once the family answers.
    - A family let go of on this phone is asked about at the next request. Only a load that accepts it opens it: without an answer it stays refused (`Snapshot.letGo`), and nothing kept of it opens by that load's silence.
    - A family the last load has no root of, because the list was refused or something got no answer, is asked about again, unless the server has only just said nothing (`Silence`): that alone is no answer (`NobodyAnswered`), and never “not in the family”.
- Refreshing a family's own listing (`family:<group>`) loads the families again (`ProviderFamilies.reload`).
    - A family-root refresh loads in the background with a bounded wait.
- The provider's own load runs `endFamily` when it confirms a removal, so no save's plaintext outlives the family.

### Rows, listings and trees

- Rows come only through `Vault.item(ws, id)` (the ledger's).
- A node this process doesn't hold (a restart, a tree URI Files kept) is found by listing, through the ledger, the folder that the parents index, or else the workspace's change feed, puts it in (`held`).
- Tree membership (`isChild`) walks up, confirming each place with the server now (`fresh`).
    - The folder last seen is listed again, and kept only if it still holds the node; else where the feed puts it. No answer refuses.
    - So a persisted tree reopens its children and refuses anything outside it, a file another device moved out included.
- A reopen whose file another device moved is found where the feed puts it before it is called missing (`relistUnlessGone`, in reads, edits and tree checks).
    - Also when the folder it was last seen in is gone or in the trash.
- Every family listing (`relist`) forgets the rows the folder no longer holds.
- Listings always come from the server: `refresh` answers false, so Files reloads.
- Notification URIs use the plain node id, so `Vault.foldersChanged` reaches them.
- Family folders have no feed. Each poll lists again the folders Files listed within the poll window, and tells those whose children changed (`refreshShown`).
    - The poll's signature includes pending saves.
- A family poll that hears a folder is gone or in the trash (not a failure to answer) forgets its rows and tells Files: the folder's listing and the one above it.
- Family listings show a pending save's size and date.

### Reads and edits

- Reads go to the copy kept on this phone when it is the current version, else to `opened/family/<ws>/files/<node>/<version>`.
    - Each download goes into its own `incoming/<random>` in the folder's copies, and is kept under the copies lock.
- Edits go to `edits/family/<ws>/<node>/<random>` (`FamilyCopies.edits`).
    - They are somebody's unsent work: only the family's end deletes them (`FamilySync.end`), never a forget or a sweep, which take the read copies.
- Writes (create, rename, move within the folder, Move to Trash) are the vault's family write path.
- A read or an edit that keeps the contents lists the file's folder again first (`current`).
    - So a version the queue landed from another vault is the one read and built on.
    - An edit refuses when that can't be checked.
- A family read after a landing never falls back to the row held.
- Every open of the file, `r` included, reads the pending save while there is one (`pendingRead`, a copy under the family's copies).
    - The pending read writes only under the wipe's lock for the vault's account, after the copies lock.

### Revocation counts

- Every family plaintext the provider writes reads the folder's invalidation count before its access check, and checks it again with the session under `FamilyCopies.LOCK` before writing.
    - That covers a read's download, a pending read's copy, and an edit.
    - `afterAccessChecked` is the tests' hook between the two.
- A save goes by its edit instead: it is kept while the edit is there, whether or not the folder was let go of since the open.
- That count is the revocation count: removal, refusal, fork, a family no longer accepted, the session's end.
- The allowlist sweep of read copies moves only the copies count (`FamilySessionState.copyEpochs`).
    - It stops a download into a swept folder, and nothing else.

### Family saves

- A closed edit becomes the file's pending save in the close callback itself (`ProviderFamilies.save`).
    - It uses `WriteBacks`, shared with the personal path: one slot per file holding only the newest save, one job per slot with its `Family`.
- The close asks nothing of the network.
    - Whatever blocks a write only for now (no answer, a guard owed, keys being checked) is the job's to wait out.
    - A family that ended first deleted its edits, leaving nothing to save. The rename at the close is outside the copies lock, which it may have to wait under for another file's copy: that end is over only once the folder itself is gone, so a renamed edit keeps it open.
    - An edit such an end couldn't delete yet is never published, by the close or by a Retry (`FamilyRecords.ending`).
- A family save copies and syncs its generation outside the copies lock, as `.bin.staged`/`.json.staged`.
    - No look publishes or removes those.
    - It then looks for the edit again and publishes under the lock. If the family ended meanwhile, the copy goes.
- A family save tells the folder's plain node id (what its listing watches).
- The job opens the family in its own vault and finds the file by workspace and node where it is now (`FamilyUploads`).
    - Listed afresh on every look of a key-change wait.
    - The folder this vault last saw it in, else the folder it was queued from, else where the feed puts it.
    - A folder gone or in the trash holds nothing, never a failure to answer.
- It keeps the reservation on the ledger, waits out key changes, and is retried until it lands.
- A removal ends it and its slot (`endFamily`).
- A family save that can't be kept in its slot keeps its edit with a retry row (`ProviderFamilies.EditKept`).
    - Its Retry keeps the save under `FamilyCopies.LOCK`, while the edit is still there. Gone with its family, the row says not in family.

### Proving it live

- Live-proved with a small SAF client (`ACTION_OPEN_DOCUMENT`, read or write `wt`): the release Play image has no root and no editor.
- Tests: `ProviderFamiliesTest`: the real provider under Robolectric; a slot's job run through `UploadWorker` with its slot request, under the waiting job's id.

## Plan on the family page

- `ui/families/FamilyPlan.kt`, `data/families/FamilyPlan.kt`, `GET /api/billing/groups/:id`.
- The page's Plan and storage: what is free (this account's own allowance, uploads in flight taken off), who stores how much, the plan's tier with the pool's size, places, Paid by (only as the server names the payer), and "Billing is managed on the web." Each person's storage shows only as the server sent it, never 0 for a figure it left out. What is free comes from the same round as the plan, and is said only with a used figure. Each person's use, and who pays, also go with this account's role (`roles` of the list and of the member list), not with the next answer. Only the newest question's answer counts (`planReads`).
- No such part once the server said billing is off, or that there is no pool, no plan and none that lapsed; while it is read or couldn't be, the part says so.
- Test: `FamilyPlanTest`, including a source scan: no family or account screen links to billing.

## Save to HushOS into a family folder

Code: `data/transfers/SaveTargets.kt`, `ui/drive/SaveToHushOS.kt` (iOS's SaveTargets). Test: `SaveTargetsTest`.

- The picker lists Files' own folders, then each family this account is an accepted member of, under its name.
    - Only the folders this phone may write in: `openable` and `WRITABLE`, never the trash.
    - A family folder walks within its family's workspace.
- Every family call is the sheet's own sync (`Vault.jobFamilies`, no sweep of the app's copies).
- It runs only while the session it began in is still the one signed in (`SaveTargets.stands`, `SessionEnded`).
    - An account switched or signed out mid-sheet lists and queues nothing, in either drive.
- Before anything is queued into a family folder, the family is checked again (`SaveTargets.open`):
    - listed, synced accepted, the area writable;
    - its workspace the family's;
    - the folder there out of the trash.
- A removal, refusal or folder gone stops it in the family's words, with nothing queued. A removed family isn't offered again.
- The upload is TransferQueue's family upload (`TransferQueue.upload(family =)`); the job opens the family again before it seals.
    - So quota and pool errors are the queue's own lines.
- The last folder keeps its family (`Places.Folder.groupId`/`workspaceId`: both or neither; half is none).
    - It is checked again before it is offered.
- The launcher shortcuts keep to your own drive.
- A family folder isn't saved into offline: it can't be checked.

## Family tests

- `FamilySyncTest`, `FamilyGuardTest`, `FamilyJoinTest`, `FamilyCheckTest` run against `FakeDrive` with `FamilyFixture`.
    - `FamilyFixture` has rosters the core signs, and the group routes as `extraRoutes`.
- Also `FamilyFoldersTest`, `AppLinksTest`, `FamilyWritesTest`, `FamilyLeaveTest`, `FamilyWalksTest`, `FamilyManageTest`, `FamilyRolesTest`, `FamilyRemovalTest`, `ProviderFamiliesTest`, `FamilyPlanTest`, `SaveTargetsTest`, `FamilyKeepsTest`.
