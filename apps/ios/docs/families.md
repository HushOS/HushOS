# Families on iOS

Read this before changing `Families/` in HushOSKit, `App/Families/`, `Files/FamilyFileProvider.swift` or `Vault+Families.swift`, or anything else that reads or writes a family folder. The Mac runs the same code. The rest is in [AGENTS.md](../AGENTS.md). What it shares with the other clients is in [docs/families-clients.md](../../../docs/families-clients.md): read that first.

Plan: `docs/groups-mobile-plan.md` (groups 1d). The web's counterparts are named in each item.

## Routes and records

- `GroupsAPI.swift` reads routes 2, 3, 5, 6 and 25 with the session cookie (`DriveAPI.apiRequest`/`send`).
- Family ids go into paths and file names only as lowercase UUIDs (`FamilyRecords.valid`).
- A refusal is `GroupsAPIError` (status, code, words). Status 0 is no answer.
- Only 404 `not-member` wipes a family.

## Family sync

`FamilySync` is an actor, one per session per process (`FamilySync.shared(for: vault)`), one family at a time. It is the web's `sync.ts` + `pins.ts` over the core's `AreaLedger` (`Vault.areaLedger`).

1. `prepareLedger` opens the account and the personal workspace.
2. The settings are read first.
    - Every `loadSettings` hands the served settings key and document envelopes to the ledger (`useForFamilies` → `use_settings_envelope`).
    - The ledger opens them under the account root and takes the family and contact pins from what it opened. No app-built pin reaches the core.
3. `accept_served` with the device record.
    - `FetchFromVersionOne`: called again with the same record.
    - `Overtaken`: read again up to three times, then `served_race_message`.
    - `RecordUnreadable`: deleted and accepted again against the settings pin.
4. The record is written before route 25's folders are opened in the ledger.
    - `FamilyRecords`, `local/groups/<user>_<group>.json`, made with `Unbacked.folder`.
    - One compare under the folder's `flock`, never over a later roster version.
5. Route 25's folders are opened in the ledger (`open_family_area`).
    - This account's self-grant when current, else the area grant; the holder identity is opened by the ledger.
    - A self-grant it wraps is stored with route 23 (`GroupsAPI.putSelfGrant`); refusals other than not-member are ignored.
    - A grant or granter key that doesn't decode is passed as none, so a self-grant still opens.
    - No answer while reading the identity history fails the sync without forgetting anything.
6. Each top folder is listed through the ledger (`Vault.openListed`).
7. The settings pin is settled.
    - `merge_pin` with the acceptance's pin and the ledger's `pinArea`s only.
    - Compare and set in `saveGroupPin`, accepting again when the stored pin is ahead, conflicts or another device saved. Four tries.

## Self-grants

- Self-grants (route 23) are opened and stored through the ledger (Core 6).
- A folder whose granter's identity is gone opens once this phone (or the web) stored a self-grant at the current key.
- No key of a family folder crosses the FFI. `area_grant_open` and `open_area` are no longer exported.

## Family folders

- A folder is a family's only when route 25 lists it under the family and its id is derived under it (`checkId`).
- It is then a family folder for the session, whatever later syncs say (`Vault.familyWorkspaces`, `FamilySync.familyAreas`, `DriveStore.familyAreaGroups`).
- The personal workspace never is.
- Nodes there open only through `open_listed_node`.
- After a refusal or a fork, the core holds the family's keys back until the next acceptance.
    - `open_listed_node` refuses with "Check the family’s member list first."
    - `FamilyWords` says that as "Open the family again, then try again."
- Not-member, fork, a refusal, unchecked and waiting forget what was opened (`forgetWorkspaces`: keys, rows, ids in `files-parents.json`).
- `DriveStore.clearFamily` drops lists, names, thumbnails, marks and `tmp/opened/<id>`.
- No answer (`FamilySync.transient`, [the shared list](../../../docs/families-clients.md#answers-from-the-server)) leaves things as they were.
    - `FamilyState.failed` carries its cause (`FamilySync.FailureCause`, set by `FamilySync.cause(of:)` where the error arose). `FamilyState.unanswered` and `FamilyReleases.letsGo` read it. Nothing compares the words.
    - A state that let go stays through a later look without an answer (`FamilyReleases.staysClosed`).
    - The account's settings, identity and links are read by `Auth.onTheWay`, which keeps a busy server's status.
- A family folder whose own listing HushOS refuses loses its rows, and says so in their place; nothing else of the family goes with it. It stays so through no answer, until a listing comes (`RefusedFolders`). A file or an editor open from it stays, as over any folder that isn't listed: only its family's end, or a listing without it, closes it. The listing is asked `worded` (`DriveAPI.children`): any 4xx with a code and words is HushOS's. `certain` knows fewer codes, for what a kept copy goes by. Test: `aFoldersListingWithoutAnAnswerIsNoRefusal`.
- A families' list that didn't come is judged by `FamilyListFailure` (`Account/SessionGate.swift`), and `DriveStore.listFailed` closes what it says. `FamilyStanding.listRefusal` keeps that the list was refused, whoever asked, and has the screens close what is open once for each (`refusal(after:)`, `DriveStore.closeRefusedFamilies`): `refreshFamily` then asks for the list instead, and `show` drops what a check that was out found. Test: `aRefusedListClosesWhatIsShownAndAGoodOneOpensIt`.
    - Of two lists, the one asked for later says what is so: whatever an earlier one ends with after it, a list, a refusal or nothing, is answered with that (`NewestList.since`). A family asked about while it is closed and a check of it is still out is checked again as that ends, by the list as it is then (`FamilyChecks`). Tests: `anEarlierListRefusedLateClosesNothing`, `aFamilyClosedDuringItsCheckIsCheckedAgain`.
    - Whether a family may be written to is `FamilyStanding`'s to say, one for the vault: its last check that ended accepted began after the last refusal of the list, and none stands. An editor's save asks it (`lastCheckAccepted`), and so does `Vault.finalGate` for every write (`waits`, also before its first check ended), which then is `GuardError.late`. Nothing keeps that answer. A list that comes opens nothing by itself: a family is `due` a check, which the live sync asks for at its next look and a queued upload for itself (`ensureOpen`, which waits while the list is refused). The Files extension is a process of its own, with its own list and checks. Test: `aWriteGoesAgainOnceTheFamilyWasCheckedSinceTheRefusal`.
- A family folder row the server serves differently from what this process opened is opened through the ledger again (`Vault.open`), so a walk's re-key reaches the ledger's lineage.
- New family folder ([the rules](../../../docs/families-clients.md#new-family-folder)): `FamilySync.createFolder` in `Families/FamilyFolders.swift`. A manager's button in the bar, at Folders, opens `NewFamilyFolderSheet`, laid out as Drive's New folder prompt (title in the bar, Cancel and Create beside it) but kept open, Create a spinner, while the call is signed and sent. The name is trimmed in the app and checked by the core (`checkName`) before anything is read. Once staged, a failure is `.pending`; a kept one another manager's change overtakes is `FamilyRecords.UnsaidEnd` kind `areas` (`ManageWords.folderNotMade`).
- Delete family folder is `FamilySync.deleteFolder`, and Replace keys `FamilySync.replaceKeys`. Remove from family is [below](#remove-from-family), and so is marking someone who left: [What someone's leaving leaves due](#what-someones-leaving-leaves-due).

## Writes in family folders

- Writes go through the ledger. `Vault.familyTarget` (`require_writable`) gates:
    - `createFolder`, `rename`, `move` within the folder, `copy` within the folder, `trash`;
    - `restore` back in place, or under the family folder's own top folder while the item's folder is in the Trash (`top`, the root its family's check names, listed afresh; the ledger wraps the key);
    - `purge` (Delete forever), of exactly the row given, in its own workspace: a family's or this account's, never a share's;
    - upload begin and completion.
- A folder route 25 named that the ledger doesn't hold is `FamilyWriteError.notOpen`, never the personal key path.
- Keys:
    - new keys from `new_node_key` (forgotten with `forget_node_key` when the server refuses);
    - the key of a file that came through a link from `unheld_node_key`: the ledger gets it from the published row (`takeIn`);
    - keys a write seals under from `writable_node_key` at the epoch opened;
    - re-wraps from `rewrap_node`.
- A write's answer isn't opened or kept once its folder was let go of since the write began, though the ledger may still hold the folder's keys.
    - `writeStands` compares this vault's own count and the mirror's, which every process moves (`FolderStanding`).
    - Where the phone has a place for the mirror, only its file's count says so (`diskMirror`). One that can't be read at either look keeps nothing; the write itself landed.
    - `adopt` asks it, and so does `openByLedger`, the only way into the ledger. A family's own check opens the top folder outside the write (`openListed`).
- The form of a record signed again, a copy out of the folder included, is `FamilySync.prior`.
- FamilySync registers itself as the vault's weak `familyJudge` on every sync.
- Report, `rotate` and this account's own keep path (`keepDownloaded`, `planKeep`) still call `refuseFamilyWrite` (`FamilyWriteError.unavailable`, "This isn’t available in family folders."); a family's file is kept through `FamilyKeeps`. Share and links go through the family's Sharing setting (below).
- Versions: listed, previewed and sent as anywhere; restoring and deleting an earlier one go through `familyTarget` (`Vault.restoreVersion`, `Vault.discardVersion`). Earlier versions are judged by the family (`FamilySync.verdicts(of:in:groupId:)`, `DriveStore.judgeFamilyVersions`), never by this person's own contacts; `FamilyVersionBook` keeps each verdict for the exact records judged, drops only the moved family's on a sync and judges its open lists again. Tests: `FamilyVersionBookTests`.
- Copy stays within its place: never between one's own files and a family folder, or two families (`FolderCapabilities.copyCrosses`, checked by paste and by `Vault.copyAcross`); Move crosses.
- Any other write that meets a key change says "HushOS is finishing a key change for this folder. Try again in a moment." (`FamilyWords.core`).
- [A move across](../../../docs/families-clients.md#writes-and-moves), either way, is `Vault.relocate` (`movesAcross`); a source that changed is `Vault.movedMeanwhile`.
- Into or out of someone's share nothing moves across drives (`Vault.mayMove`, `shareMoveRefused`): the server refuses `moveOf` there, so Copy is the route. Within one share a move is a plain move.
- The server's in-workspace move and copy are used only within one workspace.
- The move picker reaches writable family folders from Files' top level, and Files from a family folder. It offers a share only to items already in it, and never leaves a share for Files: from a folder found unavailable it goes up the crumbs, then to the share's top folder, and stays on that one said unavailable (`MoveRecovery`; tests: `MoveRecoveryTests`).

## Family uploads

- Uploads into a family folder go through the background queue with `Record.family` (group and workspace).
- Every decision is HushOSKit's `FamilyUploads` (`seal`, `finish`, `discard` over a `FamilyUpload` record, returning a `FamilyUploadStep`).
- BackgroundTransfers only applies the step (`apply`) and runs URLSession. Keep new recovery logic in the kit, where `FamilyQueueTests` can reach it.
- `seal` runs off the pump: `FamilySync.ensureOpen`, the folder listed in its own workspace, then `Vault.sealUpload(waiting:)`.
- Two seal at a time.
- A list that leaves the family out ends no upload: `FamilySync.listedNow` asks for that family alone, and only the server's not-member is `notInFamily`, which removes the file. Still served, no answer, or a refused list waits; any other refusal fails the row, whose Retry has the file. The share sheet's `SaveTargets.open` goes by the same. The question and what follows from it are one turn of the family's, so an answer from before a check accepted it ends nothing after.
- An upload that got no answer is left out of the pump for half a minute (`RetryPauses`); the others go on, and coming back to the app or a Retry ends the wait.

### Key-change wait

- One wait (`KeyChangeWait`) covers:
    - the ledger's KEY_CHANGE_PENDING and "older workspace key";
    - the server's 409 `rotating` (`DriveAPIError.rotating`);
    - a 409 `stale` after a wait (`DriveAPIError.stale`).
- After each pause (5 s doubling to a minute) the folder is listed again and the upload sealed afresh.
- The family is checked again between pauses (`familyJudge.recheck`, sharing a check already running).
- The row says "Finishing a key change…" (`Record.keyChangeSince`, kept across launches).
- It gives up after 30 minutes with the web's words.

### Completion

- The plaintext stays in the queue until the upload lands, as every upload's does. One the server closed before that is sealed again from it (`UploadSetback`).
- A completion refused by a key change reached mid-flight aborts, deletes the `part-N` files and seals afresh from `content` (`FamilyUploads.finish`, which also opens the family after a background launch). Such refusals:
    - 409 `conflict` with `data.conflicted` (`DriveAPIError.conflicted`);
    - a late `rotating`/`stale`;
    - KEY_CHANGE_PENDING.
- `UploadLanded` lands, never fails. Cases:
    - a completed upload whose row doesn't open in this process;
    - a new version whose name record was refused after it went live (`published`): the queue keeps the record, and `Vault.repairLanded` signs the name again on later passes.
- Once `completeUpload` returns, no error after it may fail, abort or re-seal the upload.
- A replacement's name is re-signed only while `SealedUpload.landing` (its version id and the metadata version it replaced) still holds. A repeated completion is answered with the node as it is now, which may carry another member's rename or newer version.
- Callers of the foreground `Vault.upload` treat `UploadLanded` as done.
- An API 403 with `code: held` is `DriveAPIError.held` (a group manager's pause: nothing ended); any other 403 with a `code` is `DriveAPIError.forbidden`. Both final, never retried. The save path's clean-up keeps its row on held (`SaveItemFate.held`, `AbortFate.held`), never taken for lost access. Only the store's 403 (an expired part address) is retried.
- Part tasks are described `<record>|<piece>|<server upload id>`. A callback naming another upload than the record's is dropped.
- A sync that wipes a family calls `BackgroundTransfers.endFamily`, which fails its queued uploads, removes their plaintext (that of failed ones kept for a Retry too), and takes its queued keeps off the list. The app's reconciling asks about the queue's families too (`StillHere.asks`), since the share sheet may have found the end first.

## Kept files of a family

Files: `Drive/OfflineFamilies.swift` (the records), `Families/FamilyKeeps.swift` (the feed, the queue's decisions).

- A kept file and folder record the family (`Entry.groupId`, `KeptFolder.groupId`; none on older records). The bytes are sealed in the family's own folder, `kept/family/<family>/<workspace>/<node>/<version>/` (`KeptPlace`), or still readable under `offline/family/` with the same ids until they are sealed. A share's or own lookup never finds them, nor a family's lookup a share's (`Offline.localCopy(of:family:)`).
- They come down only through the family:
    - the background queue's record carries `family` and `keepMark`; `FamilyKeeps.plan` and `finish` call `FamilySync.ensureOpen` and take the row from the folder's own feed;
    - the copy is written sealed into the family's own folder, only while its mark stands, so a removal takes it wherever it was stopped, then moved into place and recorded in one step (`rememberFamily`), only while it is still in the kept folder it was to come with and that folder is kept;
    - no answer, a refusal or a key change is `.wait`: the family's whole turn stops, and it is looked at again after 30 s doubling to ten minutes, or once the family is accepted on screen (`BackgroundTransfers.familyAccepted`). Never another path, never a deletion.
- Only two things delete a kept copy for the person:
    - the wipe after the server's not-member for the family (`FamilySync.wipe`). A missing device record or a route 2 summary is none: the server is asked (`reconcile` asks about `Offline.keptFamilies()` too);
    - an answer about the thing itself while the family's **latest** check ended accepted (`FamilySync.lastCheckAccepted`). A check with no answer, or a families list that didn’t load, takes that back, though what is open stays open (`acceptedFamilies`).
- So `followKept` (after `indexFamilies`) deletes on an opened trashed row, a tombstone, or the server's own 404 for that node, given again once the family folder was served (`settledStanding`), the last only after the family was checked once more.
    - A row that didn't open, trashed or not, and one a refill left out (`Vault.omittedRows`), are no answer.
    - A folder route 25 leaves out is noted during the check (`unlisted`) and goes only once that check ends accepted (`endedAccepted`), silently.
- One journal for a family's removal and a folder's (`Offline.Going` in `state/offline-families.json`):
    - `begin` writes it before the core forgets the family and before any file goes. Without the lock or the disk it throws, and the family isn't let go of yet. A core that refuses takes it back (`withdraw`).
    - From then on what it names is on no list, no copy of it is recorded, and its mark has moved. A copy on its way and an open zip (`Offline.Hold`) carry the mark they began under, so both stop in any process. A zip takes its mark and opens its file in one hold of the lock (`Offline.opening`), and not while a removal is pending. A Quick Look preview closes when its kept entry goes (`OnThisPhoneView.show`).
    - `finishRemovals` deletes bytes, then records, and strikes the line out only once neither is left. Run by the wipe, at every start and at every look, without the network.
    - Bound to the account (`Going.owner`) and to the session signed in on the phone now, asked under the lock (`Offline.acting`): the Files extension's late answer for the last account takes nothing of the next one's.
- Not deleted by a refusal, a fork, no answer, or a proof: `Vault.forgetWorkspaces` takes only what was kept as a share's, and so does `Offline.forgetUnshared`. A zip kept as a family's opens through a refusal (`ArchiveSessions.Scope.kept`).
- The notice is written by whichever process wiped (`Offline.Removal`) and said once when HushOS is in front (`DriveStore.sayFamilyRemovals`). Leaving from this phone says it in the confirmation instead: the leave is noted before it is sent (`Offline.leaving`), and taken back by a refusal or by the next accepted check.
- A move between My files and a family folder makes a new item, so the copy of the old one goes (`DriveStore.dropKeptCopy`).
- Tests: `FamilyKeepTests`, with the kept files in a folder of the test's own (`Offline.$home`).

## Family screens

- `App/Families/Families.swift`.
- A family has one page, `FamilyPage`, in four parts (`FamilyPage.Part`): Folders, People, Sharing, and Plan and storage (gone only once the server said there is nothing in it, `FamilyPlanShown`). Files' top row opens it at its folders (`FamilyPlaceRow`, above this person's own folders), the family's row in Settings at its people. Both are hidden on a server without families; with none, Settings' row says where one is made. A pass within a minute is reused; pull to refresh always checks.
    - Pushed by value (`FamilyRoute`), the destinations declared at the stack's root in `BrowseView` and `SettingsView` (`familyDestinations`). `DriveStore.familyToOpen` names the part to open: `.folders` goes to Files (a join), `.people` to Settings (a "waiting to join" notice). A page already open goes to its people when that notice's dialog opens (`letInOpening`).
    - The page can be up in both tabs at once. The dialogs' state is the store's, so a page presents them only while it is the one seen (`FamilyPage.shown`).
    - A leave (`LeftFamily`) takes both tabs' stacks back to their own page: the family's pages see it, and `BrowseView` itself for a family folder a link opened (Info's Folder), which has no family page under it.
    - The count on Files' row is who waits to be let in (`waitingInFamily`), read once a minute while Files' top is on screen (`countWaiting`), a manager's only.
    - The bar holds the part's way to add for a manager (New family folder, Invite someone) and the page's menu: Rename family, Technical details, Leave family.
- Every part shows the family's check above it:
    - the hard warning with Technical details;
    - Couldn't check with Try again;
    - not in it any more;
    - the join screen while waiting or unchecked;
    - previous keys;
    - folders the member list names that aren't its own.
- Folders: the family folders, and for a manager who waits to join, which leads to People.
- People: who waits, Members (roles from the accepted list, names from route 3, the organizer first as on the web), Invitations. A row says Verified, "Account changed", or "Couldn’t check" when the checks couldn't be read here; "Not verified" is in the row's menu.
- Sharing (`FamilySharingSections`): who can share outside the family, and for a manager what is, with End.
- Plan and storage (`FamilyPlanSections`): `FamilyPlan` and `FamilyPlanLines` in HushOSKit, `GET /api/billing/groups/:id` with this account's own allowance for what is free; read again after every finished check (`readFamilyPlan`). Each person's storage shows only as the server sent it, never 0 for a figure it left out. What is free comes from the same round as the plan, and is said only with a used figure. Each person's use, and who pays, also go with this account's role (`roles` of the list and of the member list), not with the next answer. No price, link or button, and not a word about where plans are bought (App Review 3.1.1). Tests: `FamilyPlanTests`, including a source scan that no family or account screen links to billing.
- Each folder is a `FolderView`, read only (no Add, Select, paste bar) unless this device may write there.
- What the folder screen offers for an item or a folder is `FolderCapabilities` (HushOSKit, docs/folder-capabilities.md) of `DriveStore.place(of:)`/`place(ofFolder:)` (`App/Drive/FolderPlaces.swift`); no screen gates an action by its own check. Tests: `FolderCapabilitiesTests`.
- The lists outside the folder screen read the same: Home and Search through `NodeMenu`/`nodeActions` (a family file there offers what its folder does, written through the vault's `familyTarget`), the Trash's Restore and Delete forever by `restore` (below), and Shared's rows by `ListCapabilities(place, top: true)` (an editor's top item is renamed, coloured and has its versions; never moved, copied or trashed from there). Renaming or colouring a share's top refreshes Shared, not its owner's folder (`DriveStore.isShareTop`).
- A family folder is writable while `DriveStore.familyWritable` (the area is openable and `write == .writable`), and waiting while its family's key change (`FamilyArea.rotation.targetEpoch`) is ahead of the folder's key or its parent's (`FamilyAccess.of`, the web's waitsForKeyChange).
- The Trash is one screen for My files and the family folders (`TrashView` in `RecentsView.swift`, `TrashPlace` in HushOSKit's `Drive/TrashPlace.swift`, as the web's `lib/drive/trash-place.ts` and Android's `TrashPlace.kt`); a segmented control picks, only for someone in a family.
    - `DriveStore.trashes` holds each place's rows and what is under way in it. The family's goes with the family (`clearFamily`, `resetFamilies`).
    - `refreshTrash(.family)` asks every openable folder (`Vault.trashList(inFamily:)`, opened by the ledger) and says when one was left out (`TrashList.unopened`) or a row didn't open (`TrashList.unread`, with the folders above it, so the confirm knows which go with a deleted folder). It shows only in its session and while `FamilyListings` admits it.
    - Runs are `TrashRuns` (restore, purge) and `EmptyTrashPlan`; each request is `DriveStore.sendTrash`, which stops the run once the session or the family is over. The vault holds it to the Trash it came from (`purge(_:from:)`, `restore(…from:)`) and asks `allowed` (`TrashGate.mayWrite`: the family's accepted check, which a check with no answer isn't) and then the folder's write state in the final gate, right before it is sent: `allowed` travels there on the task (`SendPermit`), never only checked as the write begins. A listed row whose path holds another workspace's folder is not opened (`unread`). A row goes to its place's top when the server says its folder is in the Trash, whatever older folder is held here. My files' Empty Trash then drains the server's batches; the family's asks only for what is listed.
    - Tests: `TrashPlaceTests`, `FamilyTrashTests`.
- Family items offer Versions and Keep on this phone (read-only folders too, and the whole folder by a press and hold on the family's folders page) but never Report or Save a copy; Share (people, links, Who can open) only while the family's Sharing setting allows this person (`FolderPlace.family(_, mayShare:)`, `FamilyView.mayShare`), the folder is writable and not waiting; Copy, Rename, Move, Colour and Trash only while writable; New folder and the file tools only while writable and not waiting; uploads and pastes while writable (an upload waits out the key change in the queue).
- A family folder that can't be opened (cleared by a fork or refusal, or refused on listing) shows `FolderProblem.family` with FamilyWords' words and Try again (the family checked again). Never "Nothing here yet".
- A family folder on screen checks its family again when the last check is over three minutes old, and on returning to the foreground at most once a minute.
- Sign-out calls `FamilySync.forget()`, which drops the session's sync and wipes its ledger.

## Marks and Info in families

- `FamilyIntegrity.swift`: twins of trust.ts `recordIssues`/`sortIssues` and integrity-lines.ts.
- `FamilySync.verdicts(of:groupId:)` runs `record_verdict` on the name and current version, with writers built from route 6 and the current trust set at every call.
- Then the web's issues, lines and label:
    - `Keys don’t match` in the danger colour;
    - `Couldn’t check` with Try again;
    - `Changed by`/`Written by`, `Keys replaced by`;
    - `Checked: Verified by <family>` only when nothing is marked.
- Members nobody checked are named as route 3 names them, with the address (D10).
- Errors are worded by `FamilyWords`, never a `CoreError`'s description.
- The store judges again after every accepted sync and every `refreshSigners`.

## The stand-in

The rules are in `docs/families-clients.md`, "The stand-in".

- Naming one: `FamilySync.changeStandIn` (`Families/FamilyStandIn.swift`) over `changePolicies`, which the sharing setting goes through too. The row's entry is `StandInItem` in `App/Families/FamilyStandIn.swift`, the question one of `FamilyRoleDialogs`. Tests: `StandInTests`, `StandInPoliciesTests`.
- `Families/Here.swift` (`Here`, `HereFamilies`) holds one act at a time and says "I'm here". `Families/NewestList.swift` holds the newest list, in `FamilySync`, and `FamilyLooks` tells of a new one or a finished check.
- The iPhone's acts are in `App/Families/HereNow.swift` (`Here.personCame`): back from the background while active, unlocked by hand, signed in by hand, a notice tapped. The Mac's are in `apps/macos/App/HereOnMac.swift`.
- `DriveStore.readTakeoverAgain` reads the list and the family again after a stop or news. `familyStopKeys` is the menu's answer to who can stop one, asked only while the family shown has a take-over (`noteStopKeys`).
- `refreshFamiliesOnScreen` asks for the list anew where `refreshFamilies` reused one from before `Foreground.since`.
- A notification service extension can't choose its request's id. So an earlier notice about the same family is taken down by the `about` in its content (`PushNotifications.makeRoom`) before the next one shows.

## Joining

See `docs/optional-verification.md` 3.2, 3.3, 6.8.

- `FamilyJoin.swift` joins in [the shared order](../../../docs/families-clients.md#joining) once route 2 says active. The joins record is `FamilyRecords.put(.joins, …)` and goes last.
- A join committed in the core but not kept here is let go of (`forgetInCore`) before it runs again.
- `/join` is parsed (`AppLinks`) and listed in the web's apple-app-site-association. Every release handles it; a build that didn't would dead-end the invitation, so none may ship.
- Screens: `App/Families/Join.swift`.
    - `InvitationSheet`: the web's words, Join and Not now.
    - `JoinSections`: "Waiting for Maya", which the family page shows for `waiting` and `unchecked`.
- While a join screen is open, `DriveStore.familyJoining` keeps background checks off the family. `DriveStore.joined` adopts the joined state.
- `.holds` files left by an older build's hidden-words join are deleted at the end of a join and on every wipe.

## Family guard

[The rules](../../../docs/families-clients.md#the-family-guard) are shared. Here:

- `FamilyGuard.swift`, in `local/guard/<slot>.families.json`. A conflicting history is refused (`FamilyGuardConflict`).
- Every `accept_served`, `join_first_use`, `accept_joining` and `forget_group` gets it read afresh (`Vault.heldFamilyGuard`). A store that doesn't read is `.unreadable`.
- The two-phase forget is `forgetInCore`. Sign-out deletes the guard through `AccountStore`.
- The barrier is `Vault.familyGuardOwed`. While raised, `familyTarget`, `writableKey` and a family upload's completion refuse. Writes wait in `guardsStored` for the checks counted in `familyGuardTurns` (`beginGuardTurn`, `endGuardTurn`), then refuse with `GuardError.unsaved`, or `.late` after `guardWait`. A failed store leaves it raised until a later sync stores the guard.

## Family checks

See `docs/optional-verification.md` 3.4, 7.2.

- `Settings.markFamilyChecks` writes `familyChecksSince` and the `before` records in the same compare-and-set save as any group pin (`Vault.saveGroupPin`).
- `FamilySync.familyChecked` (read after every accepted sync) turns what the member list vouches for into `seen` (no "Verified by") for a family taken on first use (`asFirstUse`).
- `FamilyCheck.swift`:
    - member labels (`memberStandings`);
    - Check it's Sam: `checkCode` syncs first, then `pair_code`;
    - `checkMatch` runs `pair_match` and saves the record and, when allowed, a verified pin through `commitTrust`.
- `groupWriters` passes first-seen pins as the family's word, so a planted entry over one is a key conflict.

## Leaving

[The rules](../../../docs/families-clients.md#leaving) are shared. Leave family is in the family page's menu (`GroupsAPI.leave`, `FamilySync.leave`), held back by `FamilyLeave.blocker`, whose reason stands under it. The dialog's state is the store's (`LeaveDialog`), the plans `FamilyLapsedPlan`, and Settings reads its plan and storage again through `DriveStore.accountGeneration`.

## Walks (members' due work)

[The rules](../../../docs/families-clients.md#walks) are shared. Here:

- `FamilyWalks.swift`, through `rotate_node`, never the start route. The reason is `FamilyArea.ownReasonToWalk`, children wait in `deferChildren`, and the folder's key lock is `FamilyLocks.keys`, which `Vault.newKey`/`rewrap` take.
- A parent it needs that this vault hasn't opened is opened with the folders above it (`openFolderChain`), or found through the change feed.
- `FamilySync.releases` publishes every family let go of from any path (sync, reconcile, leave, join, background pass). `DriveStore.attachFamilies` shows them.
- `FamilySync.familyWork` says whether the background check is wanted. A join wants it with nothing due.
- The background check is a BGProcessingTask (`App/Families/FamilyWalkTasks.swift`, `com.hushos.app.families.walks`) running `FamilySync.backgroundPass`: bound to the session's tag, `current` asked before every step, `checkStop` (expiry) between batches. What may pass is `FamilySync.transient` (retry).

## Managers: inviting and admitting

[The rules](../../../docs/families-clients.md#inviting-and-letting-in) are shared. On the family page for route 2's `members` holders (`App/Families/FamilyManaging.swift`; every decision is in `FamilyManage.swift`): Invite someone, Waiting to join with Not now and Let them in, and Invitations with Cancel invitation (route 13).

- Invite someone: `FamilySync.invite`. The sheet has a "Let them manage the family" toggle; on, it says "They’ll manage the family once they’re in." "Unlock your account first." on a cold start (no family sync has opened the account in the ledger yet) syncs and signs again, as `SyncFirst` does.
    - Route 11 gets `{ email, roles, id, statement, signature }`. The server checks the statement names exactly this invitation and inviter (400 `invalid` otherwise).
- The Let them in dialog is `LetInDialog` (`DriveStore.askLetIn`), its check `FamilySync.invitedRoles`:
    - "Let {first} in?", "{Name} ({email}) joins {family} and gets the family folders."; Cancel and Let them in. A check that failed says "HushOS couldn’t check this invitation right now."
    - After it lands: "{first} is in {family}", plus "{first} manages the family." when the member list accepted afterwards says so.
- Let them in is `letIn(expected:)`. Holding to the roles shown is `stageCall`'s `check` for a new admission, and `FamilyRecords.confirmRoles` for a kept one: written first of all, so `sendKept` drops one that gives others unsent, the next launch's too.
- It stages with `stageAdmit`, the invitation from `FamilySync.admitInvitation`, the clock `FamilySync.clock`. The call is kept in the outbox (`FamilyRecords.outbox*`, beside the device records, one file per call).

### Sending kept calls

- `sendKept`, by [the shared rules](../../../docs/families-clients.md#sending), its bytes through `GroupsAPI.sendCall`. The family-write number is `groupWriteLevel`.
- A call whose folder moved (`OutboxStep.rebuild`) is built again as on [Android](../../android/docs/families.md#rebuilds-and-rechecks): `rebuildKept` and `finishRecheck` in FamilyRebuild.swift, over its own entry and under the same id.
- What goes with a build is in the entry's own file, written in one go (`KeptCall`); a call with nothing beside its entry is kept as the bare entry:
    - the documents to read once more before it is sent (`recheck`);
    - those it carries on empty, said once it lands (`UnsaidEnd` kind `cleared`, `KeptEnd.cleared`, `DriveStore.sayKeptEnds`), beside whatever else the call came to;
    - this phone's marks of the folders' lists of shares, kept once it lands.
- The folder's list of its links goes along by [the shared rule](../../../docs/families-clients.md#the-folders-links-for-adding-files). The version kept is `LinksSeen` (`local/groups/<user>.links-seen.json`, `Vault.linksSeen`), read first in `areaRotation`, raised after each `build` of the staging gate and by `rebuilt`, a failed one too.
- Tests: `FamilyRebuildTests`.
- What a full call left owed is `fillDueGrants`, best effort (`GroupDetail.due`); a not-member from routes 3, 6 or 22 lets go of the family (`.wiped`). `resumeOutbox` fills `due.grants` at every open too, so a fill that got no answer (or a kill between the landing and it) finishes then. Test: `FullCallTests`.
- `not-member` is `removedInTurn`, published.
- Route 17's refusals say their own words (`ManageWords.call`).

### The staging gate

- [The shared gate](../../../docs/families-clients.md#the-staging-gate) is `stageCall`; unresolved is `Staged.waiting`, what kept calls came to `keptEnds`, and a held admission is retired by `retireOrphan`. A not-member and a lost session are thrown.
- Inside the family's turn only `run`/`removedInTurn` are used (`exclusive` isn't reentrant).

### Saying what kept calls came to

- Kept in `<user>_<group>.unsaid` (`FamilyRecords.keepUnsaid`), then said until read (`NoticeQueue`).
- `sayKeptEnds` reads `keptEnds()` and says them only while its session is current. Then `dropKeptEnds` lets go of those alone.
- Each action drains them on every path, answered or thrown, and `landResumed` after every resume.
- After every await in these flows, the session is checked again and handed to each refresh.
- List loads are numbered per family (`ManagedLoads`).
- Tests: `FamilyManageTests`, `ManageNoticesTests` (stub: `FamilyManageStub.swift`).

## What someone's leaving leaves due

`Families/FamilyDue.swift`, the web's `runDue`, on a manager's phone.

- Asked for after every accepted family check in the foreground (`DriveStore.finishDue`, first in `startRekeys`' pass), when `FamilySync.dueNow` finds any: route 3's `due.markLeft`, `due.rotations` or `due.foldIn` (`newKeysDue`), or a previous top-folder key to put again. Never from the background task.
- `FamilySync.runDue`, in the family's turn: the kept calls first (nothing is signed over one still kept), then
    1. a removal kept here of somebody in `due.foldIn` goes on (`continueRemovals`). While it waits, nothing below takes their keys in, nor marks anyone left on a list that would (`RemovalFirst`);
    2. `finishDepartures`: the departed marked left (route 7, `mark_left_body`), every live folder (`liveAreas`: the chain's, less its tombstones) given new keys in the same call. When anyone who stays has new keys, `new_keys_body` instead, which also takes those into the list. When that waits for Continue, the pass ends there (`Refusal.continueFirst`): the server takes no other member list before it;
    3. `takeNewKeys`: the members in `due.foldIn` whose own signed link leads from the keys the list names to the ones they have, five a call, this account's own first (signed with the keys the list names, from the identity history; what the server serves is opened before it, so a phone that was open when they were replaced takes them too). The same call has the family's key for the managers among them. Keys no link leads to are never taken: whoever has them isn't tried again until the list has another entry for them (`unlinkedKeys`), and the family page says their account changed. Continue there (`letBackIn`) first reads who left, whose removal waits and whether this account still manages the family. Then it makes the keys served now this account's own pin of those who remain, unless it has them already: a lookup that fails holds nobody up whose pin is right. Then it takes everybody waiting back in on one list, with whoever left marked and every folder given new keys. A manager keeps that role only over a checked pin, and the list carries the family's key for them. What is said goes by the list read after it; with no answer to that read, only that it is saved. While somebody waits their row says that their account changed, and They match on the keys they have now takes them back in when nobody else waits;
    4. `due.rotations`, by `replaceKeysInTurn`;
    5. a previous top-folder key that doesn't open while its walk runs, put again (route 28, `previous_root_repair`).
- A list takes in new keys only through `takingKeys`. Whose keys are new, those keys, their signature and the ML-KEM keys come from the one answer of route 6 the call is made from (`stageOver`); route 3's `due.foldIn` only says there is something to do. Somebody missing in that answer, or keys without their signature, is no answer.
- A change the server answers `left-due` is dropped as `stale`, the departures finished there and then, and the change signed again over them by whoever asked for it. One sent again with nobody waiting for it (`saysLater`) is only dropped and told: the due work finishes the leaving, and leaves its own refusal unsaid in that pass, so there is one notice.
- Another manager's marking first is read again and says nothing. A refusal is said once a session, and only while someone is still due.
- Once something landed, the family is read again. For 30 seconds (`dueRest`) after a landing or a refusal, checks leave what the server still says is due. A previous key that can't be put again is that folder's alone: what landed before it is still told.
- Tests: `FamilyDueTests`.

## Members with version 3 keys

Between an account's upgrade and the member list that names its new keys:

- **What this account signs for the family** counts under the keys the list names, so it is signed with those (`AreaLedger.listed_key_version`, the web's `asListed`). Only an upgrade allows it, which keeps the Ed25519 key. Keys replaced on purpose sign nothing for the family before Continue.
- **Every other change to the family puts the new keys on the list first** (`listNewKeys`), this account's own in the first call, five a call. A removal, a departure and Continue carry them on their own list. An invitation the core refuses to sign lists this account's own keys and is signed again.
- Whoever is owed a folder's key goes on the list in the same call as this account: the server takes no member list while one is owed, and it can be sealed to the listed keys alone. Where only Continue takes their new keys in, no other change is kept (`keepsWaiting`): it says so, and a removal that has to take somebody's managing first ends with it (`RemovalWords.continueFirst`).
- **Removing somebody who manages, is owed a folder's key and has new ones** ends with words, since the list that takes their managing can't land before one that takes those keys in. The next check lists them, and the removal goes through; where only Continue takes them in, it says that.
- **More new keys than a call has grants for** (people × folders above 256): the first list takes everyone's and gives every folder a new key, as Continue does. What doesn't fit is filled after it. Where a member no link leads to is owed a folder's key, nothing is signed (`RosterCall.needsCheck`).
- **Continue is on the page before a change says to press it** (`lookForUnlinked`): a change can be the first to find a changed account. It is offered for everybody no link leads to (`unlinked_members` in the core), owed a folder's key or not, since Continue takes them all or nobody. `stageOver` looks for them with every call it makes, from the same list and keys, whatever the call comes to; an invitation, a removal and the due work look themselves where they make none.
- **A new folder waits for Continue too** when its key would go to somebody no link leads to, and for their removal when that is confirmed here.
- **Someone whose words were compared stays Verified** along the upgrade their own keys signed, whether the list or this account's record of them has the new keys first (`entry_before_upgrade`, `entry_after_upgrade`). The link doesn't name the ML-KEM key it replaced, so route 6 serves that beside it (`replaced`) with the statement their old keys signed over all four. Without it they aren't shown as checked.

Then the family's own key: with nothing else due and no folder's key change running, the phone of a manager listed with version 3 keys makes the ML-DSA-87 one in a call of its own (route 10, `larger_key_body`). Of two devices one lands; the other reads the family again and makes none.

## Remove from family

`Families/FamilyRemoval.swift`, the web's `removal.ts` and Android's `FamilyRemoval.kt`. All of it, `FamilySync.removeMember`, is one turn of the family.

1. `KeptRemoval` is written before anything is asked (`FamilyRecords.keepRemoval`, `<user>_<group>.removals` in the outbox folder, wiped with the family). It holds the membership the manager confirmed: the member list version of their entry (`FamilyMember.since`), its roles and keys. Any other membership is `NotConfirmed`, at every read and in the build over the very list it signs: `moved` while they are still in the family, `changed` once they aren't.
2. A removal of them kept unanswered is sent first (`sendKept(only: .remove)`, matched by person, whatever plans it names). Found landed, the family is read before anything is said: let in again since, they are removed only by a press on their entry as it is now.
3. `removalPreview`: plans it would end that nobody confirmed end the turn as `endsLapsed`, which hands the removal back to go on with (`carried`). `payer` is `failed` in the server's words.
4. `demoteFirst` takes `members` from them (`callFor(.take)`). What that leaves is written with the removal before it is signed (`demoted`), so a landing nobody heard is still the one confirmed.
5. The pause (route 27), again before each walk and each look at the folders. `held` names whoever paused this manager only when route 3's `due.holds` names exactly one.
6. A key change running in a folder is finished by `walkToFinish`: on a wait it walks again with `endUnvouched`, ending what the folder's list can't vouch for and leaving the list and its marks alone. A kept call rebuilt after `rotating` uses it too.
7. Up to three rounds: whoever left is marked left (`finishDepartures`; in the removal itself, with nothing counted as seen, when `due.foldIn` names the person removed), `seeShares` runs under a fresh pause, and `removal_body` is signed with every live folder's new keys (`liveRotations`) and everyone else's new keys (`takingKeys`). `Looked.changed` goes round again; `Looked.unknown` (no answer from route 3, or the lists read past the pause, `while:`) keeps no mark and goes on, as on the web and Android. No answer about who left or has new keys (`others`) leaves the removal pending. One that leaves out `due.markLeft`, `due.foldIn` or `due.grants`, which every manager is told, or doesn't read, is no answer (`GroupsAPI.managersDue`). So is a 200 without this account's identity (`Auth.identity`). A pause by the person being removed offers "Stop managing, then remove", except when a departure and new keys of theirs wait: marking somebody left needs the folders the pause covers.

- **What stops with no answer, on a "not yet", or while a call of it is unresolved is `pending`**, which the sheet says, and goes on at the end of `resumeOutbox` (`continueRemovals`, whoever has new keys first) when the family's page is opened, once no call is kept. How it ended is kept to be said (`UnsaidEnd` kind `said`) before the removal is let go of.
- **Any other failure is `failed` and lets go of the removal** (`removeKept`), so after "Try again" only a new press removes anyone. One going on by itself was said to be kept: a family it can't check (`unsure`) or a lost session leaves it for the next opening. `removalStopped` gives the sheet's words for a turn that threw.
- One that needs somebody's Continue and went on by itself ends with that said: another press can't change it (`RemovalWords.continueFirst`).
- A list marking the person themselves left is the removal: once it lands, nothing more is asked before it is said (`finishDepartures(of:)`).
- On the page of someone who manages no more, a removal that landed is said, or left unsaid where they were let in again (`letGoOfRemovals`).
- Every call a removal signs is noted with it (`outboxId`) before it is kept. In `sendKept`, the end of its own call, a refusal of its first step, or a call lost unopened lets go of the removal before the entry goes. `left-due` and `busy` don't (`removalGoesOn`): they end the call, and the removal makes it again. Nor does `stale` in the removal's own turn. A kept removal rebuilt over a moved folder pauses them again first.
- `FamilySync.refusals` says why the last `refused` of a family came: the server's answer, or nothing definite, which is `pending`.
- The screen is `RemoveMemberSheet` over `DriveStore.removing`, its phases the kit's `RemovalRun`, whose `ended` lets go of `RoleChanges` before anything is offered: a member's menu offers it to managers, or says why the only organizer can't be removed (`RemovalWords.blocker`). `RoleChanges` keeps the members' menus off meanwhile. No notice shows over the sheet; they wait for it to close.
- Tests: `FamilyRemovalTests` (stub routes 19, 27 and the preview in `FamilyManageStub.swift`).

## Sharing from family folders

[The rules](../../../docs/families-clients.md#sharing-from-family-folders) are shared. Files: `HushOSKit/Families/FamilyShares.swift`, `FamilyPolicies.swift`, `App/Families/FamilySharing.swift`.

- The setting: `FamilySync.changeSharing` (`ChainRoute.rosters`). `FamilyView.sharing`, `unknownPolicies` and `mayShare` come from the accepted chain; `unknownPolicies` disables the control.
- A share or link: `Vault.requireFamilySharing` (the family's chain through `FamilyJudge.mayShare`) before anything is looked up or sent, then `writing { familyTarget }`, sealed under `writableKey`.
- The list: `FamilySharesList.update` over `FamilySharesLedger`, four tries, its pairs `FamilyGrant`, one read, change and write of a folder's list at a time in the app (`Vault.inTurn`); the looks after it wait for nobody and hold nobody up. `Vault.grantInFamily` makes a share or link and alone says what the list comes to owe for it: the mark is read right before the request, what it replaces and its look are kept as soon as it is made, before the list's turn, and no definite answer owes a look. `listMade` then lists it; one that can't be written is `FamilySharesUnlisted`.
- Ending: through `Vault.endFamilyShare` and `DriveAPI.endGrant`, for My files too; no definite answer is `Vault.endMayHaveLanded`, or in a family a page in HushOS's place; one that never went out (`DriveAPI.Dispatch.went`) owes nothing. `Vault.endsOf` says what an end takes off ([the shared rule](../../../docs/family-sharing-design.md), "What an end takes off") from a look at the list before the end is sent, three seconds at most and never repairing it, or else from the mark and the row's record.
- What the list is owed is `FamilyOwed`: the core's `FamilyEnd`s, one string each (`FamilyEnd.kept`; an earlier release's `node|grantee` is the whole pair), and the looks (`FamilyLook`) an end or a share pays by asking what the server serves as live (`FamilySharesList.compared`, `Vault.served`). `FamilySharesPending` keeps it (`local/groups/<user>.family-shares-pending.json`, wiped with the account), before the list is asked, and every change goes through its `pend`: each end once, each look once by its name and for the latest list (`FamilyOwed.merge`), and whether that is stored. An edit goes by its own memory only for what couldn't be kept. A share or end pays its own look, each family check all of them; until an end's is paid it says `FamilyEndUnlisted`. A share's look carries the document version its list is sent as (`FamilyLook.from`): only a list read or stored at that version or later pays it, and one that waits for that doesn't bring the background pass back sooner (`FamilyOwed.isDue`). `readList` takes what is owed before each read (`FamilySharesRead.owed`); `repairList` goes by no more than that, and names the records an open end takes off before the repair is sent; where that isn't stored none is, and the next check tries again. A file that is there and doesn't read is never written over.
- Shared outside the family (managers): `familySharesListing` (`GET /api/groups/:id/shares`), read again when `FamilyView.sharesAsOf` moves: the member list, or a folder's `changeSeq` from route 25, which every item given new keys moves, however short the key change.
- The marks: `FamilySharesMarks`, `local/groups/<user>.family-shares.json`. `store` merges under its lock (`merged`, the web's `mergeMarks`): per member list version the row that saw the newer list. A family check's read is `seeShares` and `keepSeen`; every other write is `moved`. The mark's document number is `local/groups/<user>.family-shares-number.json`, only ever raised, which a build from before it never rewrites; rows more than `versionsAhead` above it go.
- A list written out of turn ([the shared rules](../../../docs/families-clients.md#a-list-written-out-of-turn)): `FamilySharesList.checked` repairs it (`Vault.repairList` over `familySharesRepair`, at most `FamilySharesList.repairs` a read) in every list update, `checkedMark` and `settleList` (before Replace keys reads the folder). A walk's batch goes through `standingCarry`; while the list waits the walk ends as `WalkStopped.listWaits` or `.listWaitsHere` (`waiting`), said with the key change on the family page and tried again in two minutes with no attempt counted; `rekeyFamilyItem` answers `.busy`, and `backgroundPass` ends as done. The repair reads the managers' list as `FamilyLiveShares`, whole or not at all, never the display's `FamilySharesListing`. What a repair left off is kept in `FamilySharesPending` (`tellEnding`); `FamilySharesEnding.notice` only says there is some, and `DriveStore.sayEnding` says it once its family is shown, in `FamilySharingWords.ending`.
- A marks file that doesn't read is never taken for none, except the number's own file: unreadable, it is no number. Replace keys hands an unreadable mark on as one the core can't judge by (`markForCall`), so the shares end and the new keys land. Nor are the removals owed: a repair signs nothing while their file doesn't read (`FamilySharesPending.owed`).
- Both are written only while the vault's session stands (`Vault.sharesMarks`/`sharesPending`, `CopySession.whileOpen`).
- A family that ends lets go of what its folders' lists are owed (`FamilySharesPending.end`, in `FamilySync.wipe` before the record goes), and `CopyEpoch.listsEnded` keeps late answers from owing it again until `endedAccepted`. The marks stay, as the guard does.
- Whether an unanswered share or end is owed goes by `DriveAPI.Dispatch.unsaid`, set where the body is read: the answer's code, never its words.
- `FamilySync.seeShares` runs at the end of `rekeyDueItems`. Who has left unmarked is `departing`: route 3's `due.markLeft`, or someone the member list still says is in the family whom route 3 no longer lists as active, held to route 3's `head.version`. A removal reads the lists itself, under its pause, and goes round again from a fresh sync when they or the family moved under it (`Looked.changed`). Whoever left is marked left before the lists are read (above).
- What a check asks for (`DriveStore.startRekeys`) runs one pass per family at a time through `FamilyPasses`: asked for while one runs, only the latest is kept and runs once after it, and a session that ended starts neither. Tests: `FamilyPassesTests`.
- New keys for an item: `Vault.rekeyFamilyItem`, then `walkFamilyFolder`, which starts at a file through its folder. The top folder is `.top`, another change `.busy`. What is due is `FamilySync.rekeyDueItems`, after every family check and in the background pass; an item's change still named is `FamilyArea.itemWalkTarget`.
- A top folder left due gets Replace keys (`FamilySync.replaceKeys`, FamilyReplaceKeys.swift: route 29's root, an epoch drawn through the family's write gate, the folder's documents and the shares' records in an `AreaRotation`, the core's `area_rotation_body` staged and sent on route 24); the walk from the new top follows as any key change's. One kept for the same folder goes first, and its landing is the change made.
- Walks: `rotate_node_carrying` with the batch's `FamilyCarry` (`familyCarry(_:judgedBy:)`), wired back as `shares`/`links`/`unsealableLinks`. A list the carry found unreadable is written again by `family_shares_replace`. A link the core couldn't seal has its item sealed once more without it (`Vault.kept`, after `rotate_drop`). `WalkOutcome.walked(FamilyCarryTotals)` is said to a manager on the family page (`FamilySharingWords.carried`); a list that doesn't verify is `WalkStopped.shared`.
- Received: `SharedWithMeView.family`, `FamilyShareFrom.line` and `.holds`, under the maker's keys as `trustGranter` vouches for them.
- Who can open: `FamilyWhoCanOpen`, which says "Couldn’t load everyone who can open this." Expired links open nothing. Rows are `WorkspaceGrants.line` (`DriveStore.familyGrants`, from `GET /workspaces/:id/grants`, read after each family check, share and end). `FolderCapabilities.whoCanOpen`: my files and every family folder, never someone else's.
- The server's 409s are said in `FamilySharingWords`.
- Without location and camera details (`ImageClean`): offered where a copy can land (`editTools`), Replace and delete the original only where `FolderCapabilities.replaceOriginal` (never read-only, nor while a key change waits). A share or link with the option on is one `ImageClean.act`:
    - `ready` first, and again once Replace and delete is confirmed: the photo as its folder lists it now, still one this cleans and at the version the sheet opened, and the family checked afresh (`Vault.requireMayShareNow`, once more after a replacement's upload and before its earlier versions are deleted). Only the switch turns it off (`ImageClean.choice`); a file that can't be cleaned any more stops it (`Changed`, which hands the sheet the file as it is).
    - The copy's run ends as soon as it has landed, so nothing deletes it by its id; one whose record can't be let go of is never shared, and goes as a refused one does.
    - The grant's outcome decides (`Cleaned.granting`): made, even if the list or the settings note failed (`GrantMade`), it stays; no definite answer (`GrantUnknown`), it stays and that is said; refused, or stopped before it was sent, it is removed by `DELETE /nodes/:id/while-only/:versionId` (`Vault.removeCopy`), which names the folder it was saved into and the metadata version it was made with, and refuses once someone changed, moved, renamed or shared it. A server without that route removes nothing, and the plain trash and delete are never tried.
    - Closing the sheet stops a share or link up to the moment its request goes out, the write gate included; from there it runs to its answer (`DriveAPI.Dispatch`), as does what follows it (`Vault.toItsEnd`). A closed sheet's outcome is a notice.
    - Who could already have the photo is `Vault.reachNow` and `ImageClean.whoHadIt`, in My files too. A lookup that fails takes nothing from what the others found.
- Epochs and versions the server sends are converted with `UInt64(exactly:)`, never `UInt64(_:)`, which stops the app below zero: a bad previous epoch drops only the previous envelope, the rest are refused.
- Inside a share whose owner's key change is running, the key before is kept beside the new one (`Vault.openReceived` from `prevShareEnvelope`, `keepPreviousKey` from a folder's `prevKeyEnvelope`), since what the change hasn't reached is still wrapped under it. Test: `NodeCacheTests.whatAKeyChangeHasNotReachedInAShareStillOpens`.
- Tests: `FamilySharesListTests`, `FamilySharingTests` (stub routes in `FamilyManageStub.swift`), `FolderCapabilitiesTests`.

## Managers: roles

[The rules](../../../docs/families-clients.md#roles-and-the-handover) are shared. Files: `HushOSKit/Families/FamilyRoles.swift`, `App/Families/FamilyManaging.swift`.

- A member's menu offers Let them manage / Stop them managing the family (`changeRole`, `roles_body`) and, for the organizer, Make them the organizer (`handOver`: billing `To` them, then `StepDown`, `handover_body`), confirmed in Android's RoleConfirm words (`FamilyRoleDialogs`).

### Kept role changes

- `callFor` first sends their kept role change of the same operation (`RoleOperation`), noted beside the entry as `<…>.op` before it is written. An entry with no note is sent too, but never said as this one's.
- A settled one isn't sent again: the loop goes on to the next entry.
- Unresolved is `waiting`; the billing step that stays pending is `waitsKept`. Then it stages through the gate, re-signing over another manager's win.
- Judging the freshly synced list: another handover half done is `handoverToFinish`; a step down whose person no longer holds billing is `organizerFirst`, or says who holds it now.

### The handover record

- [The shared rules](../../../docs/families-clients.md#the-handover-record), kept by `FamilyRecords.markHandover` in `<user>_<group>.handover` in the outbox folder, wiped with the family. Billing's call already kept is `billingKept`; a step down refused for good is heard by `handoverHears`.
- The next open finishes it (`resumeOutbox(handed:)` → `finishHandover`).
- `handed` is told only after the family's turn is let go of, since its listener syncs the family and `exclusive` is not reentrant.
- Both organizers: the page says "{first} is an organizer now, and so are you still." with Finish handing over to {first}.

### Sessions and answers

- A settings read that doesn't answer is `pending` only for the caller's own kept call. `sendKept(only:)` reads whose it is from the entry; anyone else's, or one that doesn't open, is `other`.
- Answers land only in the session they began in (`familyAnswer`). A pending or refused end reads the family again.
- The change in progress and the open asks are per session. `resetFamilies` clears `roleAsk`, `removing`, `lettingIn` and `letInOpening` and resets `RoleChanges`, whose generation keeps the old session's late `end` from freeing the new one's.
- Tests: `FamilyRolesTests` (stub route 18 and `creatorSetsRoles` in `FamilyManageStub.swift`).

## Families in the Files app

Files: `FamilyFiles.swift`, `Files/FamilyFileProvider.swift`. The PR (#282) lists every wait followed by a destructive step and what it rechecks.

### Locations and records

- One replicated domain per family, `com.hushos.app.family.<groupId>` (`FamilyFileIds`), named the family's name, read only.
- Its top level is the family's openable folders (route 25 proved, the ledger opened).
- Items are named `<workspace>:<node>`, never by node alone.
- Each location has a record in `local/files-family-domains.json` (`FamilyDomainRecords`) and stands only while the record does. A record holds:
    - owner, name, the family's folders;
    - the generation it was written at;
    - a revision new on every acceptance, so two acceptances of one account and generation still differ.
- The file also holds each family's revocation generation. All of it is written under `local/files-family-domains.lock`.
- An acceptance of a renamed family adds the existing domain again with the new name (`add` updates it).

### Opened from the copy kept on this phone

`FamilyFilesSource.download`, by the rules in AGENTS.md ("Keep downloaded"), and further:

- With an answer, the family is checked as for every other read.
- While nobody answers, the location's record names the folder, no let-go or refusal of it is pending, nothing kept from it is being removed, and the mirror's rows are the ones an accepted check read (`Mirror.confirm`).
- An extension that has just started holds none of the family's keys, so the file's name, type and date are its card's. The card says which metadata version it is of, and one of another than the row's isn't opened. The app's sync brings it up to date (`Vault.renewCards`), after a rename and for a card from before it said so. A card's date never changes with that: it says which of two versions came later.
- That item is given to Files and filed nowhere.

### Let-gos

- A definite let-go is posted by any process (`FamilyReleases(lettingGo:)`, `Revised.letsFilesGo`): a not-member wipe, a fork, a definite refusal, waiting or unchecked. It may be found by the app, the background pass or the extension's own sync.
- Never a let-go: a sync that failed for no answer (a busy server's included), a lost session, or an app the server no longer serves (`.outdated`). These are told apart by `Revised.cause`.
- The same classification (`FamilySync.transient` for "no verdict") decides whether a sync or a join cleans up its ledger and copies. So a busy server never uncommits what the location still serves.
- A let-go, in one locked write, moves the family's generation and deletes the record. It then deletes that process's copies of the record's folders.
- It then removes the domain with `.removeAll`, whether or not the write went, unless by then:
    - the record is someone else's: another account, or a session after the let-go's, here or (by the shared keychain) in another process;
    - or the record was written after the let-go.
- Each record keeps the generation it was written at. The queued removal carries the one its let-go moved the family to (a pending let-go's, once written).
    - So a removal that waited behind other calls while the app accepted the family again leaves the fresh location. All of this is checked under the store's lock.
- An acceptance that lands while the system is still removing the location (it found the location there and added nothing) gets it back once the removal finishes.
- The hook is bound to the session its sync was made in.
    - A late let-go of an ended session touches nothing.
    - Neither does one whose session isn't the shared keychain's any more (the same account signed in again in another process). This is asked inside the let-go's locked write, pending ones included.
- A let-go the store refuses (its lock not had, a write that fails, three tries) stays pending in the process, with the session it came from (dropped once that session ended).
    - It is written again before any acceptance or extension admission of the family, which stay refused until it is.
    - Another process sees only the record, so it relies on the domain's removal.

### Removals and adds

- Every single-family removal goes through `removeVerified`: the let-go's, a sign-in's `reconcile`, `dropForeign`, a lost add's take-back.
    - Each passes the rule that makes it due, decided in the same locked read that notes the record. Nothing can land between the decision and that note.
    - It notes the record, removes, then rereads the record and the shared keychain under the lock.
    - A record written during the removal, while held by whoever the keychain holds now (the next account's included), is re-added through `addVerified`, whoever started the removal.
- Only `removeAll`, the account wipe, removes without it.
    - The account count it moves first refuses what began before it.
    - Its records' write keeps any record written since it began.
- A lost add's take-back goes through `removeVerified` too, so only a record written since it began gets the location back.
- An add whose record was superseded meanwhile by a newer acceptance of the signed-in account (which found the location and added nothing) keeps the location instead.
- `reconcile` is bound to its account. Before every removal and in the records' write, it asks that the shared keychain still holds `owner` and that no account change came since it was asked for.
    - Before each removal it rereads that family's record under the lock, so one accepted while an earlier removal waited stays.
- `dropForeign` asks the same of `current`.
- `FilesDomain.register` asks that its owner is still signed in after every wait.
- `FilesDomain.remove` keeps a drive location whose record another sign-in rewrote meanwhile.

### Acceptance adds the location

- The app adds the record and then the domain when a sync of its session shows the family accepted (`DriveStore.show` → `FamilyFilesDomains.accepted`).
- It carries the generation the sync read before its check began (`FamilySync.Revised.filesGeneration`).
- It merges its folders with those already recorded at that generation, never taking one out (a stale extra only delays a sweep).
- A newer generation on disk refuses it, so an acceptance a revocation in any process overtook never writes the record back.
    - Asked again under the store's lock right before the domain is added, and once more after.
    - A let-go that landed during the add removes it again (`addVerified`, which the restoring add after a removal uses too).
- The generation an acceptance observes is the family's let-gos plus a store-wide account count.
    - `removeAll` (sign-out, another account in, deletion) moves that count at once, before any queued call.
    - So an acceptance begun before an account change in any process is refused for every family.
- It also carries its keychain session (`signedIn`), refused inside the write and around the add when the shared keychain holds another.
- A join's or member check's acceptance carries none and adds nothing; the next sync does.
- `FilesDomain.register` keeps the same account's family domains and tells each the session is back (`signalErrorResolved`, as the drive's).
    - It removes any without this account's record (`reconcile`).
- Another account in, a drive domain added anew, sign-out and deletion remove them all, each record only once its domain went.

### Extension admission

- The extension admits a family call by the record first:
    - no record: `.noSuchItem` without asking the server, whoever is signed in, nobody included;
    - another account's record, or a record with nobody signed in: `.notAuthenticated`.
- Then through `FamilyFilesSource`:
    - syncs the family in the extension's own `FamilySync` (one vault per session, `Vault.shared(for:)`), at most once a minute;
    - keeps what it accepted on no answer, or while route 2 merely stops listing it;
    - refuses an item of any other workspace.
- Every public read goes through one helper (`serving`).
    - Its body awaits what it needs. Then, with nothing awaited after, it asks again: the record, a pending let-go, the session (this process's and the shared keychain's), and a copy's gate.
    - A session another process changed ends the session here and deletes its copies.
    - A refusal deletes the copy (and every copy of a family let go of).
- Only no answer (`.noAnswer`), on route 2 or in the sync, keeps a view held from before.
- A 401 there asks for the sign-in sheet (`FamilyFilesError.signedOut`).
- The sign-in sheet is asked for per location, once until someone signs in (`SignInAsks`). So a family location that loses its session gets the sheet too.
- A location recorded for another account than the one signed in is refused alone (`FilesGate`'s `refusedForeign`).
    - The process is claimed for the account signed in, and a family location of the other account is removed.
    - Only nobody signed in clears the process (`changed(nil)`).
- `FilesGate` follows the session per copy epoch (`TemporaryCopies.follow`).
    - A new token, the same account's included, ends the old session in the process, so its late let-gos and downloads act for nothing.
    - `follow` takes only the session the keychain holds as it follows (read under the copies' lock). A call that read the old token before another followed the new one moves nothing back; the gate reads again.
    - A gate's cached value keeps the copy epoch it was made in, and is made again once that moved.

### Listings and downloads

- A download hands Files the row its bytes are of, never one a listing learned meanwhile.
- A download goes to `opened/family/<workspace>/<node>/<version>/content` (`TemporaryCopies.openedFolder`, the layout the day-old sweep reads), under the family's copy gate.
    - It is handed to Files only if the record still stands.
    - However it ends (done, failed, cancelled), a revocation found then deletes every copy of the family's folders in the process, partials included.
- A folder's listing shows a row only while the row held is still in that folder. A file moved out, opened newer from its new folder, shows there alone.
- An item missing from the folder the index last saw it in (moved since, an index from before a cold launch), or whose indexed folder is gone, is `.unavailable`, and Files asks again. Only the feed confirms a deletion.
- A rename is compared with the location's own display name, so one whose add failed is tried again.
- Items declare adding (folders) and writing (files), though nothing is written.
    - Without them Files makes the item read only on disk and then fails to create it (`cannotSetMetadata`, EPERM).
- `createItem` and content, name or place changes are refused. The fields Files changes when a file is opened (last used, tags) are acknowledged.

### Sweeps and folder records

- The extension sweeps family copies no record names (`sweepUnrecorded`):
    - when it starts;
    - when a domain goes;
    - as it refuses a family whose record is gone.
- So that the folders a sweep keeps stay current, the extension merges the folders it accepts into the record before serving them (a folder made while the app was closed).
    - Under the lock, only while its session stands, no let-go is pending, and the record is still its account's at the family's generation now.
- A folder the record couldn't be made to name (two tries) isn't served (`.unavailable`, retried on every call), while those it names are.

### Change feed

- Changes come from each folder's own feed (`Vault.familyChanges`), anchored per folder (`FamilyAnchor`).
- The cursors are route 25's, read just before the folders they come with were checked. An anchor (a new folder's too) only ever takes those, so it never sits past a change the folders shown don't hold.
- A key change met while reading is no verdict (`FamilyFilesError.keyChanging`: the ledger's pending, older or newer key, epochs, `rotating`, `stale`).
    - The batch fails with the anchor where it was, the family is checked again, and Files asks again.
- A full listing (`folders`, `anchor`: Files' first look, or after its anchor expired) asks again the same way when a folder this source has shown open doesn't open now.
    - One it never showed open is left out, so it can't hold the others back.
- Every read shares one classifier for this (`serving`: `.keyChange`, and the cached check dropped). So a listing or look-up that meets a key change is asked again too, never a corrupt file.
- A folder the family still lists that doesn't open here yet (a re-key between the member list and the folders) is treated the same, in the feed and for its items.
- A folder the family no longer lists is deleted.

### What counts as a deletion

- Only a node the server no longer has, or one whose own envelope doesn't open under a folder that did, is a deletion.
- Each folder is listed once per batch; its rows or its error are kept for the other changes in it.
    - A kept listing's row never replaces a newer one held, which a later listing of the batch may have opened after a move.
    - Only a trashed row stops being held up front.
- A live node whose named folder can't be listed (gone or trashed) is deleted only when:
    - the batch carries that folder's own trashed row or tombstone; or
    - the retried batch carries the same row (change sequence and folder, `Vault.feedSuspects`) and the folder still fails.
- A batch reads all its rows first, noting every such row, and fails once.
    - Notes are kept across failed batches and forgotten only when a batch succeeds. So a page settles in two reads however many rows it holds.
    - A node that moved meanwhile is read from its new folder.
- A node the listing of its named folder doesn't hold (moved or trashed after the feed was read) fails the batch as `.unavailable`, cursor kept. The retried feed carries its newer row.
    - The own drive's feed does the same (`Vault.listedNow`).
- One the listing names that doesn't open here (an id clash) is deleted.
- The own drive's feed settles a folder it can't list the same way (`Vault.settles`): a file that moved out before its former folder went is never deleted on that folder's answer.
- A listing names every child, each opened by itself. One that fails because the folder's own row (or one above it) doesn't open says nothing of the changed node, and the batch goes on, as the own drive's does.
- One that fails for another reason asks the changed node's own envelope (`open`). One that can't be pinned on it fails the batch.
- Tests: `FamilyDomainsTests`, `FamilyFilesSourceTests`.
