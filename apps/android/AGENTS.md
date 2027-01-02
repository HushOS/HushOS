# HushOS for Android

- A Jetpack Compose app with Material 3 Expressive, minSdk 30.
- Its DocumentsProvider puts HushOS in the system file picker (Storage Access Framework) and in Files by Google.
    - Samsung's My Files never lists third-party providers.
- `:core` holds the UniFFI Kotlin bindings of `crates/hushos-core` (`com.hushos.core`) and `crates/hushos-client` (`com.hushos.client`: the feed of each family folder, `data/drive/AreaIndex.kt`; the own drive's still follows its own code), and the one library both are in (`crates/hushos-native`); `:app` is the app.
- The app is on Google Play (the iPhone app is on the App Store).
- The repository's root `AGENTS.md` applies here too.

## Build and run

```sh
bun run core:android    # Rust -> core/src/main/jniLibs and the generated Kotlin (needed once, and after any change to the crates)
bun run android:build   # debug APK
bun run android:run     # boots the Pixel_9_API_36 emulator if needed, installs, forwards ports, launches
bun run android:device  # shrunk release APK, installed on a USB-connected phone
bun run android:release # shrunk release APK only, to sideload
bun run android:bundle  # signed App Bundle for Google Play (scripts/bundle-release.sh)
```

Toolchain on this Mac:

| Tool   | Where or which                                           |
| ------ | -------------------------------------------------------- |
| SDK    | `~/Library/Android/sdk` (platform 37.2, build-tools 37)  |
| NDK    | 30, the `ndkVersion` in `app/build.gradle.kts`           |
| JDK    | 21 at `/opt/homebrew/opt/openjdk@21`                     |
| Gradle | 9.9 through the wrapper                                  |
| AGP    | 9.5, with built-in Kotlin: do not apply `kotlin.android` |

`core:android` records the NDK it built the libraries with beside them (`core/src/main/jniLibs/.ndk`). Packaging (`checkCoreNdk`, or `checkDebugCoreNdk` for debug, before every `merge*NativeLibs`) stops when the libraries are missing, or the file is missing or names another NDK than the pin, so after an NDK change run `bun run core:android` once before `android:build` or `android:release`.

- A fresh worktree has no `local.properties`. The dev tools then need `ANDROID_HOME=$HOME/Library/Android/sdk`.
- Run the unit tests on JDK 21. On JDK 26, Robolectric 4.16 failed every test with "Unsupported class file major version 70"; the 4.18.1 the catalog pins has not been tried there.
- `adb reverse tcp:5173` and `tcp:9000` let the emulator reach the web dev server and Garage on the host as localhost. The run script does it.
- The debug build talks to `http://localhost:5173`, which reaches the host through `adb reverse` (a USB phone too). The release build talks to `https://hushos.com`.
    - `defaultOrigin()` in `DriveViewModel.kt` reads the build type's `BuildConfig.DEFAULT_ORIGIN`.

### Real phones and release builds

- On the phone: enable Developer options and USB debugging, plug it in and accept the debugging prompt.
- Then `bun run android:device` builds the shrunk release APK (6.6 MB against 77 MB for debug) and `adb install -r`s it.
- `bun run android:release` only builds it. Sideload it from `apps/android/app/build/outputs/apk/release/app-release.apk`.
- R8 needs the keep rules in `app/proguard-rules.pro`: JNA and the generated `com.hushos.core` and `com.hushos.client` bindings are reached by name.
- Release builds are signed with the upload key from `apps/android/keystore.properties` or the `HUSHOS_UPLOAD_*` environment variables.
    - Without a key they fall back to the debug key, so a shrunk build still installs on a phone.
    - Play refuses a debug-signed bundle, and `scripts/bundle-release.sh` refuses to build one.
    - `docs/release/signing.md` and `docs/release/google.md` have the steps.

### Emulators

- If the emulator window ignores keys and buttons, it was started from a background shell. Quit it and start it from Android Studio or your own terminal (`emulator -avd Pixel_9_API_36`).
- `adb shell input text` into a focused field, then tapping the next field, mixes the two.
    - Move between fields with keyevent 61 (Tab) and submit with 66 (Enter).
- The foldable is `HushOS_Fold` (pixel_fold, android-36 google_apis arm64) in `~/.android/avd`.
    - avdmanager writes to `~/.config/.android/avd` unless `ANDROID_AVD_HOME` is set.
    - `adb emu fold` / `adb emu unfold`; `adb emu posture 2` is half open (`3` flat).
    - Rotate with `settings put system user_rotation`.
    - It has two displays: `screencap -d` the inner (`4619827259835644672`) or outer (`4619827551948147201`) one.
    - Folding locks this emulator whatever `fold_lock_behavior_setting` says: swipe the keyguard away.

## How it fits together

- The session, the remembered device and the origin live in `EncryptedSharedPreferences` under an Android Keystore master key.
- The provider runs in the app's process and reads the same file.
    - A missing session becomes `AuthenticationRequiredException`. The system shows it as a sign-in affordance that opens the app.
- `Vault` mirrors the iOS one:
    - keys opened on demand;
    - a node-to-parent index in `filesDir`;
    - downloads and uploads chunk by chunk through the core;
    - thumbnails as JPEG at upload, a video's from its frame a second in (`VideoFrame`, at most 30 seconds).
- `HushOSDocumentsProvider` serves roots, children, recents (from the change feed), open (download to cache), write-back on close (a new version), thumbnails, create, rename, move and delete (to the trash).
- Writes use `workspaceOf(parentId)`, so an editor can add to a shared folder.

### Main files

Paths are under `app/src/main/kotlin/com/hushos/app/`. Packages follow the folders.

- `data/` by feature: `account` (sign-in, two-step, identity, settings marks), `vault`, `trust` (contacts, pins, the guard), `families`, `drive` (API, mirror, catalogue, links, offline), `transfers` (uploads, saves, file tools, archives), `photos` (the photos' index, and which of the phone's photos still have to go up), `editor`, `platform` (app links, notifications, problems).
- `ui/` by surface: `account`, `drive`, `sharing`, `viewers`, `families`; shared pieces (`Components`, `Theme`, `Adaptive`, `Screens`, `HushOSApp`) stay in `ui/`.
- `TransferQueue.kt`, `FamilyWalkWork.kt`, `PushTokens.kt` and `TransferNotices.kt` stay in `data/` (package `com.hushos.app.data`): the manifest names `RetryReceiver` and `PushService` by class, and WorkManager stores its workers' class names on the phone, so moving them would drop queued work on update.
- Tests mirror the packages under `app/src/test/kotlin/com/hushos/app/`.

| File                                                       | Role                                                                                                  |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `data/drive/Mirror.kt`, `data/drive/Catalogue.kt`          | SQLite mirror of the feed (nodes, cursors) and the catalogue built from it                            |
| `data/transfers/WriteBacks.kt`                             | Other apps' saves through the provider: one slot per file                                             |
| `data/TransferQueue.kt`                                    | WorkManager transfer jobs, failed rows, sweeps                                                        |
| `data/drive/Offline.kt`                                    | Keep downloaded: private storage, one folder per version                                              |
| `data/drive/KeptStore.kt`                                  | Kept files sealed on the disk                                                                         |
| `data/drive/KeptReadable.kt`                               | What an earlier HushOS kept readable: opening it by its entry, and sealing it                         |
| `data/photos/PhotoFinder.kt`, `data/photos/PhotoList.kt`   | Which photos still have to go up, and this phone's list of what it sent; nothing calls it yet         |
| `data/vault/BackupUploads.kt`                              | Photos sent in batches, held to who may open the folder; nothing calls it yet                         |
| `data/photos/BackupRun.kt`                                 | One run of photo backup to one folder, from the first look to the last photo                          |
| `data/photos/PhotoBackup.kt`                               | Photo backup's job, what the phone allows it, and the person's choice; no screen writes that yet      |
| `data/photos/BackupSeen.kt`                                | What a run found, kept for the screens; `BackupFound.says()` picks what is said                       |
| `data/photos/BackupDesk.kt`                                | All the backup screens ask for and change; `ui/photos/BackupPages.kt` only draws it (`OPEN` is false) |
| `data/photos/PickedFolder.kt`                              | The photos in a folder picked with Android’s own picker, without a permission                         |
| `data/drive/FamilyKeeps.kt`                                | Keep on this phone for family folders: the job, and what a folder's feed says of a kept copy          |
| `data/drive/KeptRemovals.kt`                               | What must leave the phone of a family's kept copies, on disk until it has                             |
| `data/drive/Links.kt`                                      | Owner link views, `PublicApi` without a cookie, `LinkVault` for a visitor, `Reports`                  |
| `data/trust/Contacts.kt`                                   | Pins, owned shares, shared-by-me rows; mirrors `packages/drive/src/trust.ts`                          |
| `data/vault/Rotation.kt`                                   | Re-keying a subtree when a share is revoked                                                           |
| `data/account/OwnIdentity.kt`                              | Opening and upgrading this account's identity; `OpenedIdentities`                                     |
| `data/trust/ContactGuard.kt`, `data/trust/ContactTrust.kt` | The contact guard and the trust acts over it                                                          |
| `data/vault/Vault.kt`, `data/vault/VaultFamilies.kt`       | The vault and its family write path                                                                   |
| `data/transfers/Reservations.kt`                           | The upload reservation ledger                                                                         |
| `data/families/`, `data/FamilyWalkWork.kt`                 | Families: sync, guard, sessions, join, check, manage, removal, walks, uploads, plan; the group routes |
| `data/transfers/SaveTargets.kt`                            | Save to HushOS targets, family folders included                                                       |
| `files/ProviderFamilies.kt`                                | Family roots in the Files app                                                                         |
| `ui/Screens.kt`, `ui/sharing/LinksUi.kt`                   | Main screens; share sheet, link browser, report dialog, contacts sheet, phrase grid, `PeopleSheet`    |
| `ui/sharing/ContactsUi.kt`                                 | `ContactStepSheet`                                                                                    |
| `ui/Adaptive.kt`                                           | Window-size frame decisions                                                                           |
| `ui/viewers/MarkdownViewer.kt`                             | The in-app Markdown viewer                                                                            |
| `ui/viewers/ImageViewer.kt`                                | The in-app viewer (images, videos, PDFs, text, tables), paged with a swipe                            |
| `ui/viewers/ReaderPage.kt`                                 | Text and tables to read: which files, and how their bytes show                                        |
| `ui/families/Families.kt`, `ui/families/FamiliesModel.kt`  | Family screens and their model                                                                        |
| `ui/account/SignupScreen.kt`                               | Creating an account in the app                                                                        |

## Design rules

- The UI uses Material 3 Expressive with Alpine, the HushOS tokens (`packages/tokens`, generated as `com.hushos.tokens`), in `ui/Theme.kt`.
    - Light, dark, and a high-contrast pair of each that follows Android's contrast setting.
    - Roles Material has no slot for are read through `Alpine.colors`.
- Material 3 Expressive APIs need the 1.5.0 alpha line; the stable 1.4.0 hides them.
- A `Surface` in `HushOSTheme` paints the background, and `values-night/themes.xml` gives the window a dark theme.
    - Without both, dark mode showed grey text on white.
- Nested screens pass `contentWindowInsets = WindowInsets(0)`, because the outer Scaffold already pays the navigation bar inset.
- `SegmentedButton` must be called inside `SingleChoiceSegmentedButtonRow` unqualified: it is a member of the row scope.
- A dialog that renames something uses `NameField` (`ui/Components.kt`): the keyboard up and the name selected, a file's without its extension, as on the iPhone. The keyboard's tick saves, under the same condition as the button. A plain string puts the cursor before the name.
- Compose dialogs shift up when the keyboard opens.
    - Read positions again after typing.
    - Hide the keyboard with Back (not Escape, which dismisses the dialog) before tapping a dialog button.

### Foldables and large screens

- `ui/Adaptive.kt` decides the frame from the window in dp (`navKind`, `tabletopSheetMax`, tested in `AdaptiveTest`):
    - the bottom bar below 600dp wide, below 480dp tall, or in tabletop;
    - the collapsed `WideNavigationRail` from medium;
    - its labels from expanded, until Info beside the list would leave the list under 360dp (the Fold opened flat: the rail folds to icons while Info is open).
- `Main` draws it through `NavigationSuiteScaffoldLayout` with the app's own bar and rail. The bar is the phone's unchanged `NavigationBar`.
- The tabs sit inside one `SupportingPaneScaffold`, so every window size has the same composition tree.
    - A fold, an unfold or a resize finds each screen's saved state where it left it.
- Never add a size-dependent branch around a screen: its `rememberSaveable` keys change and the folder, selection and sheets reset.
- Info is the navigator's Supporting destination (`rememberSupportingPaneScaffoldNavigator<String>`, the item id; saved across configuration changes).
    - Beside the list while the directive has two partitions: expanded, or book posture, where the panes split at the hinge.
    - Otherwise `Main` draws `InfoSheet`.
    - A person's name in a line about them is the core's `shown_name` (one line, 64 characters, nothing invisible or that turns what follows) and their address `shown_address` (the same, whole). `Trust.of` and `FamilyLines.name` clean them once for every sentence, `writerName` for Info's "Added by"; what a check looks up stays as it was served.
    - Photo details (`data/drive/PhotoDetails.kt`, `Vault.photoInfo`; `ui/drive/PhotoDetailsSheet.kt`), one row in Info, take its place once pressed: read by the core by range only then, the `RunControl` cancelled when they go or the session changes, held in the composition alone and under a `ViewerMark` taken before the read (`photoMark`, `photoRefusal`), asked again at each of `familyRevocations()`, as the viewer's pages are. The manifest's `queries` name `geo:`, so Open in Maps can say when no app takes it.
- `ItemActions` hands Info to `LocalInfo` instead of drawing it. `Main`'s own sheets provide no `LocalInfo`.
- Share and Tags from Info are `Main`'s `infoSheet`, so they survive a fold too.
- Info closes only on a removal the server confirmed (`infoLookup`):
    - the row held but not `NodeCache.live` (trashed, or a trashed folder above it in its own workspace);
    - `NodeCache.gone`: trashed from here, a feed tombstone, or a purge;
    - its workspace no longer among the listed shares;
    - for a received share's item only, its absence from the list its own parent shows after a refresh (`missingFromShareList`).
- `NodeCache.gone` is marked by `remove`, never `forget` (which drops a row to be read again). It is marked per workspace and node; once Info has shown a row it asks only about that workspace's node.
- `missingFromShareList` is a decision for Info alone. It never removes or evicts a cache row.
    - Versions that did lost trashed rows from the Trash and brought concurrent removals back. Trash, tombstone and purge keep `remove`.
- Only explicit folder refreshes count (`refresh`, a pull, or a first load of the folder the item is in now: `ParentRefresh`).
    - The reloads after a write or a settle don't; that only leaves Info open.
- A row merely absent (a rotation's `forgetRows`, a catalogue update reopening it) keeps the last one shown. One this process never held (after a restart) is looked up once.
- Residual: in a received share, a folder above Info's item trashed elsewhere leaves Info open until it is closed.
    - The item's own parent still lists it, and the owner's feed never reaches this device.
- In tabletop, `Sheet` bounds its content to the space below the fold, less what Material lays out around it (handle, bottom inset; `sheetContentMax`).
    - Never bound the sheet's own modifier: it sits ahead of Material's anchors and would open a full sheet at the top of the window.
    - Everywhere else `Sheet` bounds its content to the space below the status bar, and takes no top inset: Material's grows the sheet as it rises under the bar, its anchor moves with it, and no press lands. Device test: `SheetDeviceTest`.
    - With the keyboard up the limit is the status bar again (`sheetLimit`).
    - A sheet that opens while the keyboard is up or leaving never rests half way: that place goes with the keyboard, and Material throws.
- Continuity across a configuration change:
    - sheet and dialog targets, typed passwords and links, and upload questions are `retain`ed (Compose runtime-retain: kept in memory, never written to the saved-state bundle);
    - ids and choices without names are `rememberSaveable`.

### Windows

- The app switcher shows a blank page for HushOS (`RecentsPicture`, `ui/WindowPrivacy.kt`), whichever activity it is.
    - From Android 13, `setRecentsScreenshotEnabled(false)`: no picture is kept, and screenshots inside the app work as always.
    - Android 11 and 12 are best effort, from the pause on: only `FLAG_SECURE` does it there, held from the activity's pause until it is back, and the picture may be taken earlier. Not tried on a device or an image that old.
    - Opened straight from HushOS, the switcher shows the app itself, still running; the blank page is what's kept once it is behind another app or the home screen.
    - Claim no more than that anywhere: the app switcher is covered "on Android 13 and later".
- `FLAG_SECURE` is held, never set: `SecureFlag.hold` and `release`, by name. It goes when nobody holds it, so a page of secrets and a pause don't take each other's away.

## What the app does

The same four tabs as iOS: Home, Files, Shared and Settings.

### Home and Files

- Home has search and a tags row; Manage, its last chip, opens `TagsScreen` (screen "tags").
    - One list over every place (`FamiliesModel.tagPlaces`), a tag's items behind a tap, and New tag, which asks where it is used: the place chosen decides who sees it, so one that goes while the sheet is open leaves nothing chosen, never another place.
    - From an item's own tag sheet it opens in a sheet with `browse = false`: a tap there would lead away from the item.
    - A row leads with where it is (`DriveViewModel.placeOf`, search's words) and says nothing of it until the folder's name is known, never "In Files" for a folder it can't name.
    - On this phone is there once something is kept.
    - Upload files stands in for all of it only for someone with nothing anywhere (`DriveState.nothingYet`): never with an empty drive and something kept, or a tag. Tests: `OnThisPhoneTest`.
- Tags come from two kinds of list (`data/drive/Tags.kt`): this account's, under its workspace key and kept sealed in the mirror, and each family folder's own, the family's, sealed and opened only by the area ledger (`seal_document`, `open_document`: the folder's write and read key versions, never an older key) and never kept on the phone.
    - A family tag write is a family write (`writing`, `familyTarget`, the final gate): refused before any request while the folder can't be written here. One that meets a key change this phone hasn't caught up with throws `TagKeysMoved`; `DriveViewModel.editTags` syncs the family once and tries once more.
    - Home's tags row and the tag manager group the lists by place ("My files", "<family> › <folder>"); same-named tags in two places stay two tags. Tests: `FamilyTagsTest`.
- There are no type chips. Search's kind words (`data/drive/ItemKind.kt`, the web's split) find "photos", "videos", "documents" and "folders".
- Files has search, tag filters and a + button. Its menu is a sheet (`AddButton`), in the iPhone's order, Paste last.
- Names are listed as the phone's language sorts them, numbers by their value (`data/drive/NameOrder.kt`, ICU's numeric collation, as the web's), the one order every list of rows uses. Lists sort as they are drawn, so a row's collation key is made once, where the row is opened (`Opened.nameKey`), and `sortItems` asks the core for a kind once per type of file. 20,000 names in a debug build on a busy emulator: 100 to 500 ms for the keys, then about 5 ms for a list already in order and 20 to 55 ms by kind.
- A selection is the picked rows the list shows, search hits included, each judged by its own place. What takes a folder whole (Copy, Move, Trash, Compress, Save a copy) leaves out what is picked inside it (`withoutInside`), and the Move picker keeps the rows it was opened for (`standing`), closing once none is left.
- Long press opens the item sheet, whose first row is Select. The FAB also offers "Select items".
- Selection shows a contextual bar for copy, cut, move and trash.
- A paste bar shows while the clipboard holds items. It refuses a cross-drive paste.
- Same-name uploads ask: replace, keep both, or skip.
    - A pick (`DriveViewModel.Pick`) is sorted on the rows on screen, which may be the device's own. In this account's own drive the feed is then pulled and the folder listed again (`catchUp`, for `CATCH_UP_MS` at most, the pick waiting on the panel; offline or failing, the rows as drawn stand). Each copied file's name is settled just before it is queued (`nameNow`): one a file there has, or one on its way there (`PendingUploads.namesInto`), takes the next free name.
    - A picker's result can come back before Files' top folder is known (Android stopped the app behind the picker): it waits for that, in the same session only (`DriveViewModel.intoFolder`), for `TOP_FOLDER_MS` at most, then says nothing was added.
    - A pick's files are queued only under the vault and session it was made under, and it says one notice, once its uploads are queued and its questions answered, cancelled, or left with their screen.
    - A session that ends by itself while they are copied (a bare 401) leaves their rows to its account's next sign-in (`TransferQueue.expect`). What has no row, a share's files or a picked folder, is said to have stopped (`sayStopped`), never after a sign-out.
    - A photo or a scan has no pick: it goes up as before, unchecked.
- Keep downloaded lives in `data/drive/Offline.kt` (private storage, one folder per version), with an Offline section on Home.
    - The item sheet scrolls; Keep downloaded sits right under Rename, so it is reachable without scrolling.
    - On this phone lists a kept folder's files as kept (one flat list, from their records) when the session can't open the folder in the tree: a family's or a share's without a connection. A file there has no removal of its own (`removedAlone`), since that would take the whole folder; the folder's is in the page's bar.
    - Family folders: [Kept files of family folders](docs/families.md#kept-files-of-family-folders).
- `KeptStore` keeps files sealed (`kept/`, docs/phone-lock-design.md section 3). Changes run under `FamilyCopies.LOCK`.
    - Every question has three answers: there, none, can't tell. Only "none" lets a key or a list be begun, and "can't tell" deletes nothing.
    - What is to go is written into `kept/going` (ids, in clear) before its first file is deleted, and `finish` runs before every other change. Never delete a pair any other way. A pair the list doesn't name is adopted at the next start, never deleted.
    - What clears up after a keep given up (`Offline.dropUnrecorded`, `TransferQueue.dropCutOff`) takes that keep's own file, in its own drive, and no part something is writing now. It never puts the last whole copy of a kept file into `going`: a change of the list that failed may have sent the version the list names, and then the newer pair is what brings the file back.
    - What the last account's kept files left behind stands under a mark (`KeptOwed`, `files/kept-owed`), on the disk before the first of them is deleted and gone after the last. It holds up nobody's sign-in. While it stands nothing kept is listed, found, opened or begun; every way in asks `isOwed`, and whatever puts something there asks under `FamilyCopies.LOCK`. It is tried again at each sign-in, start, look at what is kept and keep, and only `KeptOwed.clear` takes it away. A disk that won't take the mark deletes nothing kept and lets nobody sign in (`AccountStore.claim`).
    - What a start's check (`KeptLists.start`) finds that can't be opened here stays until the person removes it (`Offline.unopened`): on On this phone, a file the list names says so in its own row, and the others are one row with how many they are. Remove needs neither a key nor a list, and takes only those versions. A kept key that doesn't open is replaced once the last kept file is gone.
    - What an earlier HushOS kept readable (`offline/`, `KeptReadable`) is opened only by `KeptReadable.file`, for an entry of the list, never by where a file lies. `seal` seals it one file at a time, compares what the disk gives back, has the list say so, and only then deletes the file; the folder goes once nothing in the list is marked. Nothing is written into it any more.
    - A field added to `KeptList` raises its version.
    - Its paths are ids alone (`KeptPlace`). The iPhone's and Android's are twins, with the same tests: change both.

### New folders and uploads on screen

- A new folder and a queued new file are drawn at once in their folder as a `PendingRow` (`DriveState.creating`, `adding`; `PendingNodeRow`, `PendingTile`): dimmed, "Creating" or "Uploading", no tap, selection or menu, never in `folders`.
    - A folder's row is replaced by the create's own answer before the feed is pulled (`write(answered =)`); a refusal removes it and the alert says why. It carries its node from before the create is sent (`onMinted`), so a folder a sync brings before the answer is drawn once. In a folder whose first listing is still out, the answer waits in `DriveState.ahead` (as any write's answer does until a listing begun after it), drawn over the loading rows with what is pending (`aheadOfFirst`; never over a family's words), and joins the listing when it lands unless the listing has that node, readable or not (`with`). A family's clear, a replaced vault and a move to the trash take it.
    - Upload rows are `PendingUploads`: the account's own (this account's jobs only, dropped whenever the vault is replaced), made at a job's first look, a fast job first seen landed too when this process queued it (`TransferQueue.queuedHere`; an earlier process's landed job gets none), read again at a sign-in, on the main thread only, never rebuilt from the panel or what WorkManager still holds. A row learns its node from the job: its output once landed (`UploadOutput.NODE`), before that `BegunUploads` as the server took the begin, or its progress. The watch of the queue starts over with every change, so it may hear the progress only after the file is drawn. A row of that node drawn in the folder hides it (never by name; `pendingIn` reads the folder's rows only when a row has a node). A failure or a cancel removes it, and the panel's failed row says why.
    - A landed row goes (`settleLanded`, `PendingUploads.accounted`) once its node is drawn in its folder, or once that folder's newest answer (`DriveState.listedSince`: a listing, or that the folder is gone) was asked for after a pull of the feed that was itself asked for after the landing: a file not in it was moved, trashed or deleted since, or the row never learned its node. A pull or a listing already under way when it landed settles nothing, nor does one that failed: the next live sync lists that folder again (`waitingOn`), and one the server says is gone loses its rows. A folder not listed yet keeps its rows; a family no longer admitted here takes its landed ones (`admitsFolder`).
- A landed upload pulls the feed once and lists only the folders `landingFolders` names: a job's own folder, and for a family folder's new version every family folder drawn (another member may have moved the file, and the job doesn't say where it went). A job without the tag (a keep, a save from another app, one queued by an earlier version) still redraws every folder, and is waited for. Nothing of it lands in a session that replaced the one it began in.
- New nodes' key epochs (`Vault.newEpoch`): 1 in this account's own drive, without a request (a personal drive answers 1 to n and takes any epoch to `LOW_EPOCH_MAX`); a family folder or a share still asks just before each node is made. No pool: an epoch held ahead could predate a key change another device has begun. Tests: `NewNodeEpochsTest`, `WritesShownTest`, `FamilyPendingRowsTest`.
- `adb logcat -s HushOS.write` (`WriteMarks`): `create:submitted`, `create:row-shown`, `create:confirmed`; `upload:queued`, `upload:row-shown`, `upload:begin`, `upload:completed`, each with the time since the first. `row-shown` is said once per row, when the row is placed in view (`Modifier.pendingShown`: a lazy list composes and measures rows ahead of its viewport but places only those in view), and may be said again only for a new row (`rowRetired`). A span ends on every end: confirmed or failed, completed or failed (the worker), cancelled (`TransferQueue.cancel`, or the queue seen cancelled or failed).
- `adb logcat -s HushOS.family` (`FamilyMarks`), each with its time: `Family rows`, from a family folder's screen to its rows (`held` when they were in memory); `Build family index`, its feed read from the start and opened; `Check family`, one check. The same spans are in a trace. They never name a family or a folder.

### A version no longer served

- A 426 (this version is below the server's minimum) is `Problems.OUTDATED`, from the drive, a family's read or what a write asked for first: Update and a button to Google Play, or to the releases on GitHub for a copy Play didn't install (`updatePage`; the keys differ). Never the session's end.
- Once the server itself says it serves this version no more (`AppUpdate`: asked without a session, kept with the session's encrypted preferences), `UpdateScreen` takes the tabs' place. Every menu then offers only what works on the phone (`FolderCapabilities.of(…, updateOwed)`).
- An upload that stopped for it keeps its file and waits (`FailedTransfer.waits`): `TransferQueue.goOn` sends it once the version is served. By that mark, never by the row's words. One refused alone keeps its Retry.
    - A job sent on from a row names it (`after:<row>`), and a queued copy has one row (`FailedTransfers.record`): however that job ends, its end is the copy's, and only the person sends it again (`passedOn`). One that broke off says nothing: where it was going is in the note beside its copy (`WaitingCopies.note`), or, for one 1.16.0 left without a note, said by the job it was sent on from. One cancelled whose copy is still here has a row to be removed (`cancelledHere`), never a sweep's new job.
- A file for a folder in somebody else's drive, which no job can open, is kept in the queue the same way (`TransferQueue.hold`: its note names the drive, told when the pick is made) before the first of a pick is sent, whichever of its folders that is for, and the open app sends it (`sendHeld`). Whatever stops it, the app's end included, leaves it a row with Retry (`FailedTransfer.intoShare`): never a job, and only the person sends it again. Who holds one and goes says so (`leaveHeld`), for the screen that is open by then.
    - It goes into the very folder noted, by drive and id, and over the file it replaces only while the folder still lists that at the noted version (`Vault.uploadKept`). Its reservations are under its own key, so a Retry asks what became of the last try before it sends anything.
    - Whose folder files are added to is told once, as the picker, camera or scanner opens, by what its screen shows (`UploadPlace`, kept in `AddMenu` over the app's stop, one for each launcher, without the folder's name). `Pick.place` takes it through copying, the same-name questions and a picked folder's own folders, never looked up again by an id another drive may have too. The names a pick is compared with are that drive's folder's as well (`uploadPicked`). An answer with nothing noted goes nowhere: that is said, and a photo or a scan gets a row.
    - The names of files still on their way are kept by the folder's id alone (`namesInto`): one waiting for another drive's folder of that id gets a new file a "(2)" it didn't need.
    - What the queue holds for the own drive, and an edit's upload, name their drive as well (`TransferQueue.runUpload`'s `drive`).
- The sign-out question counts what is nowhere else (`TransferQueue.unsent`), by what is on the disk. Sign out waits for the count; one that can't be read, a save's slot included, says files will be lost.
- A key change refused for it stays owed, and is said until read at the stop and at the next start (`StopWords`, `KeysNeedUpdate`): `UPDATE_TO_FINISH`, since the app goes on otherwise. By the refusal, never by the item's name, which may not open here. Every other change owed is still asked.

### Items that don't open

- One item whose envelope doesn't open (damaged, sealed by a changed client, a later format) is that row's problem. `Vault.list` and `LinkVault.list` open each row by itself and answer `Listed`: `rows`, and `unread`, the ones that didn't as they were served. `strict` (Compress) still refuses the whole listing.
- `DriveState.folders` holds only opened rows, so no picker, name check or action meets an unread one. `DriveState.unread` is drawn after them (`UnreadableRow`, `UnreadableTile`: the web's "Unreadable item", no tap or selection). Where the folder on screen may be changed, its ⋮ or a long press offers Move to Trash alone (`Vault.trashUnread`: by id, in the workspace it was listed in, nothing sealed; its Undo is `restoreUnread`). My files' Trash counts it as missing (`ownTrash`), and Empty Trash takes it. Write both through `DriveState.with`.
- `NodeCache.unread` keeps them without a key. `Vault.resolve` throws `ItemUnreadable` for one, never `NotFound`: `NotFound` drops kept copies and owed key changes. What lies in a share that doesn't open now is refused in that share's words (`ShareMount.refusal`), by a download, Keep on this phone of a folder in it, that folder's job and an upload into it alike. An unread row's parent and trashed mark still count when climbing the tree (`NodeCache.live`, `catalogueAll`).
- A kept copy of this drive or a share goes only by `Vault.keptGone` (a trashed row, a tombstone, the server's own 404: `NotFound.answered`, given again once the drive or share it is in was served; anything unclear throws `Unreachable`, for the job to ask again) or once its whole kept folder lists without it (`leftFolder`); a family's by `forgetByFeed`. The workspace asked is the copy's own: an entry without one recorded is never judged by this drive's answer to a request.
- A key change opens its item and the folders above it (`openChain`), never what is beside it, and goes past what it can't seal below (`rotateSubtree`, `walkFamilyFolder`): the rest get their keys and it ends as not finished.
- A key change can end on another device while this phone walks it: a batch or a look then answers 404, or nothing. `rotateSubtree` asks the drive again (`endedElsewhere`, `GET /workspace`): over, it ends here too and is owed no more; still running, or no answer, it stays in `PendingRotations`. Only the server’s own `rotation: null`, about this drive, says over (`DriveApi.runningRotation` throws on anything unclear). The rows are dropped whoever sealed them, so the catalogue goes `IDLE` first; who was left out (`skipped`) is said only of nodes the server took from this phone (`ok`). One running before the stop answers for nothing (`Vault.rotateInTurn`, `Entry.began`): it is finished first, wherever it ends, and a change of this phone’s own follows. Never loosen that: a stop wrongly crossed off leaves the person stopped with keys that open the folder. Tests: `KeyChangeElsewhereTest`.
- What `PendingRotations` holds is tried again after a sync that reached the server (`DriveViewModel.finishRotations`), and in the hourly family check while the app's vault is open behind it (`FamilyWalkWork.run`): no timer and no job of its own. `OwedRetry` spaces the tries of each item as the iPhone's does. Tests: `StoppedAccessTest`, `DriveViewModelTest`, `FamilyWalksTest`.
- An upload into the own drive the server refuses for a key change (409 `rotating`) waits as a family’s does (`FamilyUploads.waitingOutKeyChanges` in `TransferQueue.runUpload`): half an hour from the first refusal, the folder listed afresh, or the file replaced read again by its node wherever it is (`FamilyUploads.served`), and sealed again at each look. What an upload has settled is one record beside its contents (`SaveRecord`: `save.json` in the upload’s folder of the queue, `<id>.save` for a save in a file’s slot): the version it goes over, and since when it waits. A replacement, a family’s too, goes over one version alone: the one the person chose, or the one its first look found, written before anything is sent. A newer one refuses it (`FamilyUploads.notMoved`). The record belongs to that save, never to its slot, its job or its wait: it goes only with the contents (landed, dropped, signed out), so a Retry goes over the same version, and only the wait starts afresh (`waitEnded`). A save a rebuild keeps aside takes its version with it (`WriteBacks.Target.replaces`). It is written only for the account the job runs for (`forItsAccount`). A record that is there and can’t be read refuses the upload (`SaveRecord.UNREADABLE`), and one kept aside with such a record is held to a version no file is at (`LOST`); a version that can’t be written as a replacement is queued drops the copy and leaves a failed row. A file this process holds no row of is looked up once (`FamilyUploads.served`), and that answer’s version is the one: never `resolve` and then another look. Any other write refused so says the server’s own words (`Problems.KEY_CHANGE`).
- Copies and moves of a folder do the rest and say what was left (`CopiedInPart`, `folderStayed`).
- A move takes only the row its folder serves now, opened (`servedNow`, `list(served = true)`), never an older one held here: the server deletes the source. `moveOf` names that row's `changeSeq` too, so a file renamed or moved since is refused `stale` (`data.move`) and stays. Only an answer with `data.move` is about that file (`true`: it changed; `busy`: another upload of it runs); any other `stale` is the destination's key, looked up again once (`movingInto`). A source folder goes to the Trash only when every folder the last look finds was made at the destination (`onlyFolders`).
- Tests: `DamagedItemTest`.

### Scan document

- Scan document in the add menu is Google's ML Kit document scanner (`play-services-mlkit-document-scanner`).
- Play services runs its camera and screens; HushOS asks for no camera permission.
- It hands back one PDF, which `DriveViewModel.uploadScan` uploads.
- A phone without Play services, or an emulator image without them, gets a notice instead.
- The library's own usage logging to Google is cut off by removing Datatransport's `cct` backend in `AndroidManifest.xml`.
    - Logcat confirms it as `TransportRuntime: Transport backend 'cct' is not registered`.

### Notifications

Design: `docs/devices-design.md` 5; as built: the same document, 13.

- FCM only, without the Google Services plugin or `google-services.json`: `data/PushTokens.kt` sets Firebase up from `BuildConfig.FIREBASE_*`, which come from the Gradle properties `hushos.firebase.projectId`, `appId`, `apiKey`, `senderId` (or `HUSHOS_FIREBASE_*`).
    - A debug build without all four has no notifications, and Settings hides the row.
    - A release build without them fails (`assembleRelease`, `bundleRelease`), and `check-bundle.sh` refuses a bundle whose manifest says `com.hushos.push.configured` false.
- `FirebaseInitProvider` is removed, FCM auto-init is off and `firebase_data_collection_default_enabled` is false in the manifest, so nothing reaches Google until "On this phone" is turned on. Datatransport's `cct` backend (see Scan document) also drops FCM's delivery metrics.
- Token steps (the token, its deletion) run on one serial executor (`PushTokens.steps`), so a quick off-then-on never registers a token about to be deleted.
- `data/platform/PushNotifications.kt`:
    - `PushRegistrar`: register, turn off and settle hold `turn`; `forget` (the wipe) moves a generation under `state`, and every write of the registration happens under `state` only while its session is still signed in and the generation hasn't moved. Tests: `PushRegistrarTest`.
    - The registration (handle and `deleteSecret`) is in `Shared`'s encrypted preferences; a write that isn't committed deletes the new handle at the relay. Retired handles wait in `push-pending-deletions` (not account data) until their relay answers 204 or 404, retried at every start.
    - `catchUp` lists `GET /api/notifications` when the app opens or comes back; event ids shown are in `push-seen.json` (an account file).
    - The words, the tag and which relay may be used are the core's (`notifications.rs`): only `https://push.hushos.com`, or in a debug build `localhost`/`127.0.0.1`, and `10.0.2.2` only on the emulator. A sharer is named by the pin's name only.
- `PushService` checks the tag, fetches the event and posts within 9 seconds, else the fallback. Channels: Security (high), Shared with you, Families, Other activity (low, the fallback); notices and channels `VISIBILITY_PRIVATE` with a public version reading "New activity in HushOS"; local only. Whether a locked phone shows the private version is the person's lock-screen setting, not the app's.
- `POST_NOTIFICATIONS` is asked from the switch (`ui/account/NotificationsScreen.kt`) and once per account by the app itself (`AskForNotifications` over `data/platform/PushAsk.kt`):
    - from `Main`, once it has settled with the window's focus, so never while a sheet or dialog (each a window of its own) is up. `PushAsk.read` reads the server's settings and changes nothing; losing the focus cancels the effect, and the mark is set on the main thread right before the question;
    - only on a server with notifications and a usable relay, where notifications are allowed already (before Android 13, switched off since, or a sign-out and back in) the app asks in its own words instead (an `AlertDialog`, "Turn on notifications?", Turn on / Not now), and only Turn on registers;
    - the record is `push-asked.json` in the app's files (an account file) with the marks `ASKED`, `RETRY` (a yes whose registration failed, made once per start: `PushAsk.retried`) and `DECIDED` (the switch, either way), changed only by compare-and-set. The relay waiting for the answer survives a rotation (`rememberSaveable`). Tests: `PushAskTest`.
- `AccountStore.of(context)` calls `PushNotifications.forget`: the registration goes, its handle is held for deletion, the push notices are taken down and the FCM token deleted.
- Taps reach `MainActivity` as `com.hushos.app.push.OPEN:<devices|shared:false|families|app>`, written and read by `PushOpening` (`data/platform/PushNotifications.kt`, iOS's `PushOpening`).
    - A `family-waiting` event carries its family and who waits (`PushEvent.waitingUserId`, null on older events) as the intent's `GROUP`/`WAITING` extras (`PushOpening.LetIn`), lowercase UUIDs only; anything else opens less (the families, or the app as it was).
    - Like the web's deep link, only the family the account is in opens Let them in (`noticeLanding`, route 2 read first if it hasn't been): a notice for another family lands on the account's own family page (or Settings when it is in none), the person named ignored.
    - The tap's request is `letin:<group>:<waiting or nothing>`: Settings opens the family's page at its people (`SettingsScreen`, `PushOpening.fromRequest`) and `FamiliesModel.openLetIn` keeps the ask (`letInOpening`) until the family's waiting list is read, then opens Let them in for whoever `letInTarget` picks (the one named, or with none named the oldest who can be let in, never someone `inFamily`). Nobody waiting any more: the page as it is. A family this account doesn't manage drops the ask (`dropOpening`).
    - Tests: `PushOpeningTest`, `FamilyManageTest.aTappedNoticeOpensLetInForTheRightPerson`, `FamilyManageModelTest.aTappedWaitingNoticeOpensLetInForWhoItNames`.

### Two-step sign-in

`docs/two-step-design.md` 4 to 6, and 12. `data/account/TwoStep.kt` holds the requests and the rules; `ui/account/TwoStepPages.kt` what Settings shows, `ui/account/TwoStepScreen.kt` the pages that change it and the step's fields.

- `Auth.startSignIn` sends `twoStep: 1` (`Auth.finishBody`) and returns `SignIn.SignedIn` or `SignIn.Step(PendingSignIn)`. What the password opened waits in `PendingSignIn`, in the view model's memory, for `Auth.answerStep`.
    - It is dropped six minutes after it arrived (`PendingSignIn.dropIn`, `DriveViewModel.awaitStep`), counted on the clock since boot (`uptime`), never against the step's `expiresAt`: a phone with a wrong date must still be able to sign in. An answer still out is waited for.
    - `DriveViewModel.answerStep` acts on an answer only while its step is still the pending one, and `stepBusy` is the view model's, so a rebuilt screen sends no second answer.
- The core reads every reply (`signInReplyRead`, `stepChangeReplyRead`). A reply that is not the server's answer is a `LostReply`, never a sign-in; so is the session's body without its cookie. A step's refusal is a `StepRefused` with its code.
- `StepOutcome.after` says what the step screen does with a failure: ask again, narrow the methods, go back to the password, or offer the same answer again. `StepUp` is the same for a step inside a form. Change these with their tests (`TwoStepTest`).
- `SignInScreen` shows `SignInStepScreen` while `DriveState.step` is set; the file picker's sign-in gets it too (it draws `HushOSApp`).
    - Signed in already (after this phone's own password change or rotation), `DriveViewModel.awaitStep` goes to sign-in first, keeping what the phone holds, and says nothing about being signed out.
- The code field carries `ContentType.SmsOtpCode`. What is typed for a step is kept with `retain`, never in saved state, and the keyboard is asked not to learn it. While the phrase or another device is the method shown the window is secure (`StepFields`, `StepMethod.secret`): the phrase as typed, and the QR code and code another device is shown.
    - `SecureWindow` flags the activity's window, and leaves one that was secure already (the file picker's sign-in) as it found it. A dialog or a sheet is a window of its own and sets `securePolicy` itself: Delete account's dialog whenever its step offers the phrase or another device, and `Sheet(secure = true)`.
- The phrase is signed in the core (`twoStepPhraseSign`); only the signature is sent.
- Change password, Rotate account key and Delete account hold a `StepUpHolder` and show `StepUpFields`. No `keepSession` is sent.
- New recovery words with no session to read them back with are `DriveViewModel.heldWords`, drawn by `HushOSApp` in place of everything (`FreshWordsScreen`), tabs included. Nothing leaves them but saving and checking them; stopping the app loses them.
    - A rotation or a phrase reset holds them when no session came of the sign-in after it: it didn't happen, its step did not pass, or nothing confirmed the change.
    - The panel says what the web's does (`apps/web/src/components/account/new-phrase.tsx`), from `StepWords.NEW_PHRASE_…` and `HeldWords.lead`. Change the wording there and on the web together.
    - Once a rotation's or a reset's last request has gone out, nothing that fails may cost the new phrase. Keep it that way.
- A rotation and a phrase reset end the same way (`Reset`, `data/account/TwoStep.kt`; `Auth.rotateKeysKit`, `Auth.recover`): what the last request answered, what the sign-in with the new password showed, and what to show.
    - That sign-in (`Auth.proved`, tried twice) answers its second step with the phrase just made, so nobody is sent to a step they need unseen words for.
    - The new words are withheld only when the server answered a refusal (a 4xx in its own words): then, and only then, `NOT_RESET` or `NOT_ROTATED` is said after the server's reason (`Reset.refusal`). Once the request has left without one they are always shown (`Reset.settle`): a look that found the account as it was is not proof, the commit can land a second later.
    - Whether they are shown as the account's or with "keep both" is judged by the salt this change generated, never by whether the sign-in worked and never by version numbers: the session envelope's `wrappingSalt`, or the step's `phrase.wrappingSalt`, is this change's only if it was made. Another salt ends the probe's session unstored and leaves the step unanswered.
    - A rotation's look can sign in on the account as it was (the password is the same): that session is kept (`Reset.Proved.Unconfirmed`), the person stays in the app, and the words are shown from memory with "keep both" (`HeldWords.keepsSession`). A reset's is ended.
    - Nothing after the last request may throw but an answered refusal; what the phone remembers is written best effort (`Auth.rotated`).
    - After a held reset the app leaves the session it showed (another account's is signed out) and opens sign-in with the recovered address filled (`DriveState.signInEmail`).
    - After held words, `Auth.signInHolding` answers a step that names their recovery key with them; any other step is the person's.
- A changed account starts from nothing but the server's address (`DriveState.before`), so a new field of `DriveState` needs no clearing of its own. A test in `DriveViewModelTest` fills every field to prove it. The iPhone keys `MainView`, and with it `DriveStore`, by the account.
- `OwnChange` is what mutes "You’ve been signed out" for this phone's own rotation, password change or reset: raised before the request (`begin`), dropped on failure, held while the words are up and the sign-in after is out. `signedIn` clears it.
    - `CheckedWords` (account, server, the phrase's own `recoveryVersion`) is what a check made without a session records at the next sign-in, and only for a matching one: judged by the session it is recorded under, never by whom the sign-in answered for, since a file picker can store another meanwhile.
- `TwoStep.confirmAuthenticator` takes only the server's two answers (`TwoStep.confirmed`): `{ backupCodes }` turned the step on, `{ replaced: true }` replaced the app, or added one beside keys (`AppSetup`). Anything else with a 200, `{}` included, is a lost reply: the page says it can't tell whether the app was added, and the settings are read again.
- A lost change says what is unknown, in the web's sentence (`StepWords.lost`).
- The other replies are read the same way, by the web's readers: `Auth.done` (`{ success: true }`), `TwoStep.enrolment`, `TwoStep.removed`, `TwoStep.codes`. Turning the step on without codes in the reply is lost too.
- "Remove my 2 other devices" (`OthersOffer`) is offered, ticked, with the password whenever the step is turned on (by an app, a key or another device). The list of devices only words it: no number when it could not be read, and no box when it shows none, when the removal is asked for all the same. The device that approves is never counted; never when the app is replaced or a method is added beside another (`TwoStepFlow.removesOthers`). The codes show first; the removal runs behind them (`DriveViewModel.removeOtherDevices`), Done closes the codes meanwhile, and a failure is a notice.
- Settings › Sign-in and security › Two-step sign-in's changes run in the view model's scope and their results live in `DriveViewModel.twoStepFlow` (`TwoStepFlow`), not in a screen: the key and the codes are shown once, and a screen rebuilt while the request is out must find them. A lost reply reads the settings again (`reread`). The backup codes count as kept when `KitPicked` says another app was picked, never when the share sheet opened.
    - Backup codes stay in the flow until the person presses "I wrote them down", or Done once they were saved or copied (`TwoStepFlow.seen`); `cleared` never drops unseen ones, and `TwoStepScreen` shows them first whichever page it was on. Back is held while a request is out.
- A copied key or set of codes leaves the clipboard after two minutes, as the recovery phrase does (`SensitiveClipboard`); sharing the codes watches the clipboard for them too.
- What a refusal withdraws is `StepOutcome.left`: a paused app, the app; a spent budget (`step-limited`), both kinds of code together (a key, another device and the phrase stay: none is counted in it); `step-unavailable`, only the method that was tried.
- Password re-checks go one at a time, in the order asked (`Auth.passwordTurn`): the removal of other devices behind the backup codes, and whatever password action the person starts meanwhile, never overlap.
    - The view model runs them through `change`, which tells a waiting one when its scope has gone (`Auth.cancellable`): it gives up its place and never runs late. Any throw while waiting gives the place up, and so does a minute's wait (`StepWords.TOO_LONG`).
    - Each has an `…At(session)` form that takes the turn (`changePasswordAt`, `rotateKeysAt`, `deleteAccountAt`, `removeOtherDevicesAt`), which is what the tests call.
- Settings › Sign-in and security › Two-step sign-in is, off, the ways to turn it on, and, on, a row for each way with what it is now (`TwoStepStatus.value`) and a page behind it, the backup codes and the recent activity. What the account has is drawn inside `Read`, which shows it only as last read: after a change, or a failure, its wait or its Try again. Asking for them again after a change (`changes`, `TwoStepFlow.reread`) is what puts the last answer out of sight; a name or the order (`edits`) leaves it. It shows nothing on a server that has two-step off (`TwoStep.status` is null for 501).
- The key and the backup codes are on a secure window (no screenshots), as the recovery phrase is.
- "Open in authenticator app" opens only an `otpauth://totp/` address (`TotpEnrolment.link`).

#### Passkeys, security keys and the default

`docs/two-step-design.md` 3 and 12. `data/account/Passkeys.kt` holds the rules, `ui/account/PasskeySheet.kt` the system's sheet. Tests: `PasskeysTest`, `PasskeySheetTest`.

- The app can use a key only for the server it is linked to: `Passkeys.usable` is https, no port but 443, no user or password in the address, and the build's `BuildConfig.LINK_HOST` (the `appLinkHost` placeholder; hushos.com for the store app, localhost for debug, so never in a debug build).
    - Anywhere else it names no methods, so the server never lists a key at a step. Settings still list, rename and remove keys and change the default; there is no Add, and one line says keys are added in a browser. The browser path for self-hosted servers is not built.
- A kind is `Asked first` when the server names it or it is the only one (`TwoStepStatus.asksFirst`); the `Ask first` switch is there only while there is a choice (`choosing`), and can't be turned off, only turned on for another. `keyNotes` only says why Add another is not there (ten keys, or a server this phone can't use a key for). The cautions are on hushos.com/security.
- `twoStepMethods` goes only to a server that reads it (`StepNames`). `twoStep: 1` never changes.
    - `login/finish` (`Auth.finishNamed`): sent when this sign-in's `login/start` reply advertised it (the core's `stepMethodsAdvertised`); a 422 or 400 sends the same request once more without it, on the same attempt.
    - `two-step/challenge` (`TwoStep.challenge`): by what the server last said, kept per origin in `Shared` (`StepAdverts`, key `step-adverts`): yes, no, or never heard. A no is kept with its time and believed for a day (`StepAdverts.NO_MS`), then it is never heard again: the server may have been updated since. Never heard sends it once; a refusal is asked again without and remembered as no, unless the request without the field is refused the same way.
- The step opens on `methods.first()`, the server's order (`StepDraft.of`); at a sign-in each way is a page whose title says what to do (`StepMethod.title`) and Use another way is a page of rows (`WayRow`, `needs`). Back from a way picked there is the rows again (`SignInStep.picked`), and asks nothing; in a form that changes the account the same rows open in place (`StepFields`). The app's code is typed in six cells (`CodeCells`, the sign-up code's too): at a sign-in the sixth digit sends it, a refused one empties them, and Try again appears only for one that got no verdict (`SignInStep.pressable`). A change to the account is always sent by its own button. `StepChallenge.offered` drops a key that came with nothing to ask it, or on a server the app can't use one for.
- A key has no field. Its answer is made by `StepDraft.proved`, which is the only caller of `KeySheet.assertion`: from `SignInStep.pressed` at sign-in and `StepUp.prove` inside a change, both on a button's press. Never ask the sheet from a `LaunchedEffect` or when a screen appears.
    - A closed sheet, no key, or any Credential Manager error is null (`KeyUnused`): nothing is sent, the step stays, and it says the key wasn't used.
    - The forms' presses go through `withStep`, which starts at once and suspends only while the sheet is up (`StepUpHolder.asking`).
- `StepNote.of` is the one line above the fields: Update HushOS when something was withheld though this phone named a key, else the usual-way line. Never both, never why.
- After `step-limited` the key, another device and the phrase are left, in the order offered (`StepOutcome.left`).
- Adding a key is two requests (`TwoStep.keyOptions`, `TwoStep.addKey`) with the sheet between them (`KeySetup.pressed`). The view model keeps the pending `KeyCreation` in `TwoStepFlow.creation`. A closed sheet keeps the setup; anything the server answers ends it (`TwoStepFlow.keyAdded`), since a registration is good for one answer.
- `PasskeySheet` sets no `origin`: Android reports `android:apk-key-hash:…` for the signing certificate, which the server takes for the certificates in `ANDROID_APP_CERT_SHA256` (or `WEBAUTHN_ANDROID_ORIGINS`, when set), and hushos.com's `assetlinks.json` names the app with `get_login_creds`.
- `rememberKeySheet()` hands the sheet inside a `HeldSheet`: the session is read before the sheet opens and after it closes, and a key that answered under another session, or none, is null, as a closed sheet is. Nothing is sent. The web does the same with its lock count.
- R8 keeps `androidx.credentials.playservices` (`proguard-rules.pro`): the provider for phones before Android 14 is found by name.
- A real ceremony needs a real phone with Play services, a build signed with a certificate `ANDROID_APP_CERT_SHA256` names, and hushos.com as the server. An emulator, a debug build or a self-hosted server can't run one. Not yet run on a device: the sheet itself, a USB or NFC key, a synced passkey, and what the sheet does across a rotation.

#### Approve on another device

`docs/two-step-design.md` 12 ("What was built (item 2)"). `data/account/DeviceApproval.kt` holds the order of the requests and every check; `ui/account/DeviceApprovalUi.kt` the panel, the list, the banner and the sheet. The cryptography and every reply's reading are the core's. The twin of iOS's two `DeviceApproval.swift` files.

- Asking (`DeviceAsk`): the commitment goes first; the key and nonce are revealed only on `opened`, once; the step is answered only with an approved request (`answered`). `step-pending` keeps waiting and is never an error or a wrong answer (`StepOutcome.after`, `StepUp.failed`).
    - A reveal refused with 409 came too late: the request had moved on since the look. One more look says where it stands (denied, replaced, or an earlier reveal had landed); the refusal is said only while the request is still open.
    - At a sign-in the step starts its default by itself, once per step (`SignInStepScreen`'s `started`): the key's sheet (a closed one says nothing) or the request to another device. Otherwise only from a press: the step's button (Use another device), choosing it under Use another way, or Ask again. Opening a form never sends a prompt. One request at a time (`DeviceAskModel.phase` is idle or ended before another is made).
    - In a form the other device is asked from the step's own row (`StepFields(inlineAsk = true)`); the form's own button then sends the change with the approved request (`StepDraft.approved`, good for its own token only).
    - The key: `StepDeviceKey`. A sign-in that sent its device proof asks with that key; one that sent none makes a key before it has a session (`Auth.pending`) and registers with it (`Auth.registerDevice(made =)`); one that could not be registered is dropped, and the next launch registers a fresh one. A change asks with the stored key (`DeviceApprovals.ownKey`, `DriveViewModel.changeAsk`), and names `device` only when there is one (`TwoStep.challenge(device =)`).
    - `twoStepMethods` always names `device` at sign-in (`Auth.finishNamed`).
    - `DeviceAskModel` runs in the view model's scope: the sign-in's is `DriveViewModel.stepAsk` (let go by `dropStep`), a form's is its `StepUpHolder.ask` (let go when `StepUpFields` is retired, not on a rotation), the settings' is `setupAsk`.
    - An approval is kept when the answer made with it was judged by nothing (`StepOutcome.keepsApproval`, the web's `afterRefusal`): no reply at all, a `LostReply` (a 5xx among them: the core reads both as lost, so this phone can't tell them apart), the address's own 429, and `step-pending`. Any refusal the step gave ends it.
        - At sign-in (`DeviceAskModel.answerFailed`, from `askStepDevice` and from `answerStep` for a device answer): kept, the panel still says Approved, the outcome is `StepOutcome.Retry` and the one button reads Try again and sends the same request id (`SignInStep.lost`). No other request is made: each is one of the day's five. `step-pending` after Try again waits on the same request (`resume`); a refusal lets it go (`stop`), and only a press asks afresh.
        - In a form (`StepUp.failed`): what is not the step's own refusal leaves the step as it is, and the form's button sends the same request again. The step's refusal of a device answer drops it (`StepUp.refused`), and `StepUpHolder.failed` lets the request go.
- Answering (`ApprovalAnswering`): holds the request as first listed, before this phone opened it. A reveal that is not that commitment, or a scanned code for another request or commitment, ends it (`mismatch`) with nothing signed. Only the exact typed code is signed; anything else ends it (`wrong-code`). The account id signed over is the phone's own, never the list reply's.
    - The 32 bytes it opens a request with are its own, kept with the commitment seen before they were posted (`OpenedValues`, in memory, the inbox's). Never adopt a value from the server: an `open` reply that echoes another one, or a request listed as opened (`approverKey`) that this process holds no value for (the app was restarted), ends the request (`mismatch`, `ApprovalProblem.NotOwnValue`) with nothing signed. Opening again in the same process sends the same value and keeps the remembered commitment, whatever is listed by then.
    - The prompt's words are the core's (`DeviceApprovals.asks`, with `selfNamed`): a device the account does not know is "a new device calling itself “…”". A request that chose this phone says so under its title (`ApprovalAnswer.note`).
        - The request that first turns the method on comes self-named with `deviceAddedAt`: "a device calling itself “Maya’s Laptop”, added 14 Nov". The day is `DeviceApprovals.addedDay` ("d MMM" the en-GB way on the phone's calendar, with the year when it is another one; null for what is no instant), and the core decides whether it is said. Sheet title and Devices rows both go through `asks`.
    - `ApprovalInbox` (`DriveViewModel.approvals`) waits for a registration of this phone still out, whose key it needs, and reads the list when the app comes to the front (`resumed`), at sign-in, every five seconds while Settings is on screen, when Devices opens, and when a push of kind `approval-request` is fetched (`ApprovalPushes`, from `PushNotifications.notice`). Home's banner and Devices' rows open `ApprovalSheet`, drawn by `Main`; what the sheet holds is `ApprovalAnswer`, in the view model's scope, so a rotation keeps it.
    - The inbox never asks whether the server has two-step on (`TwoStep.status`, 501): only the settings and turning it on follow that flag. An account that has the step is still asked for it.
    - Everything the inbox holds is one account's (the list, the request being answered, the opened values). `loadNow` reads the session first and clears all of it when the session is another one, before the look-already-out guard; a list that comes back for a session that is no longer the phone's shows nothing (the session is read again after the reply). Keep that order.
    - `busy` on the sheet (`ApprovalAnswer`) is a request of its own on its way (the open after a scan, the approval, the denial). Waiting for the reveal is not busy: Deny, This wasn’t me and closing the sheet stay within reach. Closing leaves the request in the list.
    - Scanning is the camera the recovery kit is scanned with (`QrCamera`: CameraX frames decoded by ZXing on the phone, the CAMERA permission asked on the press); the QR code shown is ZXing's too, drawn with the HushOS mark as the web draws it (`BrandQr`). No new dependency. A phone without a camera, or without the permission, types.
    - `PromptLimit`: ten prompts a day for each class of sign-in and five for step-ups, counted by the core, kept in `approval-prompts.json` (an account file, wiped with the account).
        - `loadNow` fetches the list uncounted (`DeviceApprovals.listed`), reads the session again, and only then counts and writes (`PromptLimit.shown`), in the same step as that check. A late list of the account that was here before writes nothing into the next one's record. Keep that order.
- Settings: `TwoStepStatus.showsDevice`, `deviceNote`, `canTurnOnDevice`; Turn on is `DeviceMethodScreen`, Turn off is `RemoveScreen`.
- Removing a method says what it does first. While it says the step stays on it sends `stepStays`; a `last-method` refusal (the other methods went elsewhere) removes nothing, and the page then says that it turns the step off and waits for another press (`TwoStepFlow.onlyMethod`).
    - `canAskFirst` is true only on a kind the account has.
- Turning it on (`DeviceSetupModel` in `ui/account/DeviceApprovalUi.kt`, held by the view model as `deviceSetup`; `DriveViewModel.startDevice`, `askDeviceSetup`, `confirmDeviceSetup`): the person chooses the device that approves, from `TwoStepStatus.approvers` ("Turning it on first" in the design).
    - No device is ever chosen for the person, even when the list has one (`TwoStepStatus.approver(picked)` is null until they pick): a device's name and kind are its own words. Nothing is sent until one is picked. `canTurnOnDevice` needs a device to choose.
    - The request names the chosen device (`approvalStartJson(…, approverDeviceId)`), the first time and at every Ask again; it is `TwoStepFlow.approver` while it is asked, and the page names it.
    - This request (`approvalTurnsOn(purpose)`, never a string comparison) is answered the other way round, with a code the approving phone draws. The asking phone never holds it and checks nothing: a code both devices derive is one whoever asked could work out alone. Where it is asked:
        - no code and no QR code at any state, and none worked out (`DeviceAsk.qr` is null, `State.Opened`, `AskPhase.Asked`; `deviceStepCode` is never called for it): the page only says which device to pick up;
        - the approval sends nothing. It brings up the code field (`DeviceSetupModel.ready`, `CodeEntry`) with Turn on, or Add, enabled once what is typed is a code (`approvalCodeNormalize`);
        - the press sends the confirmation with the code as the core writes it (`deviceConfirmJson(token, requestId, code)`). Nothing is compared on this phone;
        - 409 `device-code` (`StepRefusal.DEVICE_CODE`) drops that request only (`DeviceSetupModel.refusedCode`, `TwoStepFlow.deviceCodeRefused`): the pending method, its token and the chosen device stand, the field is emptied, and the panel says the server's words with Ask again (the same device, the same token). Not a lost confirmation, no reread, no return to the password. Any other refusal goes back to the password as before.
        - 409 `device-busy` from `two-step/device` (another session is turning it on) is said on the first step in the server's words (`DeviceSetupModel.begin`), not handed to the step's fields: with no step on the account those are not drawn, and it is not an answer to the step.
    - Where it is answered (`ApprovalAnswering.turnsOn`, `ApprovalAnswer`):
        - never by a scan: `openScanned` returns false with nothing opened, and the sheet offers neither the camera nor a field;
        - Answer opens the request (`ApprovalAnswer.open`), and the reveal is awaited and checked against the remembered commitment as for any request (a mismatch ends it, nothing signed). The derived code is dropped there (`Ready.expected` is null);
        - Approve (`ApprovalAnswering.turnOn`) draws the code (`approvalCodeDraw`), signs the request with the code's digest in the statement (`turnOnCodeDigest`, `deviceTurnOnSign`) and posts `approvalTurnOnJson(signature, digest)`. The code is never sent;
        - one code for a request, ever: it is kept in `OpenedValues` beside the value the request was opened with, before the approval is posted, and goes with it (Done or the sheet closed, the request leaving the list, a session change, Deny). An approval that got no answer leaves Approve on the sheet, and the next press sends the same digest: the server takes the same approval twice and refuses another;
        - an approval whose answer went missing (no reply, a reply that is not the server's, a 5xx) is unsettled (`ApprovalAnswer.unsure`): the server may have approved it, and then the request is no longer listed though a code is owed. The sheet stays on it whatever later looks list (`ApprovalInbox.loadNow` keeps what `answering` is on: flow, first listing, code), says the lost-reply words, and the button reads Try again; the press reads no list (the checked reveal is the flow's). Only the server's answer ends it: the code, or its refusal (a 4xx in its words), which closes the sheet. A sign-in's or a change's lost approval is never `unsure`: nothing is owed there;
        - closing the sheet while unsettled is the person's own act and lets the request go: if the server had approved it, the device that asked must Ask again;
        - the sheet then shows the code until Done (`Phase.SHOWING`). The request leaves the list at once; later looks neither close the sheet nor say it is over.
        - Every other request is still signed only on its exact code, or untyped after a scan of that very request, with `approvalApproveJson` and no digest.
    - The flow is pending from before the confirmation goes out (it may make the backup codes): Back is held, and `DeviceSetupModel.left` refuses to let the request go. What the confirmation answered is put in the flow in the view model's scope, never in the request's own job. A `step-pending` answer sends the same confirmation again, at most five times.
    - "Remove my other devices" is offered, ticked, when this turns the step on. It runs behind the codes with `keep`, the device that approved (`Auth.removeOtherDevices(keep =)`).
- Tests: `DeviceApprovalTest` (an in-memory server that can be made to lie, `ApprovalServer`; the web's fixture `web-device-approval.json`, its `turnOn` digest, statement and signature included), `DeviceApprovalUiTest` (`DeviceAskModel`, `ApprovalAnswer`), `DeviceSetupTest` (`DeviceSetupModel`; with `served`, a second phone answers and the server checks the typed code against the digest it was given), `ApprovalInboxTest`.
    - `ApprovalServer` does what the real one does for the request that turns the method on: its approve takes `{signature, codeDigest}` (and no other request's takes a digest), keeps the digest, answers the same approval again, and its confirm route answers 409 `device-code` for any other code. Each request made after the first has its own id.
    - Screens that show or take a code are out of screenshots, recordings and the recents preview: the answer sheet (`Sheet(secure = true)`: its field and the code it shows), the asking panel wherever another device is the step's way (`StepFields`), and the turn-on page while its code field is up (`DeviceMethodScreen`). No unit test: the flag has no seam off a device.
- Not run on an emulator or a device, or against a live server: the sign-in step screen, the forms' row and the settings row in place, the turn-on page's code field, the answer sheet and the code it shows, the camera scan, the push, Try again after a kept approval, and the secure windows.

### Settings and plan

- `SettingsScreen` (`ui/account/AccountScreen.kt`) is the first page; Profile, Sign-in and security, Appearance, Advanced, Transfers in the background and About are in `SettingsPages.kt`, Notifications in `NotificationsScreen.kt`. DESIGN.md, Phones, has the order, the same as iOS.
- `Page` names every page and its `parent`, which Back leads to. State a row and its page both show (`rememberNotifications`), and the list's scroll position, are remembered above the pages.
- Rows are `SettingsRow` in a `SettingsGroup`: the label, what it is now, an arrow. The value goes under the label where the two don't fit on a line.
- Plan and storage are read only, with no way to buy.
- Invite friends (`InviteScreen`; the rules and the words are `data/account/Invite.kt`, the iPhone's twin `Invite.swift`) says only what the server gives, and offers space for a plan only where `/api/billing` says plans are sold (`enabled`). Nothing on it opens a page about buying (Google Play's payments policy). No row on a server that answers 404. The seats last shown are with the account's recent searches, and go with them. A page of Settings that couldn't be read, or read again, says so with `NotRead`, over what it still shows if that is of use.
- Appearance (`ui/Appearance.kt`) is kept in preferences of its own, for this phone, through a sign-out. From Android 12 the system carries it (`setApplicationNightMode`), and the app is made again as for the phone's own switch; before that every activity dresses itself. Every activity calls `Appearance.attach` in `attachBaseContext`, a new one too: it also tells the system a choice made before the phone had Android 12, once, whatever the phone shows at that moment.
- The phone's own settings are "phone settings" (`OPEN_PHONE_SETTINGS`), never "Settings" alone.
- `PlanDisplay` in `data/account/Auth.kt` decides what Plan and storage shows:
    - While `/api/auth/storage` names a `pool`, the card is the family's plan, "Shared with <family>", with the pool's figures.
    - There is no Files row then: the total is counted in whole GB.
    - "Not enough room" reads `availableBytes`, never quota less used.
    - What is used is `StorageAllowance.used`, and this account's own part `own`: files and the Trash alone where the server says that earlier versions make room (`versionsMakeRoom`). Never `usedBytes` by itself. The page's rows are `StorageBreakdown.parts`. A family's plan always counts `filesBytes` where there is one: that is what a plan has to hold.
    - Remove earlier versions deletes what its question was asked about: as it is tapped the figures on screen become one `RemovalShown`, with the question's words and `removableUpTo`, and every batch takes that and nothing else. It runs in the view model (`removeEarlierVersions`), for the storage page and Not enough room alike, which both ask first (`RemoveVersionsQuestion`). After room was made, only the uploads that waited as it was pressed go again (`roomMade`), none of them into somebody else's drive; with nothing left to delete, Try again sends them (`sendAgain`). Whether there was an answer is `noAnswer`'s to say; one that can't be read is none here. After a lost answer, versions replaced since the question make the outcome unknown, never a failure (`Removed.Unsure`).
    - My files' Trash has one question wherever it is emptied (`EmptyOwnTrashQuestion`: the Trash screen, Not enough room). It reads the figures each time it opens (`trashNow`), then what waits from links (`lossOfOwnTrash`), and can't be answered before both. Turned or folded it stays as it was read (`retain`); only Try again reads anew. With nothing in it, the list is read from the server and the allowance anew, and Not enough room offers Try again, whether or not earlier versions could go. The figures become one `TrashShown`, with the words and `trashUpTo`, and every batch takes that (`emptyOwnTrash`), so what came into the Trash or changed since stays. `trashUpTo` is the server's text and is never read here. Once one is over, the figures are read again: with items left, it says that what changed meanwhile stayed (`TrashWords.emptied`). Without figures, or from a server that sends none, no number is named and everything goes, with no `upTo`. Never row by row; the family folders' Trash is (`emptyTrash`). Once a held one is over, the Trash counts as unread (`TrashState.emptied`), not as empty, and so it does when a run stops after some went or a batch got no answer. The run is over (`emptying`) once the list and the figures are here, or after 10 seconds; what didn't fit goes again at once.
    - `VersionCasesTest` holds the figures and the words to `e2e/fixtures/versions/cases.json`, as the web and the iPhone do.
- Whatever deletes for good asks once more as its request goes whether the session and the family still stand (`Vault.deletingForGood`, `DriveViewModel.deleting`). `allowed` has no default, so each caller says what leave it has.
    - It falls back to the personal plan when `pool` is absent or unreadable.
- A plan is named only while it is live (`PlanStanding`, the web's `planStanding`): not ended, and active, trialing or past_due.
    - Unpaid, incomplete or paused reads Free with the lapsed plan's words (`LapsedPlan`), said and never linked.
    - Anything ended reads Free.

### People and your twelve words

- People (`PeopleSheet` in `ui/sharing/LinksUi.kt`) opens from Settings and the Shared header.
- It has the add-by-email field, then a Your twelve words row, then the list sorted by name, with Find someone from eight contacts.
- Your twelve words is one `OwnWordsSheet`, drawn by `Main` while `DriveViewModel.showingOwnWords`.
    - It checks the served identity first (`Vault.currentOwnFingerprint`).

### Image, video, PDF, text and table viewer

- Images (`ImagesPdf.takes`: what ImageDecoder reads) and PDFs open in `ImageViewer` (`ui/viewers/ImageViewer.kt`), drawn by the app's root while `DriveState.viewing` is set (`DriveViewModel.showViewer`, asked at each place a file opens after `showArchive`). Anything else opens in another app.
- A video is a page too, played by `VideoPlaying` (`ui/viewers/VideoPlayer.kt`): ExoPlayer without its own screen parts, over `SealedVideo` (`data/transfers`), which opens the sealed file a piece at a time in memory. Nothing opened is written.
    - From the store it reads through `SealedParts`: each part fetched once and kept as it came, sealed, in a file that loses its name as it is made, so the system takes the room back with the page or the process. What the player asks for goes before what is fetched ahead, and the rest is fetched only while the page is on the screen. The core opens the parts over that file (`VersionReader.overFile`), so a changed byte ends the video. A 401 ends the session at once, also under a part nobody waits for yet (`refused`). Without the room a kept file leaves (`KeptReadable.SPARE_ROOM`) it isn't begun. Tests: `SealedVideoTest`.
    - ExoPlayer reports no error where only the picture can't be decoded, and plays the sound over nothing: the tracks are looked at (`onTracksChanged`) and the page says it can't be played.
    - When the controls stand and go is `VideoControls`, and where the picture is `VideoPlace` (`VideoControlsTest`). The picture lies behind the `Scaffold`, as large as the screen, so that a bar coming or going never moves it. `VideoHeld` keeps the player over a turn or an unfold, where it plays on, and ends it with the viewer. While the row is slid it is paused, and ends only where the row rests on another file (`VideoHere`): by its version and kind too, since a listing may say something else of the file on the screen. A video without an index can't be sought in: the scrubber and the 10 seconds are off, and a new surface gets the small picture until it plays on.
    - Fingers zoom and pan it as a photo (`Modifier.zooms`), on the whole page and before what lies on it; `VideoZoom` is what they asked for, kept apart from the least it may be, which grows as the controls go. The surface keeps the video's own size and the system draws it larger. That modifier is there with no video too: a pointer node that comes or goes above a finger ends its gesture.
- Text, code and tables (`Reader.takes`: what the editor opens, the web's text kinds, up to 8 MiB, less Markdown and SVG) are pages too: a CSV or TSV as `TableGrid` with editing off, where a tap on a cell shows its whole value.
    - A tapped file whose bytes aren't text, or a table past what the grid draws, goes to another app by itself, with no error first; one only swiped to says it can't be shown and offers Open in another app.
    - An earlier version, or a file behind a link, comes as a copy: `openWith` gives it to `MarkdownViewer`, which draws the same `ReaderShown`.
    - Earlier versions carry their own marks in the versions list and over that viewer (`versionMarks`, `ui/sharing/Unverified.kt`), judged again whenever whom this person or the family trusts moves.
        - Whether any of them may say anything is decided in one place, `VersionsOnScreen` (`data/vault/Versions.kt`), from the row they were read under and the newest row of the file the phone has seen, each whole. Where they aren't the same row (a later key, one with no new epoch after a move, another name) or the server speaks of a later key, nothing read before counts: "Checking" while they are read again, "Couldn't check" where that failed. The list and the viewer both take the version from there; never keep a copy of it elsewhere. A verdict also names whom it was judged by (`VersionMarks`): anybody else trusted now, or a family's member list that moved, and it is "Checking".
        - Under a key that ended, a version counts only where that key's list names it (`Vault.confirms`; a family's in its verdict, by the ledger's `versionRead`). Otherwise it says "Couldn't check", whoever signed it.
        - One that doesn't open is looked for once more, with the file (`Vault.renewed`), before it is read or sent, and what is then said of it is said of the version read.
- A `HorizontalPager` over the files of the list it was opened from that it can show, in that list's order (the folder's sort and filter, a search's hits, Recent), starting at the one tapped (`ViewerPages.of`, by workspace and id). It stops at the ends. A page turns at a quarter of the width or the pager's 400 dp a second flick, the web's and iOS's rule.
- Each page's bytes are read into memory while it shows (`DriveViewModel.viewerBytes`, `ViewerRead`): the kept copy when there is one, otherwise the current version through the tool reader under the session's vault, a family file as it is now (`currentOpened`). Nothing decrypted is written. Past a third of the app's heap, judged on the row as it is now and again on the reader's size, a page is refused before a byte is read and offers Open in another app (`ViewerPages.fits`, as One PDF reads its images). A page swiped past cuts its read off. A 401 goes to the session check with the vault's own session (`api.session`).
- Every read is held to its folder's family lifecycle (`Vault.viewerMark`, `viewerStands`, taken before the read): a read a forget or a route 25 proof overtook is refused in the family's words, and whenever any vault of the session records a proof or a forget (the app's, the Files app's, a job's: `FamilySessionState.revocations`, which the viewer listens to) `recheckViewer` closes the viewer if a page it read was (content a share opened never outlives the proof). Marks belong to one viewer (`Viewing.token`). A local copy is read only while `keptAdmits` admits it, and a page opened from On this phone only from its own admitted copy (`ViewerRead`). A navigation (a link, a notification, a shortcut) ends the viewer. A family's clear closes it by workspace (`ViewerPages.inWorkspaces`). Tests: `ViewerMarksTest`.
- On this phone opens kept images, PDFs, text and tables in the viewer too (`showKeptViewer`), paging the loose kept files from their copies, with or without a row of the tree. Open in another app and Send a copy hand on the kept copy under the name and type it was kept with (`KeptCopy`), offline too; More only for a tree row of that same version.
- Images decode to at most 4096 pixels on their longest side, pinch and double-tap to zoom (up to five times) and pan while zoomed, never past the fitted picture's edge (`ViewerPages.panLimit`); the pager doesn't move while the picture on screen is zoomed in. An animated GIF or WebP plays (`AnimatedImageDrawable`, no zoom). PDFs are `ArchiveScreen`'s `PdfView` over a memfd (no zoom).
- Until a picture is drawn its thumbnail stands where it will be (a spinner without one, or over it after 0.7 s), with no empty frame between. The person's own pictures opened last stay decoded in memory (`LastPictures`, 64 MB in all), so one opened again is there at once; they go with the vault, with the drive, and when the app leaves the screen, and a read begun before that puts nothing back. A picture somebody shares, a family's and a link's are never kept there: only a read finds out that one ended or was replaced. Tests: `LastPicturesTest`.
- The bar: Edit where the person may change the file, Send a copy, and More, the file's item sheet (`ItemActions`, Info as a sheet), its targets retained. The sheet has Open in another app (the decrypted copy; the viewer closes first), as a list's has for a file that opens here (`opensHere`); a kept copy with no row, which has no sheet, has it in the bar.
- The foot says who can open the file, a family's as Info does (`familyWho`).
- Notices show over the viewer. A file trashed or moved (a loaded listing that showed it no longer does) leaves the pages; a listing older than the row it was opened from removes nothing, a listing's row replaces a page only when it isn't older (`freshest`) and, for a page from On this phone, only while it is the version kept; a page whose file the server said is gone (`isGone`) leaves without any listing; and the pager stays on its file by workspace and node, across a rotation or an unfold too (`ViewerPages.reconcile`, the anchor retained). Tests: `ViewerPagesTest`.

### Markdown viewer

- Markdown files (`text/markdown`, or `.md`, `.markdown`, `.mdx`) up to 2 MB open in HushOS's own `MarkdownViewer` (`ui/viewers/MarkdownViewer.kt`), not another app.
    - The app's root draws it while `DriveState.reading`.
- `openWith` in `ui/Screens.kt` routes them. Everything else goes through `openElsewhere`.
    - So does the viewer's Open in another app, which closes the viewer first so a no-app notice isn't hidden under it.
- Edit in its bar (`editsReading`, `ui/drive/ItemActions.kt`): the viewer's rule, judged of the file's row as it is now, which is what the editor gets; only while the text on screen is the version the file has, never for an earlier version, a copy known to be older or a file behind a link.
    - Once the editor closes, a version saved meanwhile is read in the text's place (`readEdited`), as on the iPhone; the old text isn't shown while it comes, and one replaced again meanwhile, also before its download began (`ReplacedSince`), is read once more, then given up. A save by another vault here (the upload worker's) counts, though the row held here is still the one before it (`SavedHere`). No row held is never "nothing to do": a key change drops them all, and the file is then asked for by what the editor had, in its own drive (`Vault.download`); only one the server said is gone closes the reader.
- A copy read again by itself (that, or an earlier version's other record) goes nowhere: where the file has another name or type by then, is past the reader's size, or the reader can't show it, the reader closes with "This file changed. Try again." It is never fetched for that, handed to another app, or asked about (`fetchAgain`, `closeRenamed`, `unreadable`). Tests: `DriveViewModelTest`, `SharedTextEditTest`.
- A copy that can't be read at all (`CopyRead.Unreadable.missing`) is said here ("Couldn’t open …") and never handed to another app, a tapped one's either: that is for text the reader can't show. None is read while a newer text is on its way (`copyRead`).
- `data/editor/MarkdownDocument.kt` parses with commonmark-java under the web's rules, tested in `MarkdownDocumentTest`:
    - raw HTML dropped;
    - links to http, https or mailto only, and only on a tap;
    - images named and never fetched; a linked image opens its link;
    - a leading byte order mark dropped.
- Depth limits:
    - commonmark-java stops nesting blocks at 100.
    - Quotes and lists are drawn 16 deep, emphasis and links 32; their words are plain past that.
    - A `StackOverflowError` in the parser shows the file as its text.
- A file with more than 200,000 emphasis and link marks (`*`, `_`, `~`, `[`) is shown as its text before parsing.
    - Why: 2 MB of `*a* ` ran the Android parser out of memory.
- Big blocks come in pieces, as on iPhone (`MarkdownDocument.cut`):

| Block                   | Limit                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paragraphs and headings | At most 4,000 characters, cut between words                                                                                                       |
| Lists and quotes        | At most 200 in weight: a block each, a table row each, one per 200 characters; an item too heavy goes on in the next piece unmarked (`continued`) |
| Image descriptions      | Shortened past 2,000 characters                                                                                                                   |
| Code                    | 200 lines or 4,000 characters                                                                                                                     |
| Tables                  | 200 rows, 4,000 cells or 40,000 characters, repeating the head                                                                                    |
| Table columns           | At most 50, with a "…" column for the rest                                                                                                        |
| Table cells             | Shortened with "…" past 2,000 characters                                                                                                          |

- In weights, line and paragraph separators are drawn as spaces, a line from Markdown counts 20 characters, and an image counts as at least 20 characters.
- A table is one measured grid with columns up to 320dp.
- Code with a line past 1,000 characters wraps: Compose can't represent a 300 KB line's width.

### Text editor

Editing 1a and 1b (docs/editing-design.md, the web's `components/drive/viewers/text-editor.tsx`, iOS's `TextEditorScreen`): Edit in the item sheet and in both viewers' bars for a text file (`TextEditing.opens`, the core's `text_editable_kind`) of at most 8 MiB that this person may change (`mayEditText`: their own only once the own root is loaded, else an editor's folder mount covering it, never a file shared on its own; a family folder only while this phone may write it). Files of no known kind aren't sniffed: they open in other apps, so Edit isn't offered for them.

- `TextEdit` (ui/viewers/TextEditor.kt), held by the view model so a rotation keeps it: lists the file's folder afresh (`VaultSaveWriter.editTarget`, held to the file's own folder and workspace by `TextEditing.target`) and reads that row's version into memory with the tool reader (`TextEditing.bytesOf`; no decrypted copy on disk), then opens it with the core's `text_open`: UTF-8 with or without a byte order mark or UTF-16 with one, LF or CRLF (a mixed file says which a save writes, `TextEditing.mixedNote`), not binary. Anything else opens read-only with the web's sentence, never transcoded.
- `TextEdit` keeps a `TextEditing.SaveState`: the format found at open, kept for the whole session, and the text and bytes last opened or saved. A save writes those bytes while the text is unchanged, otherwise the text in that format (the core's `text_encode`), converted inside the save job, never on the main thread, and built at open from what the load already decoded off it (`SaveState.opening(opened, bytes)`), never decoded twice. The format is never found again from what was saved (a save that removed every line break, or one past 8 MiB, would lose it).
- Markdown (`MarkdownDocument.handles`, asked of the row the text was read from, Open theirs included, never the item sheet's) gets a Source/Preview `SegmentedButton` row under the bar; the preview is the viewer's `MarkdownBlockView` blocks over the text as it was when Preview was chosen, parsed off the main thread, not selectable (a copy would skip the editor's protections), and not offered past `MarkdownDocument.LIMIT` in UTF-8 bytes (it stays on Source with a note, gone at the next edit; the size is asked again at the next Preview). Open theirs goes back to Source. A save or a copy of text holding half a character (a surrogate without its pair) writes nothing and keeps the text (`TextEditing.HalfCharacter`). The `EditText` stays underneath, `INVISIBLE` (no focus, no TalkBack, keyboard hidden).
- Side by side when the window is at least medium wide and medium tall (`editorSideBySide` in `ui/Adaptive.kt`, 600 by 480dp: the Fold opened, a tablet; never a phone, upright or on its side): the source and the preview in one `Layout` (`SourceAndPreview`) that only changes how it places them. The preview follows typing: one parse at a time off the main thread (`MarkdownDocument.parseLined`) and one more if the text changed meanwhile, never a debounce. `EditorScroll` scrolls the two together by source line: each block's first source line from commonmark-java's block source spans (a block cut in pieces shares its lines out), `LineMap` and `TextLines` (`data/editor/MarkdownLines.kt`), the preview's place as its first visible item and how far down it. Only a person's scroll leads: the link's own scroll of the `EditText` is made and seen in one call, its own move of the preview is recognised when it lands, and a preview move counts only while its list is being scrolled. A fold, an unfold or a resize recreates the screen: `TextEdit` keeps the source line at the top and the cursor (`sourceLine`, `selection`), and the new `EditText` is put back there. Narrow, the Source/Preview switch keeps the line that was at the top: a block not laid out yet is scrolled to, measured, then put at the line's fraction. Over the preview's limit (decided by the text's length where that settles it, and counted in bytes only when it could go either way) the side-by-side pane says so in place of the preview (no spinner, no old blocks, no sync) and comes back once the text fits; lines are counted and the source's line starts indexed (`TextEdit.textLines`) in the background parse, never in a scroll callback, and not at all for plain text or a text past the limit. A fold's restore keeps a cheap text offset (`topOffset`, the layout's own line start) instead. The preview's position is read from the item `firstVisibleItemIndex` names, not the first visible one (which may sit in the content padding). Tests: `MarkdownLinesTest`, `AdaptiveTest`.
- The system's `EditText` edits the session's `SpannableStringBuilder` in place (an `Editable.Factory` that hands it back), never copied per keystroke and never saved into the instance state (`isSaveEnabled = false`). No suggestions, no keyboard learning (`IME_FLAG_NO_PERSONALIZED_LEARNING`); a CR typed or pasted goes in as LF. No colouring.
- Save goes through the save path (`TextSave` over `SaveRun`). The next save starts from the version this one minted (`VersionSaved.Saved.versionId`), never the reply row's; a run whose row can't be retired is cancelled after three tries (`TextSave.end`). A stale save offers a sheet: Save on top, Save as a copy (signed as the source: `Vault.copyPrior`), Open theirs after a confirmation.
- `toMine` in both editors: once the file can't be changed any more (its share ended or only shows it, a family folder this device may only read), or the server itself says its folder isn't there for this person or is in the Trash (`editTargetIfThere`), Save reads "Save to My files" and makes a new file at the top of the person's own files (`myFiles`), as Save as a copy does beside the file; the editor goes on in it. No answer never counts, and a family that let its person go gives nothing out. `mayChangeNow` (FolderCapabilities.kt) says it from the last list of shares and the family's accepted check, null where that can't be told, a family folder that didn't open here among it. All of it is asked of `target`, the file the editor writes now, never of the one it was opened from, and the button pressed settles the place (`mine`). A photo's new file there is named as it would be beside the photo (a HEIC's as a JPEG, "(redacted)", "(no location)"), and nothing is asked, as nothing is written over. Save on top isn't offered then. Tests: `ImageEditSaveTest`. One line in the editor says why (`whyUnchangeable`, the iPhone's words): it may only be viewed now, or is no longer shared. The viewer under it then says nothing more (`closeOpened`). Once a new file landed there, later copies are signed as it (`TextEditing.signedAs`): the family it came from may be closed by then. A photo's name is still made from the opened one's.
- One `EditSession` per editor, bound to the vault it opened under: load, save, copy and Open theirs take a token and ask it before a run starts and before the screen changes. A sign-in that replaces the vault ends the editor (`signedIn` calls `endTextEdit`), and ending it cancels a save on its way; `TextSave` asks the session again once its run has started and retires the empty run. Rows are checked again as opened (`TextEditing.held`). The editor is drawn over every screen, so a link or notification never closes it. Shares are matched by workspace and id (`EditRights.nearestMount`).
- Back and Close with changes ask first. Every session end (sign-out, session lost, account deleted, another sign-in) ends the editor with the archive (`endTextEdit`), and a family that ended (`FamilyEnds`) closes a family file's editor.
- Drafts (Editing 1c, `data/editor/Drafts.kt` over the core's `drafts.rs`): the unsaved text sealed under a key derived from the account key for the account and file, one record per file in `noBackupFilesDir/drafts/<workspace tag>/` (the core's `draft_workspace_tag`, so `FamilySync.end` takes an ended family's drafts unopened), deleted by `AccountStore.wipe` (`DraftStore.deleteAll`, under the store's lock: a write asked for before the wipe keeps nothing). An editor takes `DraftStore.generation` once, as it is made, and every write carries that one. What can't be seen just now is no answer, never "nothing there" (`Files.notExists`, not `exists`). The caps read the files' dates (set to each draft's time), never a record, and run only after the new record landed; a `.partial` left by a kill or a failed write is deleted in `finally` and swept on the next read or write. A write turn about two seconds after the first change (`markEdited`), and at once on `ON_STOP` and after a save; `DraftRules.step` writes only editable, answered text and, back at the baseline, asks for a removal, which goes only if, once the writes before it have landed (`inOrder`), this session owns the draft (`ownsDraft`); the I/O runs on `draftLane`. A lookup answers `DraftLookup`: absent, unavailable (not readable now: `draftUnread`, no writes until a lookup answers, asked again each turn) or found. Looked for once, at the first open that reaches the text (never after Open theirs); the view model holds `TextEdit`, so a rotation or a fold never asks twice. The offer is an `AlertDialog` that only its two answers close (Restore, Discard); Restore replaces the buffer with its selection and the session format it was typed under (`SaveState.inFormat`), sets `startedFrom` to the draft's base when someone saved since and opens the stale sheet, and when the draft's source version isn't the one just read, Save as a copy re-seals its content (`copySources(contentKnown)`, `SaveSource.contentUnknown`). Removed by a close by choice (`TextEdit.closed`, owned only, not while the offer is unanswered; a family's clear-out removes it whatever), Discard, Open theirs and a save back at the baseline (owned only), and a published copy (the source's, unless typed into since); kept when a session ends (`end`). Tests: `DraftsTest`, `AccountStoreTest` (the wipe).
- A picture's changes have a draft only for the app lock (`DraftStore.writePicture` over the core's `picture_drafts.rs`): `<slot>.picture` and the picture itself, `<slot>.<object id>.object`, sealed beside the texts' and under the same lock, caps and wipe. `ImageEdit.keepNow` writes it, `load` takes it back before the server is asked for anything, and only an editor that wrote or read one drops it (`dropKept`), and both editors' reads wait for every removal asked for before (`DraftLane`, the model's). What can't be read or decoded just now is a retry; only a record or picture that doesn't open goes. Edit is offered for a file that has one whatever another device put there since (`editsPicture`), and opens it before a text in its place: every Edit goes through `DriveViewModel.startEditing`. An editor that hasn't come back yet, or whose picture is still being read, goes with a family that ended (`DriveViewModel.followEnds`). "Your unsaved changes stay on this phone" is said only while they are there, and taken back when their family ends.
- Only a family's end deletes unsaved changes to its files, a text's or a picture's: the server said not-member (a wipe that couldn't finish too), or the member list forked, met by a check or while joining. One place acts on it, `FamilySync.end`, whoever found it: a screen's check, a background job's, or the Files app's. It takes everything unsaved in the family's folders, what other apps wrote there and was never sent included (`Vault.endFamilyEdits`), those only the device record, a note of a record that went first (`areas`) or an edit's own target names too, before anything else of the family goes, so a stop at any point leaves the family's record and the next check finishes the end. Two facts together let it delete anything: the end is known (the server's word in this run, or a note of it that was read), and the folder is proven the family's (opened or derived under it here, named by its record or a note, or by an edit's own target). A member list's word proves neither, nor does it that nothing says otherwise. Reading what the phone keeps has three results: what it says, that nothing is there, and that the phone can't say. On the last the family is refused, nothing is deleted, and the next check asks again; the server is asked then too, and its not-member is an end by itself. What reads and means nothing names nothing. First of all the end is noted beside the record (`end`), whatever is known of it yet, then with every folder found before any of it goes; where the phone won't write the note, the server's word is enough for that run, and what couldn't be deleted in it stays as work nothing says ended. `end` alone takes the note away: once everything found is gone and nothing that may name more was unreadable; while it is there no close and no Retry sends an edit of the family (`FamilyRecords.ending`), the family isn't accepted, and a wipe isn't settled. An edit nothing says whose it is has nothing to do with an end: `FamilyCopies.setAside` puts it aside as the process starts (`edits-unknown`, 30 days, never offered or sent), once nothing was written to it for a day. Every check and join finishes it first, before it asks the server anything, and so does every further try, though the person was let in again meanwhile, and the family's record is written only with no unfinished end, asked under the records' lock with whether somebody else here found an end since the check asked (`DraftStore.stands`): then it asks again. Then the end is counted (`FamilyEnds`), over the app lock too, but never for whoever signed in since, and the count only grows: an open editor, one waiting to open again and the notice about one hold it from when they opened, and go when an end of their folder came later, though the family is accepted again by the time the screens look. A write asked for before the end keeps nothing; one asked for after it, by somebody invited back, is kept. No answer, a busy server (429, 5xx), a session that ended, a device record that can't be read and a refused member list (the core gives one error for forged, older, and a form this version can't read) are no end: what is unsaved stays sealed, an open editor stays with its saves stopped, and one that was to come back waits until the family is accepted again.
- Which families the phone may still hold something of is one question with one answer, `StillHere.families`: their records and notes, unsent edits, saves in their slots, failed uploads with a file, kept copies. A family among them that the server's list leaves out is asked about. Anything new that is kept for a family joins it there.
- Both editors save a family's file only while its last acceptance holds (`FamilySync.saves`): a refusal (a member list that doesn't check, a refused list of families, a 501, a 426) ends it until the family is accepted again. A 408, a 429, a 5xx or a page in the answer's place leaves what is open on screen and holds saves back until then too. With no connection a save may still go, and the server has the last word when it arrives. (The iPhone holds saves there as well. That is how each phone does it today, not a rule.) It is asked as a save starts, before its upload begins, once its room is reserved and before the version is made (`TextSave.begun`, `SaveRun.holdTo`), and before each deletion of Replace and delete. A stopped save keeps the changes, and `AccessUnsure` says why with Try again, but only once a check has failed or the first one has taken five seconds, and where it moves nothing that is being read or touched (under the text, beside the picture's tools, and never while a crop is open). A share that isn't open is not asked about.
- The camera and Google's scanner are other apps: what they give back behind the lock waits as an upload of the account behind it, noted as it comes back (`DriveViewModel.behindTheLock`, `leaveTaken`).
- Tables (docs/editing-design.md, "As built: tables"): a CSV or TSV (`TableEditing.open`, the core's `table_open`, found in the load's background read with its `TableDocument`) gets a Table/Text `SegmentedButton` row; Table is `TableGrid` (ui/viewers/TableGrid.kt: a `LazyColumn` scrolled sideways as one, a sticky letters row). Whether the text still fits (`TableEditing.fits`, the core's `table_fits`, nothing indexed) is asked again after every table edit, a draft restored, and when Table is chosen after typing (`TextEdit.tableFitsNow`), and Table goes past a limit; a draft carries its dialect (`Draft.table`), restored with it. A tap edits a cell in an `AlertDialog` whose field asks for no suggestions and no keyboard learning (`EditorInput`, as the Text tab's `EditText`), a tap on a row number or column letter opens its menu, one held and dragged moves its row or column (a `pointerInput` over the whole grid, so the drag outlives the row it began on; where it drops is `TableEditing.boundary` and `dropPlace`), a cell held has both menus inside Row and Column, and a + past the last row and column adds one; each edit is the core's one `TableChange` made to the session's buffer (`TextEdit.tableEdit`, `TableEditing.apply`), so drafts, saves and the stale sheet are the text editor's. A table's saves go through `SaveState.bytes(text, table)` (the core's `table_encode`). Rows are lazy, columns are not: past 256 columns (`TableEditing.COLUMNS_DRAWN`) or the core's 100,000 rows or 8 MiB, Text only. The grid is laid out left to right whatever the phone's language, and a drag drops only when the finger lifts. Tests: `TableEditingTest` (the shared fixture, each change made to a `SpannableStringBuilder`) and `ui/viewers/TableGridTest` (the composable in a Robolectric activity, given real `MotionEvent`s).
- Tests: `TextEditingTest` (the shared fixture's byte and edit cases, a stand-in server keeping versions).

### Image editor

Editing milestone 3 (docs/editing-design.md section 2, the builders' contract; the core's `tools/image_edit.rs`): Edit in the item sheet for an image (`ImageEditing.takes`: JPEG, PNG, WebP or HEIC/HEIF by type or name, a current version, at most 64 MiB) where the file tools are offered (`FolderCapabilities.editTools`, as the text editor's Edit). The bytes decide once read (`ImageEditing.kind`); anything else says "This image couldn’t be opened for editing.", an animated one (`ImageEditing.animated`, held to edit.json's `animated` rows: an APNG whose acTL names more than one frame, a WebP with more than one ANMF frame, a GIF with more than one image, a HEIF with a top-level moov track) "This image is animated, so HushOS can’t edit it without losing its frames.", and past the lower of 100 megapixels and `image_convert_limits(totalMem).max_pixels` "This image is too large to edit here."

- `ImageEdit` (ui/viewers/ImageEditor.kt), held by the view model (`editImage`, `closeImageEditor`; every session end ends it with the text editor, `endTextEdit`): the current version read into memory with the tool reader (`readWhole`, a third of the heap at most; never a file), zeroed at the end. The screen shows a copy decoded upright at most 2048 px a side (`ImageRender.SCREEN_LONGEST`), drawn again off the main thread with the operations scaled; every gesture is recorded as the core's `ImageEditOp` at full resolution. A draft only for the app lock (above). A text being typed, the selection (`ImageMarking`) and the Resize dialog (`resizeDraft`) are kept in `ImageEdit`, so a rotation or an unfold reopens them as they were; never in the saved-state bundle. `HushOSApp` draws both editors after the viewers: a rebuilt activity shows its dialogs in that order, and an editor opened from a viewer came back under it.
- Marks stay objects (docs/editing-design.md, "As built: marks that stay objects"): `data/editor/ImageMarking.kt` holds the list with Undo (`EditList`), the selected mark, the text being typed and what a finger does, over the core's `image_marks.rs`; a drag changes `live` alone until the finger lifts. `ImageRender.draw` draws a mark in the save, the screen's copy and under a finger alike; `ImageRender.layers` makes what is under and over the selected mark; until it has, the finished picture stays and the mark is not drawn over it, where it would show what a redaction above it hides (`ImageMarking.drawn`). TalkBack's nodes stand on `outlines`, one call to the core for a list (each call hands the whole list over), and `markGestures` leaves nothing of a gesture in the marking when the stage is taken away in the middle of one. `ui/viewers/ImageStage.kt` is the picture with its outline, handles, gestures, TalkBack nodes and the field a text is typed in (clear letters over the drawn ones, as long as they are and never wrapped; Return a line break, Done in the bar; its Copy and Cut are sensitive clips, `SensitiveCopies`); `ui/viewers/ImageMarkBar.kt` takes the tools' place in the one row under it. The way from a mark's image to the picture is asked of the core once a list and mark (`ImageMarking.map`, `size`), not at every frame. A mark's other colours are chosen in `ui/ColourPicker.kt` (an area and a strip of hues, TalkBack's and the arrow keys' steps the web's), over the hex field in the same popover; folders and tags don't use it yet.
- A crop being chosen (docs/editing-design.md, "As built: a crop's shape"): `data/editor/ImageCropping.kt` holds it over the core's `image_crop.rs`; `ui/viewers/ImageCrop.kt` draws the box and its row (the ratios, chips from 800 dp and one menu below it with a cross for Cancel; Custom's two numbers, the swap). Shift is the window's (`WindowInfo.keyboardModifiers`), heard with the finger still and let go with the window's focus; Compose changes it on key events alone, which reach a window only while something in it has the focus, so the picture takes it while the box is free, and each pointer event's own modifiers are heard as well. A drag takes what was under the finger as it came down (`detectDragGestures` with `down`): by the first frame after, a quick one has left its corner. The corners exclude the system's Back gesture, and the stage has the room round the picture, where half of one lies. The number keyboard goes away when a drag ends, never when it starts: the picture would move under the finger. Tests: `ImageCroppingTest` over crop.json, and `ImageCropDeviceTest` on a device: touches and keys sent through the system (a quick drag, a corner at the screen's side, Shift in the middle of a drag).
- `data/editor/ImageRender.kt`: ImageDecoder decodes upright (EXIF orientation, a HEIC's rotation) in the source's colour space; Canvas crops, turns and flips pixel for pixel (`PorterDuff.Mode.SRC`, no filter), resizes by halving then one filtered step, redacts with an opaque fill (SRC: alpha 255 over transparency), strokes boxes on their edges, arrows with two 28° wings of `4 x stroke`, the highlighter in a layer of its own composited at 102/255 (`saveLayerAlpha`), text in bold sans-serif with the em box's top at y, its lines 1.2 of its size apart, each mark turned and mirrored through the core's `image_mark_upright`. `Bitmap.compress` (ImageConvert's) writes JPEG 92, PNG, WebP lossy 92 or lossless for a VP8L source; a HEIC becomes JPEG. Skia embeds a colour profile of its own making for the Bitmap's colour space (a Display P3 photo comes out tagged "Display P3 Gamut with sRGB Transfer": the same colours, not the source's ICC bytes; a profile Android can't express as a `ColorSpace`, a LUT one, isn't carried: not tried on a device) and writes no EXIF, XMP or IPTC. The output is bounded while written (`BoundedBytes`, a sixth of the heap) and again once the details are in; the thumbnail is made from those bytes, then the photo's details go in as the core rebuilds them (`image_edit_exif`, `image_add_exif`: a list of EXIF tags, never a thumbnail or a maker note). **Remove location and camera details** (`EditList.removeDetails`, a checkable item in the bar's More menu, off each time the editor opens) keeps the profile alone; it is part of the edit a save renders (`PictureEdit`), a change of its own, and never Undo's.
- Save renders in a `ToolRuns` run (the budget charged through `ImagesPdf.Lease`), then `ImageEditing.mode` (the web's `saveQuestion`): while the editor writes to a HEIC or a motion photo (`ImageEdit.apart`, from `ImageEditing.savedApart` on the bytes opened), always a new file beside it, which the menu says (`apartNote`) ("(redacted)" when it holds a redaction, "(no location)" when a shared one's is removed), never asked; otherwise a save that hides anything a version it would leave behind shows (`SaveRecord.behind`: every version the server lists, each against the edit by the core's `image_edit_hides_more`; any this session doesn't know is `Shown.UNREAD`, however old) asks, and a shared file whose source has a location (the core's `image_has_location` only; shared from `imageSharing`, under the vault the editor opened with, a 401 ending only that vault's session, asked of the server for each save about the file it writes, a copy made since included (`Vault.sharingNow`: the folders above it and what is shared, both fresh, never this phone's rows), where no answer is shared: links or people on the file or a folder above, someone else's share, a family folder; `ImageEditing.ownAudience` walks to the drive's top folder, and a walk that stops short, at a folder the answer doesn't have or past 256, is possibly shared, naming "People who can open this folder") asks when the save removes the details while one of those still shows the place (`Shown.location`) (Save as a new file, Replace and delete the original, Cancel); anything else is a version in the text editor's `SaveSession`. A new file the editor writes from then on only when it landed in the editor's folder (`Destination.holds`); one that didn't isn't counted as saved, so the next save asks again. `ImageSave` (data/editor/ImageEditing.kt): `version`, `newFile` (signed as the source and as the row its name comes from, `ImageEditing.copyName` into `copySources(named =)`; one that lands after the editor went is removed by the run's cancel) and `replaceAndPurge` (after the confirmation: the version, then every version beneath it in one request, or none (`FileHistory.purgeAfterSave`, `Vault.discardHistory`): held to the version just saved and to the file's changes as they were read for the question, plus the save itself, so any other save or restore since keeps them all. Without an answer the history is read again, and nothing is sent twice). A stale replacement offers Save as a copy and Open theirs, never Save on top. `ImageEdit.decide` is the only way from an edit to a save or its question, Save on top's included: while the answer is awaited (`deciding`, part of `busy`) the list is held, and every close goes through `requestClose`, which lets go of it first. While a question or its confirmation is open the list is held (`EditList.hold`: no change, Undo or Redo), and the save renders the list the question described. A Replace and delete that saved but left earlier versions shows "Saved, but earlier versions are still there. Delete them in Versions." (`ImageEditing.saved`) in an alert with OK, and a close (one asked for during the save too) waits for it (`ImageClose.step`).
- Replace and delete is offered where an earlier version may be deleted here (`imageSharingIn`: `FolderCapabilities.change`, a writable family folder included); elsewhere the question has Save as a new file and Cancel. Not yet: pinch to zoom; a lossless WebP whose VP8L chunk sits past 1 MiB of metadata saves lossy.
- Tests: `ImageMarkingTest` on the JVM (what a finger does to the list, what is typed and kept), `ui/ColourPickerTest` (colours to the picker's knobs and back), `ImageEditingTest` on the JVM (the save decision, the question's shared rows, the fixture's names, kinds, animation, Replace and delete against a stand-in that keeps versions and refuses a stale delete, stopped saves), `ui/viewers/ImageSharingTest` (where Replace and delete is offered), `foreign/ImageEditSaveTest` (the whole session over FakeDrive: a folder moved elsewhere, a close or an end while the server is asked, Save on top asking again), `FamilyCopyVersionsTest` (a file's earlier versions deleted through the vault in a family folder) and `ImageEditDeviceTest` on a device (every `pixels` case of e2e/fixtures/images/edit/edit.json, a mark past a flip and the layers round one, photo.jpg and photo.heic keep only Display P3 when asked, every `details.json` photo keeps exactly its EXIF and no earlier picture, quadrants.jpg baked upright), and `ImageGestureDeviceTest` (`markGestures`: a gesture the screen is taken from, which Compose ends with every finger up and already consumed, leaves nothing): `ANDROID_SERIAL=<serial> ./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.hushos.app.ImageEditDeviceTest`. The device tests read `e2e/fixtures/images` as their assets (`convert/…`, `edit/…`).

### Forgot your password

- `ui/account/RecoverScreen.kt`, `DriveViewModel.RecoveryFlow`, `Auth.recover`: email, the emailed link, the kit (scanned, its file, or its words typed), a new password typed once with Show, the new words.
- The words are read by the core (`recoveryPhraseRead`: the list and the phrase's checksum) through `TypedPhrase` (`data/account/RecoveryKitText.kt`), which has the sentences too, the same as the iPhone's. The second step's phrase box counts and names words with it too, and what it sends is read the same way: the text goes to the core as typed.
    - A word that isn't on the list is named and underlined, but not while the cursor is in it and a longer word starts with it.
    - The count is of recovery words, and green only when all 24 can be a phrase. A phrase the checksum refuses is refused here: the core would refuse it after the request.
    - Capitals, accents, spacing, commas and the kit's numbers are forgiven, in the reading and in the core's use of the phrase alike.
- A kit whose words can't be a phrase opens in the word box with them filled in, so the wrong one can be put right.
    - A kit file is known by its own marks (`RecoveryKitText.lineFromKit`), not by its words: one with a damaged word is still a kit. Another file is refused.
- The word box offers paste and select all only (`staysHere`), and asks the keyboard not to learn (`NoKeyboardLearning`).
- Once the link is used up, at the kit step, leaving asks first ("Leave the reset?"), and the answer counts only for the reset it was asked about. Before that Back steps back without asking. On the new words' page Back does nothing, as on sign-up's kit page.
- Reset password always answers: the reason is beside its box, scrolled to and announced. It hides the keyboard but never clears the focus: a second Enter on a real keyboard would then press Back and lose the words.

### Sign-up in the app

- "Create an account" on the sign-in screen runs the web's /register in the app (`ui/account/SignupScreen.kt`, `ui/account/SignupFlow.kt`):
    1. email; continuing agrees to the terms, named under the button;
    2. the emailed code, or the emailed link (`/register/complete#verify=`, `AppLink.Register`, in the manifest's path filters and the web's app-links paths);
    3. name and password (`SignupRules`, the web's lengths in UTF-16 units);
    4. `Auth.register`: OPAQUE in the core, every key made by `account_create` (the account key never leaves Rust), `POST /api/auth/register/finish`;
    5. a normal sign-in, then the recovery kit (`FirstKitScreen`).
- `SignupFlow` holds the steps' rules, the iPhone's twin; the screen only draws it. Change both with their tests, `SignupFlowTest`.
    - One request at a time. An answer counts only for the visit that asked: the person may have gone on to another address.
    - Digits typed while a new code is on its way wait for it and then go by themselves. A refused new code leaves the old one good.
    - The name and password start again when a link confirms another address (`SignupFlow.form`), and stay for the same one: a password typed for one address never makes the account of another.
    - The code's handle is in memory only. It is gone once the code is used or given up on, and when sign-up is left. If the app is stopped before the code is typed, the emailed link still finishes the sign-up.
    - A link that arrives during a request waits for it. One that fails never takes away the code page or the name and password.
- Every password typed for an account that exists goes through `TypedPassword`: sign-in, Change password, Rotate account key, Delete account, Devices and two-step.
    - The web cut passwords at 128 UTF-16 units until December 2026, so a longer one that is wrong as typed is tried once more, cut the same way (`passwordAsBoxHeld`, in the core).
    - Only a wrong password gets the second try: a limit, a lost connection or a second step says nothing about the password.
    - Use `Opened.password` for the rest of the step, never what was typed.
- `SignupRules` is the only password check: the server never sees the password.
- A new account begins with version 3 keys where the server takes them. It falls back to version 2, once, on the code `identity-version` alone; after any other answer, or none, nothing is sent again.
- No plans, prices or invite codes on the way.
- A file picker's sign-in screen sends sign-up to the app's own screen (`MainActivity.SIGN_UP`), where the link opens.
- The words come before Drive.
    - `RecoveryWords.begun(userId)` is set once the account exists, before any session.
    - `HushOSApp` shows the kit (`FirstKitScreen`, read back from the account) whenever the signed-in account is the marker's.
    - It does so until the phrase is recorded as saved, or the server says it was elsewhere (`WordsWaiting`). Continue after an app was picked in the share sheet records it, and so does the three-word check.
    - Android says only that an app was picked, never what it did with the kit.
    - A recovery's new words use the same marker, so an app stopped on them shows them again too.
- A sign-up link opened while signed in is not used: a notice says to sign out first, and the link stays good.
    - It waits for the server to answer for the stored session (`sessionPending`): one that has ended uses the link. Test: `aSignUpLinkWaitsForTheSessionCheck`.

### The recovery phrase on screen

- Nothing shows the 24 words before `PhraseCheck` says so (`data/account/PhraseCheck.kt`; iPhone's `PhraseCheck.swift` keeps the same rules). `Vault.recoveryPhrase` takes a `PhrasePass`, which only it makes.
    - It asks the phone (`ScreenLock`: a face, a finger or the PIN), every time a page of words opens.
    - No screen lock on the phone: the password of the account the words are of, through the vault that reads them, whoever a file picker has signed in since. Too many wrong tries is a no, never the way to the password.
    - `Foreground` counts the times the app left the screen (`MainActivity`; a rotation is not leaving). The check and words made just now each take its `stay` as they begin (before the request, for new words) and count only while it `stands`. Never ask at the end whether the app is in front.
    - Leaving ends all of it: the words, an answer under way, a typed password. Coming back asks. One leaving while the phone's check is up is allowed for: some phones ask for the passcode on a page of its own, which takes the app off the screen.
    - Words made just now are shown at once, once (`DriveViewModel.phraseMade`, `HeldWords.asked`).
    - On the first kit's page, Continue needs no check once an app took the kit: it shows nothing, and that app has just covered this one. The page keeps the kit's version and session for it (`KitTaken`), never the words.
        - Only a named app that isn't HushOS counts (`KitPicked`): the share sheet reports its own Copy and Edit too.
        - The kit's file goes with its page (`KitFileWithPage`), not with a rotation or a fold: the app picked may not have read it yet.
    - Words only in memory (`HeldWords`) are shown on a phone that can't check: they are nowhere else.
- A new page of words uses `PhraseGate` and `PhraseAsk`.
- It guards what is on screen, not the key: the phone still holds what opens the words. Say no more than that anywhere.

## Data and sync

### Mirror and catalogue

- `data/drive/Mirror.kt` (SQLiteOpenHelper: nodes, cursors) and `data/drive/Catalogue.kt` mirror the web.
    - Pull the whole feed once, open rows parents first, then `sync()` pulls only changes.
    - Rows open in batches through the core's `openBatch` (`data/vault/Batch.kt`, `Vault.openAll`; docs/fast-open-design.md, rules 4 and 6), as `open` would one at a time: the batch only opens, and the vault plans and files each batch under its lock. Early opens (a folder on screen, Recent's rows) use every core; the build and syncs use two threads at background priority (`OpenThreads`). A batch is planned again after it opened and opened again under the lock when what the vault holds changed meanwhile. A row the vault holds newer than the feed's copy (a listing's, a write's) is kept, never filed over (nor at the build's handoff, which reopens only early copies older than the build's), what is under it opens under its key, and it is indexed under its own parent. Each batch holds `Vault.openTurn` from its plan to its filing, and a rotation (`Vault.rotate`) holds `syncLock` then `openTurn` from its first staged key to its last commit, so no key changes under a batch but with a newer row (a listing's, a write's); a sync waits for a rotation. Lock order: `syncLock`, `earlyLock`, `openTurn`, the vault's own, `familyCopiesLock`. What doesn't open is filed as unread in the same pass under the lock. Re-planning and filing hold `familyCopiesLock` too, so a write's answer (`adopt`) never lands between them. Family rows and another account's never batch, and a batch the core refuses whole opens row by row. The handoff indexes each row where the row held now is, so one moved after its batch was filed (a listing's, a write's) is listed in its new folder; it reads the parents and puts the index in place under `openTurn`, the vault's lock and `familyCopiesLock` (what `open`, a batch and a write's `adopt` commit under), so no row's change lands between the two. `earlyLock` is fair, and Recent's early rows open in parts of `RECENT_PART`, each its own turn of it: a folder opened meanwhile opens between two parts, never after all of them. Tests: `DeviceFirstTest` (`aBatchIsNotFiledUnderAKeyReplacedWhileItOpened`, `aNewerRowListedWhileABuildBatchOpensIsKept`, `theHandoffKeepsARowNewerThanTheBuilds`, `theHandoffIndexesARowMovedDuringTheBuildWhereItIsNow`, `aMoveLandingDuringTheHandoffIsIndexedWhereItLands`, `aRotationWhileABatchOpensKeepsItsKey`, `anOlderRowListedWhileABatchOpensGivesWayToTheBatchs`, `aFolderOpenedWhileRecentOpensDoesNotWaitForIt`, through `Vault.whileBatchOpens` and `beforeHandoff`).
- The small pictures are in a database of their own, `thumbnails.db` (`data/drive/ThumbnailStore.kt`): sealed trailers by version, with whose workspace each is and when it was last seen, by a count. Past 500 MB those not seen for longest go, a tenth at once. What a family's end couldn't delete just then stays owed (`Vault.rowsGone`).
    - A sign-out empties both files and the log SQLite keeps beside them (`leaveNothing`), which a read under way holds back: it throws then, and the pictures' file goes whole.
    - The mirror held them until this store came. That table goes behind the first screen, a few at a time (`Mirror.dropOldPictures`), never as the mirror opens; a sign-out, a family's end and a refused drive take what is left.
    - Their addresses are asked for up to 100 at once (`ThumbnailAddresses`). What the app holds of them decrypted has a limit (`LastAsked`), well over what one screen shows: what lands is held only while it is still among those asked for last, and all but the last hundred goes when Android asks for memory. What is drawn asks again (`AskThumbnail`).
- What a write's preflight sync files (`requireAtHead`) is owed to the screens (`owedTouched`): every `sync` names it until the view model says it has redrawn it (`owedNow` taken before the sync, `redrawn` after the redraw, which takes off only the entries it saw), so the screens hear of every change the feed brought, whoever pulled it, and a redraw cancelled with its screen loses nothing. Only what was redrawn is taken off: `redraw` says which folders' listings failed (not one the server said is gone) and whether Recent did, and a change in such a folder, or any when Recent failed, stays owed. Tests: `aWritesPreflightLeavesItsChangesForTheNextSync`, `aPreflightsChangesStayOwedUntilRedrawn`, `DriveViewModelTest.aChangeWhoseRedrawFailedStaysOwed`.
- A folder the feed said was deleted, or one inside it (`Vault.confirmedGone`), loses its rows though its listing got no answer (`DriveViewModel.saysGone`). Any answer of the server's comes first. Test: `aFolderTheFeedDeletedLosesItsRowsOffline`.
- Nothing of an account is written to the phone after it leaves. Each `Vault` holds a mirror handle made with the account generation its session snapshot was read under (`Shared.Session.generation`, the upload ledger's `Reservations.generation`, which every wipe moves before it clears the mirror; `Mirror.forAccount`). The generation is taken before the session's preferences are read, and the read made again if a wipe moved it meanwhile (`Shared.session`). A snapshot read before a wipe opens no vault (`Vault.of` answers null, the constructor throws `NotAuthenticated`), so a request that waited through a sign-out writes nothing; a start whose snapshot is refused reads the session again before it shows anything (`DriveViewModel.signedIn` answers false). Every mirror write (feed pages, cursors, refill state, documents, purged folders) goes through `Mirror.write`, which checks that generation inside its own transaction on the connection the wipe's clear also takes; a write after the wipe throws `NotAuthenticated`, so a build or sync under way at a sign-out stops. The parent index (`files-parents.json`) is written under the same generation (`Reservations.whileAccount`). A whole clear also drops `resets`, which names the workspace. Never write `mirror.db` past `Mirror.write`, nor `thumbnails.db` past `ThumbnailStore.write`, which checks the same generation. A small picture says whose workspace it is: a family let go of takes every one of its own (`ThumbnailStore.letGo`, under the copies lock), an earlier run's included, and one still on its way is kept only while the folder's invalidation count stands (`Vault.thumbnail`). Tests: `aWorkspaceAnsweredAfterASignOutIsNotKept`, `aBuildAcrossASignOutLeavesNothingOfTheAccount`, `aSessionReadBeforeAWipeOpensNoVault`, `aSessionReadAcrossAWipeIsReadAgain`, `aPictureStillOnItsWayWhenAnotherAccountSignsInIsNotKept`, `FamilyLeaveTest.aPictureStillOnItsWayWhenTheFamilyGoesIsNotKept`, `DriveViewModelTest.aSnapshotTheAccountWasWipedAfterIsReadAgain`.
- The server's own refusal of the drive (`refusesDrive`: a 404 `not-found`, a workspace without this account's key) takes the kept copy with it, wherever it is heard (the workspace, the feed): off the disk first and in one step (`Mirror.forgetDrive`: rows, small pictures, tags and the workspace; the pictures' file first, and when it doesn't let go nothing goes and the copy stays owed), then out of the vault (`Vault.dropDrive`), then off the screens (`DriveState.withoutDrive`). What was asked for before a refusal is never written after it (`Mirror.refusals`). Thrown on, it is a `DriveRefused`: a screen that waits for the drive says “Couldn’t load your files” with Try again in its list’s place (`DriveState.unloaded`, `UnloadedState`), and what the person did says in an alert what didn’t happen (`Problems.refused`, also when a write heard it as it caught up: `Problems.refusedDrive`), never that an item is gone. What waited is read again one way, for one vault, by Try again or once the drive is served (`loadAgain`); a folder trashed or deleted meanwhile is never listed, whoever asks (`refresh`). No answer, a 5xx, a 401, a 426, a proxy's page and a manager's pause take nothing. Kept files go by their own rules (`Vault.keptGone`). Tests: `DeviceFirstTest`, `DriveViewModelTest`.
- `listChildren`, `recents`, `trash` and `thumbnail` answer from the catalogue first.
    - The Trash only while everything the feed brought in this session is filed (`Vault.catalogueFiled`: null from the page that brings a change until it is filed, and after an emptying until a pull begun after it is), else it is the server's listing. A copy may lack what another device trashed.
    - A list read for want of an answer is this phone's copy and says so (`TagList.fromServer`, `TrashState.kept`): shown, never ticked, counted, restored or deleted from.
- `NodeView.rawJson` keeps the row as served, for the mirror.
- The view model builds the catalogue after `loadRoot()` and syncs before every refresh.
- Family folders are in search and Home's Recent through `data/drive/AreaIndex.kt`, one index per family folder:
    - pulled after the own catalogue is ready and the families pass ran (`DriveViewModel.indexFamilies`), and again after every own sync. The shared crate's `Feed`, one per folder, says what to ask, keep and open (`docs/client-design.md`); `readArea` only answers its steps;
    - its sealed rows are in the mirror's file, in `feed_rows` and `feed_states` (`data/drive/FamilyMirror.kt`, shaped as the iPhone's), so a later launch asks only for what changed. The own drive's `nodes` and `purged` stay apart from them, and its build leaves them alone;
    - nothing from that copy is opened, found or drawn before the server's feed was read to its head in this run: a kept row may be renamed, moved or deleted since, or under a key replaced. The rows are then opened in the crate's order through the family's ledger (`Vault.open`);
    - `FamilyMirror.confirm` marks the copy for the draw at launch (docs/family-fast-open-design.md 3.2, not built): only when the family's latest check was accepted before the pull and still is, and its top folder opened. Every page read takes the mark away;
    - a count per folder (`letGoes`) moves whenever a family is let go of; what was asked for before that is never kept (`Committed.LET_GO`). A refusal (`forgetWorkspaces(rows = false)`) moves the count and keeps the sealed rows; a removal, a folder the family no longer has and an unreadable record delete them. A refusal the disk wouldn't take is owed (`refusalsOwed`, for every vault of the session) and tried again by the next check and before a pull;
    - what changed and what was deleted is judged only once the feed was read to its head (`settle`), as the crate has it then (`Feed.place`): kept copies are deleted on that word. A deletion counts only if the feed went on from the page that named it; one heard halfway is remembered for the pull that ends;
    - a row the feed has newer than the one held (`waits`) answers nothing until it opens: not in search or Recent, not to a link (`unplaced`), and a kept file is “not known”. Where it is now is `Feed.place`'s to say, for what is inside it too. It waits in `pending` and is handed again with every pull, whether it didn't open, the copy had moved on, the opening threw or a key change made here dropped it (`forgetRows`); one that opens counts as a change on a feed that brought nothing. What changed is told even when the pull after it failed (`untold`);
    - the first reading reports no changes, so every row a listing held already is judged by it (`settle`), and a row the index didn't open itself is always compared with `Feed.place`;
    - a row whose folder is missing or gone is never handed out: `areasRead` and `familyStanding` ask `Feed.place`, so it is “not known”, never “not there”;
    - a refill lets go of a row the whole feed no longer names, unless that row changed after where the feed stands: it is kept, and judged again at each pull's end until the feed is past it (`ahead`);
    - rows the disk wouldn't delete are owed (`rowsOwed`): the record that names their folder stays until `rowsGone` says none is left, so the next check tries again;
    - search leaves an indexed folder's cached listings out (`searchableRows`' `indexed`), and `FamiliesModel.rejudge` judges Recent's rows and Search's hits (`showing`) again too;
    - photo backup (`PhotoFinder.thereNow`) asks for more: this vault's own ledger has the folder open (`acceptedCheck` is shared by every vault of the session, the keys aren't), and every row the feed has at its head is told, those in a folder the feed never named among them (`areaHeld`). What doesn't open is never left out in silence: a photo of about its length isn't sent (`PhotoFound.MayBeThere`); nor is a file read to compare it unless `mayRead` says so (the rule for uploads, the core's `backupHeld`): that photo is `PhotoFound.Compares`, neither backed up nor waiting to go up;
    - only the openable folders of families accepted now, or still shown after no answer (`FamiliesModel.indexable`);
    - an index stands only while its folder's invalidation count is the one it was built under (a removal, fork or refusal moves it) and the session is open;
    - Recent collapses own and family rows together (`catalogueRecents(families = true)`); the Files app's Recent stays personal;
    - a hit says where it is (`placeLine`: family › family folder › folders below); a family folder opened from Recent is Home's `folder:<id>:<workspace>`, found by its workspace only.
    - the pass runs through the family session gate (`FamiliesModel.index`): a pass of an ended session drops its answer and its 401;
    - a family's clear takes its rows out of `recents` and `latest` in the same update, and every Recent read publishes through `stillShown`, so a read begun before the clear never puts them back.
    - Tests: `AreaIndexTest`, `FamilyMirrorTest` (the store), `FamiliesModelRacesTest` (marks, removal), `FamiliesModelSessionTest` (ended session's 401).

### The photos' index

- `PhotoKeeper` (`data/photos/`) keeps this account's photos in step with the tree for Photos to draw from: the core's `PhotoIndex`, one for a space (docs/photos-design.md 4.2). The iPhone's twin is HushOSKit's `Photos/PhotoKeeper.swift`, the web's `packages/drive/src/photos.ts`. What a photo is, its order and its sections are the core's; never decide them here.
- `PhotosHolder` (`ui/photos/`, held by `DriveViewModel`) starts it with a vault and stops it with it, and only where the server has Photos switched on (`/capabilities`, remembered in the mirror's documents for a start without a network). Switched off, nothing of it is kept.
- The catalogue's rows tell it what changed (`NodeCache.onOwnRow`, `PhotoNews`), and it asks a few hundred at a time (`VaultPhotos.kt`). A folder that moved, was trashed or went is news of the whole tree, since no row below it changes; a folder read anew where it was is none.
- A walk of the whole tree ends (`walkEnds`, which drops what it didn't name) only if the catalogue was whole and could answer all through it, asked again right before (`photoSpace`), and no row of it was away to be read again (`PhotoRows.away`). Otherwise it is walked again after a while, later each time. News is gone from the vault once it is taken: what fails on the way comes back as news of everything.
- The catalogue says something of the photos only while it was built under the refusals there are now (`catalogueUnder`): another vault may hear the refusal while this one's stays ready. The index is of the drive the vault has open, never of the one its keeper began with.
- It is kept sealed in the mirror's database (`photo_index`, in parts of 1 MB, since a cursor's window holds no larger row), at most every ten seconds and as the app leaves the screen: what was read before a walk ended counts too, since every start walks the whole tree again. One that can't be read just now is tried again, never replaced: only a missing one begins an empty index.
- While a row the feed brought couldn't be read back (`rowsMissed`), the photos stand still (`photoSpace`): what that row was would count as gone. The sync that brings the last of them says "look through all of it". A value's envelopes are read back many at a time (`whole`), and one that can't be is asked for again, never handed over without its key: the core would hold it for damaged. It is passed over until then, since `due` names the newest first and the rest would wait behind it.
- It goes with the rest of the drive's copy, and the folders it goes by (`photo-folders:`) with it: a wipe (`clear`), a refused drive (`forgetDrive`) and Photos switched off (`putPhotos`) delete them in the transaction that says so, and `keepPhotoIndex` and `keepPhotoFolders` write only while the drive wasn't refused since it was opened and Photos is on. Never keep any of it in a file beside: everything the mirror does would have to be done a second time.
- Its look at the backup record (`Backup.folders`) notes nothing: that another device started the record again is said once, to whoever checks it.
- Nothing is done with a photo on the index's word: an action asks the vault for the row (`Vault.photo`, by its id and the version drawn). It answers only for the vault's own workspace and while the drive stands, asked anew each time, those beside it (`Vault.livePhotos`) too. A photo that has another version by the tap is left alone: the page draws the newest in a moment. One that lands between the tap and the opening opens as the newest.
- The page (`ui/photos/`) has its tab only where Photos is switched on (`PhotosHolder.on`, remembered with its server's address, past a sign-out); Settings moves behind the picture on Home then, so there are never six tabs.
    - `PhotoGrid` is a `LazyColumn` of lines, not a grid: every line's height comes from the months alone (`PhotoPlaces`, tested), so the date's handle jumps ten years without laying out what lies between.
    - How many stand in a row is `PhotoSize`; two fingers go from one to the next (`Modifier.pinched`, `PhotoPlaces.pinched`, `gripAt`, `hold`, tested). Below 64 dp nothing is written on a tile, and while tiles that small fly by, or fingers hold them, only pictures already on this phone are drawn (`PhotoAsks.fetching`).
    - Put the page back by the photos that were looked at (`stay`), never by its offset: photos come in above them. What comes in while a finger is down, the page moves or a photo is open over it waits.
    - One drawing at a time: one under way is finished, then the newest is drawn. "No photos yet" waits until nothing is left to be read, except what can't be read just now.
    - `PhotoAsks` (tested) decides which picture is fetched, how many at once and when one that failed is due again. `PhotoPictures` holds them decoded, about three screens of them, and never lets go of one on the screen or right beside it. It hears of low memory from `DriveViewModel`, never by a callback of its own.
    - `DateHandle` stands at the edge from two screens on. TalkBack has it as a slider that goes a year.
- A file's row holds a mark of its photo value, not the value (`PhotoMark`, `data/vault/PhotoValue.kt`): some 230 characters a photo is much of a phone's heap in a large drive.
    - `photoMark` compares, `Vault.photoValues` and `sealedPhoto` read the value back from the sealed record.
    - Whatever seals a record again starts from `Vault.wholeMetadata`, never from a row's `metadata`: going through its attributes throws.

### Feed cursors

- The app, the provider and the transfer jobs share one mirror, but each `Vault` pulls the feed from its own `catalogueCursor`.
    - Why: the mirror's cursor once let the app's sync swallow the changes the provider's catalogue never filed.
- That own cursor counts only within the mirror generation it was taken under (`Mirror.FeedState`).
    - Every clear bumps the generation and marks a refill owed until one reaches the head.
    - So a refill that failed partway is carried on from the mirror's cursor, never jumped by a vault that was already current.
- Pulls hold `Mirror.feedLock`.
- `resync` is heeded only on a pull's first page, as the web client does. Later refill pages sit below the dropped tombstones by nature.
- A refill carries no tombstones. So a build from a whole mirror at the head evicts (and marks gone) every cached row the mirror no longer holds.
- A folder deleted for good hides what was inside until the server purges it, minutes later, and tombstones each item. The feed names only the folder until then.
    - Why: an item whose folder was gone counted as live, so the files came back to Recent and search, one trashed by itself stayed in the Trash, and a launch meanwhile found rows without a parent and pulled the whole feed again.
    - Live means no folder above is trashed or confirmed gone (`NodeCache.gone`, which a trash or purge here marks before the next sync; Info's `NodeCache.live` too). A folder only dropped to be read again is climbed past through `catalogueParents`, which the own drive's rows alone fill: `parents` holds shares' too, and their server picks those ids.
    - The mirror remembers those folders (`Mirror.purged`) while a row here is still in one, so their contents are not taken for a missed page. The catalogue keeps its own copy (`cataloguePurged`, with every tombstone filed since). The Trash leaves out what is inside one of these, and only these: a folder only trashed here can come back, and so can an item trashed by itself in it.
    - That copy is per vault, like the cursor: another vault may have moved the mirror on.
    - Never drop the contents with the folder. One may have been moved out first, its row on a later page, and what is inside it never comes again. Rows that can't be placed stay in the mirror and leave memory (`holdBack`), so an older row doesn't answer for one. When a folder those rows are or wait for arrives, the catalogue goes through `rebuildCatalogue` without another request, which failing would lose what the sync has to tell.
- Any build over an existing catalogue (a reset, a failed rebuild, rows under an unseen folder) goes through `rebuildCatalogue`, which tells Files what differs.

### Who can open what

- `DriveState.access` comes from `/shares/mine`. `ui/sharing/SharingRefresh.kt` asks for it again:
    - at once after every restore (`write(restored = true)`, the batch, a trash's Undo);
    - after a sync that applied a change in the own drive, at most once per 10 s, with one load at the interval's end.
    - Why both: the server leaves trashed items out, and a change can't say it was a restore.
- `access` is replaced only when the marks changed.
    - The marks leave out expired links and count links.
- `accessLoads` moves when what the server lists changed (`SharingRefresh.listing`: share ids with roles, link ids). An open By me reloads on it.
- The trailing load is launched lazy and recorded before it starts: viewModelScope runs a body inline.
- Tests: `SharingRefreshTest`. It has iOS's `SharingRefreshTests` cases, plus a load due at once on an immediate dispatcher is neither lost nor left blocking the next.

## The Files app (DocumentsProvider)

### Which drive Files reads

- While the app has a vault, the provider reads that one (`LiveVaults.of`) and holds none: a phone's heap may not hold a large drive twice. Its own (`vault`) lasts only while the app has none. Never keep a vault past the request: an open file keeps its save's target and the account's generation instead.
- The app's vault holds shares too. An id from another app goes through `nodeId`/`folderId`, which refuse what isn't in the account's own drive.
- Family folders have a light vault of their own (`families`), whichever drive is read.

### Telling Files about changes

- Files keeps a folder's listing until that folder's children URI is notified.
- Every `Vault` write, and every `Vault.sync` that touched something, notifies the folders it changed through `FilesRoots.foldersChanged`. A folder deleted for good is told with every folder inside it: the feed names those only later.
    - The top folder is notified by both `root` and its node id.
- A new write path that bypasses `Vault` must do the same.

### Polling and refresh

- Once Files has its listing, Android caches the HushOS process and freezes it within seconds, so a provider thread can't poll.
- `FilesPollService` polls every 30 s until 2 minutes after the last listing, or until the screen goes off.
    - It is a `JobService`, not WorkManager, which may run work in the process without a job.
    - The owner chose 30 s for 2 minutes over 10 s for 5 minutes.
- DocumentsUI itself waits about 10 s after a notification before it asks again.
- Its swipe-down calls the provider's `refresh` (logcat `RefreshTask: Provider supports refresh and has refreshed`).
    - That queues a sync behind any running pull, tells the folder, and holds the binder at most 5 s (`ProviderRefresh`).
    - A false answer makes DocumentsUI reload by itself.
- Whether Files by Google's pull-down calls `refresh` is unverified: the emulator images have no Files by Google.
- Tests: `FilesChangesTest`, `FilesRootsTest`, `FeedPullsTest`, `ProviderRefreshTest`.

### Files that are on this phone

- A file whose bytes are here (kept, or read by an app before and still in the cache) is asked for all the same: the drive's feed or the family's check, its folder, and the address of that very version (`HushOSDocumentsProvider.read`). Only the bytes come from the phone. A newer version is downloaded.
- The answer that gives the address also says what the file is by now (`Vault.asServed`), since it is given of an earlier version and of a file in the Trash as well. In the Trash, the file doesn't open; as another version or in another folder, the read starts again, once. A file that isn't on this phone is held against the same answer as its download begins (`Vault.download`, `forApp`), and what changed since is looked at anew, once, the same way (`read`, `again`; for an edit, `currentCopy` and `ProviderFamilies.readCopy`). What it says of the file counts though it brings no address; one nobody can read is an answer too, and opens nothing. What is above it is asked with `Vault.liveItem`, which goes past a folder that doesn't open here.
- The server's answer decides, whatever it is. `noAnswer` (`data/drive/Answers.kt`) is the one place that tells an answer from none: no connection, none in time, 408, 429, 5xx but 501, and a refusal without HushOS's own code and words together (`ownRefusal`), or a page in an answer's place. What went wrong on the phone is neither. The iPhone goes by the same list.
- What may stay open goes by `FamilySync.transient`, which is that list. Whether waiting work is tried again goes by `FamilySync.mayPass` (`FamilyState.Failed.again`), which also takes the errors of 500 and up the app makes of an answer it can't use, the `UnreadAnswer` of a route's reader (`reading`), and the file store's.
- Without an answer a copy opens by one rule, `files/WithoutAnswer.kt`, and by nothing else: App lock off, the stored session, the feed read to its end, nothing the server said since against the file or a folder above it, exactly the current version, no save waiting. Of a family folder also this phone's record of the family, with nothing of an end or refusal left to finish. It is judged again once the copy is ready, and last of all by the refusals that stand (`StandingNoes`).
- Where a copy would open so, the asking gets 10 s, all of it together (`Asking.within`); a no within them decides, however long the rest takes. Then `Silence` lets the next files open by the rule at once for 5 s, until any answer or another network.
- What the server says of single items is noted by `data/drive/ItemsSaid.kt`, which hears every answer to `DriveApi`: rows newer than the feed was read to, and refusals of an item, by the code that says which item is meant. In the mirror's file, so the next process knows it. A refusal ends with the feed read to its end since, never with an answer that has the item: a row says nothing of the folders above it, and a version's address is given of a file in the Trash too. Only an upload's `complete` speaks of its file. A look at copies on the server (`checkCopies`) is heard item by item, a replaced one as the version asked about. What the disk doesn't take shuts the copies of that drive or folder until then, a page of the feed that came and wasn't written included. A new route that names an item in its body: see `Asked`.
- A no to what all files of a drive wait for (the drive, its feed, the list of families or of their folders, a family, its lists or identities), and a 426 to anything, stands in `data/drive/StandingNoes.kt`, one for each session, shared by the app's vault and the Files app's. Only the answer to the same question, asked after it, takes it off, once the route's own reader made something of it (`took`: a new one calls it after decoding), and not where the reader passed over a row it can't read (`GroupsApi.read`, `whole`; `DriveApi.changes`); every 426 heard by then also the look that says this version is served (`AppUpdate.heard`, `ask`).
- Every answer to a request that carries the session is read through `StandingNoes.answer`, which hears its status before the body and a refusal's words after it: `DriveApi`, `GroupsApi`, `Auth` (the session check included) and the phone notifications' (`pushRequest`). A new way to send one does the same. A 401 ends the session there, whoever still waits, and a 501 needs no words either. The session is taken back by the answers `took` hears and by the session check, asked after the 401; a public route or an answer nobody could read says nothing of it.
- What outlasts the process: a session's end, a family's end or refusal, and what was said of single items are on the disk. The standing refusals aren't, so after a restart without a connection they are not known until the server is asked again. A file asked for while the session is over asks to sign in, whichever request heard it.
- A file already open in another app stays readable there: it holds a plain file descriptor. The next open is asked again.
- The readable copies (`cache/files`, a family's in `cache/opened/family/<workspace>`) go at the app's first start in a process, with App lock, at sign-out, a day old at any start (`DecryptedCopies`), and a family's with its end, a refusal or a folder it no longer has.
- Tests: `FilesKeptTest`, `ItemsSaidTest`, `StandingNoesTest`, `StatusHeardTest`, `ProviderFamiliesTest`.

### Provider rules

- Moves answer with the moved document's id. DocumentsContract reads null as a failure.
- A rename's, move's or restore's answer has no current version (as the server answers). The row keeps the version it held.
- Another app's write starts from the current version when its mode keeps the contents (`WriteModes`).
    - "wa" and "rw" keep it; "w", "wt" and "rwt" truncate.
    - This holds on the personal path and in family folders.
- A client reading on its main thread gets `NetworkOnMainThreadException` from the provider (StrictMode travels over binder), personal files too.
- Families in Files and other apps' saves have their own sections: [Families in the Files app](docs/families.md#families-in-the-files-app) and [Saves from other apps](#saves-from-other-apps-write-backs).

## Sharing, links, reports and rotation

- `data/drive/Links.kt`: owner link views, `PublicApi` without a cookie, `LinkVault` for a visitor, `Reports`.
- `data/trust/Contacts.kt`: pins, owned shares, shared-by-me rows, and the matching `Vault` functions.
- `Auth.rotateKeys` and `Auth.recoveryKey`.
- The UI lives in `ui/sharing/LinksUi.kt`: share sheet with People and Links, link browser, report dialog, contacts sheet, phrase grid.
- By me is one row an item (`outgoingItems`, `sharedWith` in `data/trust/Outgoing.kt`, the web's sentence). A tap opens the item, as in With me; who can open it is in the row's menu.
- Shared folders open through `BrowseScreen(start = root)`.
    - So they get search, select, the paste bar and the add button, in the granter's workspace.
    - While a key change runs in a shared folder, the share carries its key from before (`prevShareEnvelope`, same granter, same checks) and a re-keyed folder below its own (`NodeView.previousKey`): both are kept in `NodeCache.previousKey` by epoch, and what the change hasn't reached opens under them. One that doesn't open costs only what is still under it: those items are left out of the listing until the change reaches them. They go once the server stops serving them. Tests: `VaultAttributesTest`.
    - A share naming this account's own workspace is refused in any letters, before either key is kept: `NodeCache` keys everything by the lowercase workspace id, and `checkShare` compares the same way.
    - Pasting a copy across drives re-uploads (`copyAcross`). A cut never moves into or out of a share across drives (`Vault.mayMove`, `SHARE_MOVE_REFUSED`): the server refuses `moveOf` there, so Copy is the route.

### What a share or link is of

- A share or link names the item's change number (`changeSeq`) as the sheet showed it, in one's own files and in a family folder, and the server refuses another (409 `stale`).
- `Vault.asShown` then lists the item again (a family checked first) and sends again, up to three times, only while it opens from that listing (`listedNow`), never from the row held before or one read anew since, with its name and contents still the ones shown; otherwise it is said. A share refused though nothing about the item moved looks the person up again and goes once more if their keys did, as one of those three tries (`unexplained`), never over an item that isn't as it was shown, or that the family no longer lets this account share.
- The answer gives the number the grant left, which the next from the same sheet names (`OwnGrants`).
- Test: `GrantSeenTest`.

### Links that let people add files

Design: `docs/editable-links-design.md`; what the phones do otherwise is in section 15, A5.

| File                                                   | Role                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------- |
| `data/drive/AddLinks.kt`, `AddLinkWords.kt`            | The routes' answers; every sentence about such a link                     |
| `data/vault/VaultAddLinks.kt`                          | Making, changing, ending and undoing one; who may                         |
| `data/drive/LinksSeen.kt`                              | The highest version read of each family folder's list of links            |
| `data/drive/TakingIn.kt`                               | The rounds. Tests: `TakingInTest`                                         |
| `data/vault/VaultTakingIn.kt`                          | What waits, opened; the proof of its sizes; the files made of it          |
| `ui/sharing/AddLinksModel.kt`                          | Beside `DriveViewModel`: every request belongs to the session it began in |
| `ui/sharing/AddLinksUi.kt`, `ui/sharing/ArrivalsUi.kt` | The screens                                                               |

- Nothing shows, and nothing is asked, while the server doesn't offer them (`addLinks` in `GET /drive/capabilities`). The share sheet waits for that answer: a new link would otherwise be one to view, to somebody who wants to be sent files.
- `TakingIn` decides what goes in and what is set aside, over `TakingInParts`, so its tests need no drive. What the person chose or agreed to lives as long as the app runs unlocked.
- Whether the drive may be changed, and whether each file is still meant for that folder, is asked again as the request leaves. Keep that check last. "Add here" means the folder a group is shown for, and takes back another one chosen before.
- A name its sender typed proves nothing. Show it only through `SentBy.words`, which says "by link", and where room is short through `SentLine`: the name is cut, those words never are.
- Before a deletion that takes waiting files with it, the count is read as the question opens (`WaitingLoss`), and the button waits for it. What is deleted is what was counted. That list goes with the request (each of them, and one kept and sent again later), and a refusal for more files asks again with the new number: nothing sends again by itself, and links are turned off only by an answer to the second question.
- A file leaves the app through `AddLinksModel.handOver` only (an archive's item, saved, through `mayLeave`), with a `Leaving`: its name, its version and how it came, as they are at that moment. A kept copy's `byLink` was written down as it was kept; null means that isn't known, and then a name that can run is asked about. `LeavingTest` counts the ways out.
- A second go after an answer that was lost sends the same request, unless another folder was chosen since. The drive is read to its head first, so what the lost one made is found.

### Rotation on revoke

- Revoking a share rotates the subtree (`data/vault/Rotation.kt`, the same protocol as the web).
- The key change is owed (`PendingRotations`) from before the stop is sent, so one whose answer is lost still has it at the next Drive open. A refusal owes nothing.
    - Only a rotation started after a stop landed clears what it owes. The server hands back one still running, which may have given that person the new key: `rotateInTurn` ends it, then starts another. The entry names the target of its own (`PendingRotations.began`), so a plain restart resumes it once.
    - An item in a trashed folder, or refused as `rotating`, stays owed and holds up no other.
    - Everyone stopped at once is ended first, then the keys change once (`DriveViewModel.revokeShares`). What didn't finish is said until read, in the iPhone's words where they are true here (`StopWords`): an owed change is finished at the next start, not when the connection is back.
    - Test: `StoppedAccessTest`.
- **A key the server hasn't taken is the walk's alone** (`pending` in `rotateSubtree`), never the vault's cache: the walk holds `syncLock` and `openTurn`, writes take neither, and an upload, a new version, a rename, a share or a link sealed under it with the old label is lost if the batch is refused, and unreadable if it lands. Each key goes to the cache once the server applied its node, its row forgotten first.
    - Up to 1.15.1 it went to the cache at once. What that left (a child wrapped under the folder's new key with its old label) is tried in the walk with the folder's present key at that label, counted only when its name and every version open, and wrapped again under its true label (`recovered`; the iPhone's walk does the same). Nothing else gets that second try.
    - **What this can't bring back:** when 1.15.1's batch for the folder was refused, the key the file was sealed under was dropped with it. That file is lost for good, and a key change sets it aside.
- A share or link a node lists that the ledger read at the walk's start doesn't hold (made during the walk) has the ledger read again: left out, the server would end it. Still not in it (its maker saves the ledger after the grant), the node is left for a later page, and past the walk's rounds the change waits. Not for ever: nothing records a grant whose maker stopped before the ledger's save, so ten minutes after this device first met it (`unknownGrants`, in memory) the node goes without it and the server ends it, as before.
    - Test: `WalkWritesTest`.
- Never send a node beside its parent in one batch (`deferChildren`).
    - Why: the server judges each node on its own. Another device can win the parent while this one wins the child, sealed under a key nobody kept.
- A page of work that took no new keys is passed, as on the iPhone (`WorkCursor`): what doesn't open, or can't be tried yet, comes first in the work for good, and starting over there would hide everything after it. Four rounds of the whole work with nothing applied end the walk (`RotationStuck`).
    - Test: `DamagedItemTest`.
    - The family's walk uses the same cursor: a page the server refuses whole hides nothing after it (`FamilyWalksTest`).
- Nothing is called broken before every key it and its folder have had was tried (`KeptSpares`, the core's `KeptKeys`), in both walks. What the server kept is read once for a change, when the first thing in it doesn't open, outside its locks (`KeptWanted` leaves them). Which pages count as everything, and how many are asked for at once, is as on the iPhone (`KeptSpares`). What a change did before it left its locks is counted on (`KeptSpares.done`, `leftOut`).
- A batch goes in parts of at most 4 MiB, each node whole (`rotationParts`), in both walks. Each part is settled as it lands.
    - Test: `RotationPartsTest`.
- A parent another device re-keyed is read from the server (`adoptServedKey`) before its children are wrapped under it.
- A move within one drive, and a restore to the top folder, name the epoch of the key they wrap (`DriveApi.Rewrapped`), which the server checks against the item's.
    - `Vault.rewrap` wraps a key only after it opened its own row's name record (`opensUnder`; the ledger does as much in a family folder): a key change running on this phone holds new keys beside rows it hasn't sent. `adopt` never files a write's answer under a key that doesn't open it.
    - A `stale` move is listed again and wrapped once more; a restore is said, and the Trash read again.
    - Test: `MovesTest`.
- **Every move, restore to the top folder and rename names the change number of the row its key came from** (`Vault.seen`), only when that row's own envelope opens to the key held. A swapped key has the epoch of the one it replaced, so a number read beside a key opened earlier could have the server drop the only copy of the right one. Not sure, it names none, and what it replaces is kept.
    - A new version's name goes only under the key its file's row has when the completion is answered (`finishLanded`): after a lost answer that can be another one than the upload began with.
- Test: `RotationRaceTest`. FakeDrive judges each node; `rekeyedElsewhere` and `beforeRotationSend` stand in for the other device.

### Kept keys and names

What someone else's move or rename replaced, which the server keeps for the owner's device, or a family manager's (`data/vault/Kept.kt`; docs/drive-design.md, "Envelopes kept after a move or a rename"). What to make of a page is the core's (`judge_kept`), by `crates/hushos-core/fixtures/kept-cases.md`. The rules are the iPhone's (apps/ios/AGENTS.md, "Kept keys and names").

- The feed's `kept` says there is something (`keptSaid`). `DriveViewModel.settleKept` looks after each sync that reached the server, last of all. The Files provider doesn't.
- A page is read and judged with no lock held. The server's text goes to the core as it came.
- A repair's key change is owed (`PendingRotations`) from before the move goes.
- An item set aside that opens after all gets its change begun as one (`RekeyTop.frozen`). An ordinary change of it would end at once with nothing done.
- An error on one item is that item's (`setAside`), and the pass goes on. What was left, and when the next look may be, is in `KeptLooks`.
- The budget of a pass, the confirm's errors, the judge's refusals and when the line is said are the iPhone's (apps/ios/AGENTS.md, "Kept keys and names"): `KeptBudget`, `KeptPassing`, `KeptPage.stamp`.
- "Restored after Carol’s change" is on the item's row and in Info (`RestoredMarks`), until that row is opened or that Info closed, for 30 days.
- A 409 `owner-first` is said in the server's words (`Problems`). Every other 409 has the app's own.
- Tests: `KeptTest`, `KeptFamilyTest`, `RestoredMarksTest`, against `KeptShelf`, which keeps by the server's rules.

### What a key change's batch replaced

The iPhone's rules (apps/ios/AGENTS.md, "What a key change's batch replaced"), in `data/vault/Replaced.kt`, with the core comparing.

- The files that decide are read on a network that isn't metered only (`filesCost`).
- What it could do nothing about is in `replaced-looks.json`, deleted at sign-out.
- Tests: `ReplacedFamilyTest`, against `ReplacedShelf`, which keeps by the server's rules.

### What doesn't open in a key change

The iPhone's rules (apps/ios/AGENTS.md, "What doesn't open in a key change"), in `data/vault/Looks.kt`, with the core's `WalkLooks` deciding.

- A walk that wants a look, or what is kept, ends its turn (`LookWanted`, `KeptWanted`), and `Vault.inTurns` gets them with no lock held. Whom it left out, and how far it got, stay in its `KeyChange`. A family's walk asks between its batches.
- Tests: `LooksTest`, `KeptTest`, `KeptFamilyTest`, `FamilyWalksTest`.

## Identity and trust

### Post-quantum identities

Design: `docs/identity-pq-design.md`.

- `data/account/OwnIdentity.kt`: `openOwnIdentity` opens the identity and upgrades a version 1 one before anything is signed.
    - The upgrade is `identity_complete` (made seeds, the same on every device), `POST /api/auth/identity/upgrade`. A 409 adopts the identity another device stored.
    - `Vault.identityKeys()` goes through it, and `loadRoot` calls it first.
- A version 2 identity moves to version 3 where the server takes them (`docs/identity-v3-design.md`): `Vault.moveToLargerKeys`, the steps in `largerIdentity`.
    - Only the app's screens call it (`DriveViewModel.moveToLargerKeys`, in front), once for each vault. The Files app and the jobs open what is stored.
    - Nothing may wait for it: no lock is held while it asks, and the keys in use stay until `OpenedIdentities.replace`.
    - Whatever the server answered, its identity is read again and that one opened. The answer's own never is.
    - Which identity is open after which answers is one table for the web and both phones: `crates/hushos-core/fixtures/own-identity-cases.json`.
- `AccountKey` is the account key with its version, as the device's record holds them. What is sealed under it for the server names that version, never a grant's.
- A refused write that says `data.identity: "upgraded"` (`newerKeys`) has the identity opened anew. The refusal stands.
- Reading "my identities" comes before reading an envelope: the core opens an envelope newer than those, never an older one.
- `SettingsMark` keeps the settings sequence, whether a version 2 settings document was seen, and `(keyVersion, identityVersion)`.
    - It refuses the version 1 form once version 2 was seen.
- The rollback marks are one record per account in `noBackupFilesDir/marks/<slot>.json`.
    - Sealed by the core under a key from the settings key (`rollbackMarksUpdate`, the web's format).
    - `Vault.marksKey` finds the key: the envelope kept beside them, then the vault's key, then the server's (made only to keep a first mark).
    - A record that does not open is `MarksUnreadable`; a mark that can't be kept is `MarksUnsaved`. Either fails the step.
    - A catch that turns any error into a refusal with words (these, the guards', `NotCaughtUp`) lets `SessionEnded` through first: once the session has ended, nothing is said.
- `AccountStore.wipe` (sign-out, deletion, removal) deletes the marks.
    - It also deletes the plaintext `settings-seen.json` earlier versions kept across sign-outs. The first read folds it in and removes it.
- Own words are `identity_fingerprint_of_keys` over the four opened keys.
- `OpenedIdentities` (in `OwnIdentity.kt`) keeps the opened identity and the history for `Vault`.
    - Opened under its lock; `forget` waits for an open under way.
    - A history read is kept only while the identity it was read beside is still the one in use.
    - What didn't open (`unopened`) is written under the lock for the identity in use, and forgotten with it.
    - `OpenedIdentitiesTest` holds the fake server's reply to prove each.
- Once a replacement landed, `Vault.replaceSharingKeys` doesn't fail for want of an answer: it says some shares wait, and the next open finishes it.
- Trust loads overlap, handled in `Integrity.kt`:
    - The view model's `refreshTrust` (each call follows a change) keeps only the latest one begun (`TrustLoads`).
    - The provider's `trustFor` (asked from many threads per listing) shares one load (`SharedLoad`).
    - `reset` names the current vault under the provider's `vaultLock` (one Vault per session). A request still holding a dropped vault loads for itself, never shared or kept.
    - Tests: `TrustLoadsTest`, `SharedLoadTest`.
- A followed pin always keeps its own signing key among the previous ones (`previousKeysAfter`).
- One settings read for the readers that only look:
    - `loadSettings`/`settingsServed` always read now; `Vault.settingsToLook` hands back the last fresh read for up to `SETTINGS_REUSE_MS` (10 s), as the web's `lib/trust/contacts.ts` does.
    - Look-only readers use it: a family sync's acceptance and settle (`familyPin(groupId, look = true)`), `vouched`, `checkedFamilyWith`, `contacts()`.
    - Everything else reads now: every family act before it sends, every read in the `GuardTurn`, `updateSettings`'s base, rotation, the re-seal pass, a push's names.
    - The copy is dropped when `TrustMemory.generation` moves (every guard commit; every save, before its PUT and again after it), on any failed read (no answer, the identity or marks unreadable, a rollback), and after the window; a copy older than the marks another vault raised is read again.
    - Look-only readers therefore see another device's change, a server rollback included, up to 10 s late; a fresh read refuses a rollback at once.
    - Tests: `SettingsReuseTest`.
- At launch `loadRoot` loads the trust set beside the workspace, and the family pass runs on its own: Home's loading state never waits for it.
    - `refreshTrust(join = true)`, only from `loadRoot` and `onForeground`, joins a load already under way for the same vault and generation; one begun before a guard write or a save is not joined, and one joined that didn't settle the trust set (failed, or overtaken) is loaded once more, only while that vault is still the session's. Every other ask follows an act (a check, Continue, a key replacement, Try again) and loads afresh.
    - The join is `JoinedLoads` (`data/trust/Integrity.kt`): it holds a vault only while its load runs, and the view model clears it wherever it drops the vault (sign-in, sign-out, a lost session, deletion), so a signed-out vault is never kept reachable. Test: `JoinedLoadsTest`.
    - A non-forced `refreshFamilies` waits for a pass already running for the same session (then finds nothing due) rather than run a second; never from inside a pass (`InFamilyPass`), and never on an ended session's (`reset` lets go of it). Test: `FamiliesModelSessionTest`.
    - A pass asks route 25 once: `FamilySync.pass()` holds the answer in a coroutine context element (a thread-local that follows the pass's coroutine), so only its own syncs see it, and it ends with the pass's coroutine.
    - A chain call that lands (`sendKept`'s `finish(CallEnd.Landed)`) or a walk that ends moves `FamilySync.landings`; a listing asked for before it is asked for again. Test: `FamilyManageTest`.

### Pins and shares

- `data/trust/Contacts.kt` mirrors `packages/drive/src/trust.ts`.
- `ServedIdentity` is the served shape everywhere: lookups, granters, grantees, rotation work, operators.
- `ContactPin.trust` is the core's `pin_trust` (verified, seen, legacy, invalid); `compare` is its `compare_pin`.
- `commitment` is the core's `key_commitment`. Never use `fingerprint`, which every first-seen pin holds as `""`.
- `granterKeysOf` opens suite 4 with the pinned Ed25519 key and the served ML-DSA key whose digest the pin holds.
- A pin is written only over a contact whose keys statement holds (`Contact.upgraded`).
- Shares are suite 4 (`SHARE_SUITE`) between version 2 identities and suite 5 once either is version 3; the core picks the form (`shareSealTo`, `shareOpenWithAny`).
    - The re-seal pass seals anything older. It runs after this device's upgrade and after every words check.
- The web test fixtures (`crates/hushos-core/fixtures/web.json`) are parsed with `Auth.identityEnvelope`, as the app parses served ones.

### Contacts without comparing words

Design: `docs/optional-verification.md` sections 2 and 6. Twin of iOS's `Vault+Trust.swift` and `ContactGuard.swift`.

- `data/trust/ContactGuard.kt` is the contact guard: one record per account in `noBackupFilesDir/guard/<contact_guard_slot>.json`.
    - Sealed by the core (`contact_guard_seal`/`_open`, HKDF from the settings key), with the settings key's envelope beside it.
    - Found through the vault's `marksKey`, as the rollback marks are.
- Failure states:
    - A record there that won't open is `GuardUnreadable`, never first use. Everyone pauses: "HushOS couldn’t check this right now."
    - A write that can't be kept is `GuardUnsaved`.
    - A commit over a stale revision is `GuardRaced`.
- Writes are read-change-write under one process-wide lock (the provider shares the process) and a sign-out generation.
- `AccountStore.wipe` deletes it (`ContactGuard.deleteAll`).
- `GuardTurn` serialises acts, and the readers that judge from the guard, across the app's and the provider's Vaults.
- `data/trust/ContactTrust.kt` orders the reads and writes. Every rule is the core's: `pin_of_served`, `pin_trust`, `compare_pin`, `key_commitment`, `pin_first_seen_of_legacy`, `guard_agrees`, `guard_entry_next`.
    - `stand` says where this phone stands with one person.
    - `commitTrust` writes the pending act, saves, then commits the guard. It writes the act again before each compare-and-set attempt (`updateSettings(beforeSend =)`).
    - `guardFor` finishes a pending act whose save landed.
- A contact's own upgrade to larger keys comes as a link beside their keys (`ServedIdentity.upgrade`) and is followed on sight (`along`), with no notice. The pin notes it as `keysUpgradedAt`, never `keysReplacedAt`.
    - With contacts full it is used unsaved. The save isn't tried again until the settings change (`TrustMemory.upgradesWithoutRoom`).
- Anything that leaves shares on older keys (`resealShares`: Continue, They match over new keys, a followed succession) is queued in `ShareSeals.queue`.
    - Queued before the save that owes it, and again when a later read finishes the act.
    - The re-seal pass seals queued people regardless of the seal record.
- Acts:
    - `addContact` (no words);
    - `lookup`, `continueWith`, `theyMatch`;
    - `remove` (records `removedContacts`);
    - `trustGrantee` (share, rotation via `granteeSealer`, the re-seal pass);
    - `trustGranter` (mounting: `MountPass` reads settings once per pass, one verdict per granter and full served identity, `Contact.trustKey`);
    - `openWaiting`.
- `Settings.setPinOnce`:
    - moves a pin stored under the id in other letters (raw JSON, every field) to the served id;
    - forgets the removal;
    - forgets removals oldest first for room;
    - refuses past 64 KiB with "Your contacts are full. Remove someone you no longer share with."
- Verdicts: `Trust.of` takes `effectivePins()` (the guarded view).
    - A first-seen pin's records read `SEEN`: no mark, and Info's "Added by" with "Not verified · Check it’s Maya" (`seenByOf`).
    - The mark's words are 6.12's. Its way out is Check it's Maya (a pin that vouches for nothing) or Check who wrote this (Add someone with `writer`, then the words).
    - `Main` shows that step (`DriveViewModel.contactStep`), so it outlives the mark.
- UI (`ui/sharing/ContactsUi.kt`): `ContactStepSheet` takes the place of the sheet it was met in.
    - It covers Add someone, Check it's Maya with the mismatch path and Remove, and "Maya's account changed" with both variants and Technical details.
- The share sheet's lookups (`Vault.shareeChanged`):
    - kept a minute (`cachedLookup`);
    - forgotten on Continue, They match and removal;
    - three at a time (`ShareeChecks`);
    - never on the sheet's own reloads;
    - a failure is said.
- Stop sharing never waits on Review.
- Tests: `ContactGuardTest`, `ContactTrustTest` (FakeDrive serves lookups, successions, `startOverGrace`, settings edits and a lost save answer), `UpgradedContactTest`, `SettingsTest`.

## Transfers

### Job names and accounts

- Transfer jobs carry no file or folder name in WorkManager (input, tags, output).
    - Why: its SQLite file keeps pruned jobs in free pages, and sign-out can't empty it.
- Names live in `JobNames` (`job-names.json`, an account file), which the panel and workers read. `JobNamesTest` holds the requests to it.
- Each job carries `TransferQueue.accountTag`, a digest of the user id.
    - The same account signing in again keeps its jobs; another account never runs them.
- A transfer job writes for its own account only.
    - It remembers the wipe generation it started in.
    - It does nothing for a job another account queued (`TransferQueue.sessionCurrent`, by the account tag that upload and keep jobs carry). Its failure output keeps its inputs.
    - A job that failed as its session ended has no row yet: `watchQueue` prunes nothing until `recordUnrecordedFailures` could say it, or its copy would wait unseen until the app starts again.
    - The panel rebuilds rows only for its own account's jobs, under the same lock.
- Every write a job makes after a blocking call goes through `forItsAccount`, under the lock the wipe moves the generation in.
    - That covers its failed row, its notification, its `LandedJobs` mark, its waits and its landed row.
    - So nothing of an account that signed out reaches the next one.
- Every download (`Vault.download` → `Resumable.download`'s `guard`) writes only under the wipe's lock for the vault's account, after the copies lock.
    - A wipe that comes before the vault closes stops them.
- Sign-out closes the vault off the main thread, still before the wipe.
- Sign-out waits for no network (`Auth.signOut`): the session and the keys go in one write, then the files, then sign-in shows, and the server is told behind it from memory. Nothing reads its answer.
    - `AccountStore.leave` leaves a mark until everything went: a sign-out the app was stopped in, or whose keys or files the disk refused to drop, is finished at the next start (`Auth.finishSignOut`) or by the next sign-in, which stores nothing until it is. The files go either way. The mark is written before anything waits (WorkManager can take five seconds to stop the jobs).
    - While the mark is there `Shared` answers nobody (session, account key, device key), so the app, the Files provider and every job needn't know of it.
    - Only the leaving account's jobs stop, by their tags (`TransferQueue.accountTag`, `FamilyWalkWork.cancelSession`), once it is settled whose the phone is.
    - What a late answer brings (a password change's key, a rotation's session) is stored under `SessionGuard.storing`, and only while the account is still here. That lock is never held for a server's answer; `signingIn`'s is, so sign-out doesn't take it.
    - A sign-in the app makes by itself (after a password change, a rotation's probe and step, once its words are saved) belongs to the session the change was asked under (`SignInBy.change`, never a default). It asks before each request, not only before it stores: the finish ends the session this device has at the server, which may be a newer one.
    - A rotation's words still show if the person signed out meanwhile (`HeldWords.left`): they are the account's now. Saving them leads to sign-in, never back in.

### Save to HushOS and the app lock

- What counts is the press (`SaveViewModel.save`): it asks `AppLock.isLocked`, never whether the drive is closed. A lock on the main thread drops the key at once and closes the drive later, on another thread.
- Everything the sheet shows of the drive goes in `lockUp`, on the lock's first word (`AppLock.state`).
- A Save pressed before the lock is kept: your own folder's goes to the queue as it would offline (`SaveTargets.save`), a family folder's goes on by itself after the unlock (`pressed`), since a family is never queued unchecked. It goes on for the session it was pressed in alone, and into its own folder, whatever was last added to.
- Whether a lock stopped it is read from the lock and the drive the press used, never from the error: a request the lock cuts off looks like a lost connection.
- Tests hold back what the lock closes (`AppLock.aside`) to get the late order on purpose (`PickedNamesTest`).

### Upload reservations ledger

- Every server upload reservation is on one ledger with one rule (`Reservations`, `upload-reservations.tsv`).
- Reading it:
    - Only a ledger that isn't there reads as empty.
    - Any other read failure, or a line that doesn't parse, is `LedgerUnreadable`: retried, and nothing is reserved or written over it.
    - Every begin, a queued job's or not (a share's upload, Files writing a file back), first reads the ledger (`requireReadable`).
- Writing it: a write is moved over the old ledger whole. A refused move fails the write and leaves the old one as it was.
- A reservation has a record from the moment `begin` returns until it is definitely settled. Settled means:
    - a completion that succeeded;
    - an abort answered as releasing it (200) or as completed (409 "already finished"), asked for at once when a part or the completion is refused, a 403 or 404 for access that ended included (the room is the folder owner's), never for a family manager's pause (`held`): the parts stay, and a queued job or a move asks again every 30 s for 20 minutes (`UploadFinish`);
    - a 404 or 403, once the record's expiry and a 2-hour grace have passed.
- `DriveApi.abortUpload` maps the server's answers (`packages/drive/src/server.ts` over `packages/db/src/drive.ts` `abortUpload`):
    - A 404 or 403 is `GONE`, not released: `requireUploadAccess` answers them before the upload is looked at when this account lost the workspace.
    - The expiry is the later of begin's `upload.expiresAt` and the phone's begin time plus `UPLOAD_TTL_HOURS` (24).
    - The grace covers the hourly expiry sweep and its hour for completing uploads.
    - A 409 "finishing", a 5xx or no answer leave the record.
- Only `Reservations.settled` removes a record.
    - A failure, a key-change look, `endFamily`, a job's own removal, a cancel, a sweep and a process dying all leave it.
- A backup photo whose bytes are all sent goes from the ledger to the photos' own list (`PhotoList.wait`, `photos_waiting`), written first. `settleAll` asks that list before it lets go of anything, and lets go of nothing where it can't be read. One that is let go of after all is first marked `left` on its row, so nothing finishes it from then on (`keptBackups`; what still has to be asked about is `leftBackups`), and is back in the ledger before it leaves that list (`dropBackup`).
- A photo that may be in HushOS already is in `photos_asked` with its keyed fingerprint, until the person says "Back up anyway" (`PhotoList.anyway`). The yes is for the very `AskedPhoto`s the screen was given and stays until the photo lands: hand a screen's own list back, never one read anew.
- What a run found (`BackupSeen`), and what is asked, is kept by picked folder (`PhotoLibrary.source`): nothing one folder's run finds, or tidies up, speaks for another that goes to the same place. “It’s still on this phone” is said only of what the folder has under the mark it was read at last (`BackupWatch.keep`).
- **Older photos** (`photos_older`, `PhotoList.older`): where the account backed up before, or another folder is chosen, those on the phone at Turn on wait for the person's answer. "Only new ones" and Today keep them on the list, switched off. They go by the photo's id and not by its date: an old photo saved to the phone tomorrow is a new one. A file that is still being copied isn't listed, and is put there all the same (`PickedFolder.unlisted`).
- What is chosen before Turn on (`BackupDraft`) is gone once backup is off. A record that can't be used (`BackupSaved.wantsNewRecord`) is begun anew from the setup too, asked first.
- A picked folder is given back to Android as soon as neither the saved choice nor the open setup names it (`PickedFolder.release`), and all of them with the account.
- Where this phone backs up to stands in its kept `backup:<user>` document alone, and `Backup.kept()` reads it from the disk each time: the app has several vaults, and one that remembered an old choice would write it back into the record. `choose` writes it in the same turn as the record (`WRITING`), and in the same write marks what waits for a folder that was taken out as `left` (`PhotoList.leave`). Each time a folder is taken out counts (`PhotoList.choice`): a run and its rows carry the number they began with, so nothing of theirs becomes a file once the folder is chosen again, also a row written only then.
    - What of all this can't be read just now throws `StoreUnread` (`Shared.sessionForSure`, `photoListKey`, `ChoiceUnread`) and is no "nobody" and no "off": the pass comes again (`Outcome.RETRY`). Never answer null for it in anything photo backup goes by.
    - The same goes for the folder on the phone a photo comes from: each time one is picked it has another word (`BackupChoice.turns`), and a row says which (`BackupSent.source`, `PhotoLibrary.picking`). `PhotoList.onlyFrom` marks the others `left`, only while no run goes on (`BackupRun.alone`).
    - A row holds the photo's own key and name, sealed for this account (`waitingPhotoSeal`). One whose folder's keys changed is given new ones from that (`attach-batch`), as a new file of the same version and bytes, whose id is on the list before the server is asked.
- AccountStore wipes the ledger only with the account (`Reservations.wipe`, under the ledger's lock).
    - The wipe moves the ledger's generation: a vault made before it adds nothing after.
    - So an upload still on its way at sign-out writes no record or landed row back.
- A record the disk refuses after `begin` is held in memory (flushed by the next write, cleared with the account).
    - The reservation is aborted at once, and the job is the network's when that abort isn't answered.

### Landed uploads

- A queued job's record becomes the job's landed row in the same write that settles it as completed. That happens when:
    - its completion is answered (`Reservations.completed`); or
    - an abort, from whichever run asked, hears "already finished" (the completion's answer was lost).
- From the completion on, nothing sends the file again.
    - Whatever fails after it in a queued job (the check of the node, a new version's name signed again meeting a key change or a refusal) is `Reservations.Landed`.
    - The key-change wait never retries `Landed`.
    - The landed version's name stays as it was, for the deferred landed-version name repair.
- The worker ends the job as uploaded when it finds a landed row: at its start, or as `Landed` before it reserves.
    - It forgets the row last, also after a clean landing.
- Both successful ends (a clean landing and a landed row) write the `LandedJobs` mark before deleting anything.
    - So a rerun after a stop during the end ends as uploaded.
- Before a queued job reserves, `Vault.upload` settles what the same job left (`settleJob`). One still unsettled makes the run the network's.
- Each worker run (`TransferQueue.runUpload`, the worker's body, tested on its own) first aborts every record no upload in this process is running (`settleAll`).
    - It ends as uploaded right there if that found its own upload landed, before the family or folder is looked at.

### Retry and ledger keys

- A job keeps its reservations under a ledger key: its own id, unless a Retry carried the first job's.
    - Carried as `uploadRequest`'s `ledger`, in its input and a `ledger:` tag.
    - `FailedTransfer.ledger` keeps it; the worker's failure, `endFamily` and the panel keep it too.
- A Retry's new job, unless it goes into Files, holds the failed one's records and landed row as they are; nothing is moved.
    - So a process dying anywhere in a Retry leaves only the row to retry again.
    - Two jobs of one key never reserve over each other.
- A Retry that goes into Files (`savesInFiles`) is an upload of its own instead (`ofItsOwn`): a new job, folder and ledger key.
    - The failed one's rows go, and its jobs are marked in `LandedJobs`, so WorkManager's list makes no new row of them.
    - So leaving the family can't delete the copy, and a completion of the failed one that landed after all can't pass for it. The file may be in two places then.
- A row rebuilt from a failed WorkManager job (`FailedTransfer.fromWork`) keeps its family, folder workspace and ledger key.

### Waiting for room

The server answers an upload's begin, or a copy, with a 503 that carries `retryInSeconds` while it clears earlier versions out of a full drive (`data/transfers/MakingRoom.kt`; `cases.json`, `makingRoom`). It undid that ask whole and noted only its size.

- **Queued uploads and saves from other apps** (`TransferQueue.waitingForRoom`): five minutes a run, then the other jobs' turn, with no end and no try counted. `SaveRecord.roomAt` keeps when it may ask again, so a later run, or a new process, holds to it. One further off than 15 minutes is a clock that was set back, and is ignored.
- **Between two runs** (`TransferQueue.pace`): WorkManager multiplies a job's pause by its runs, so it is given the part that comes to the pause wanted. 10 seconds or what the server named while the app is on screen; longer each time, an hour at most, while it is closed. `askForRoom` (app opened, unlocked) begins the next run at once. After any other failure it has the ordinary pause again, counted from its last wait (the job's tag `waited:<runs>`): waits are no tries, neither there nor for `TRUST_RETRIES`.
- **A pasted copy** (`Vault.copy(room = …)`, `RoomWait`) waits outside the write, so nothing else is held up. After each pause the target folder, the item, this person's right and whom they trust are looked up again. A file that left its folder is left out and said; one with a newer version ends the copy as `stale`, as on the web. Cancel is asked right before each file or folder is sent, with nothing in between. Cancel, lock, sign-out and the model's end stop it within a second. What was copied stays.
- **A paste that didn't fit** (402; `DriveViewModel.pasteAgain`), or a move or saved copy between drives (`across`): its row keeps what was pasted and where (`Unpasted`), in memory. Try again and an emptied Trash send it on, one item after the other. Where somebody else's drive is full (`SharedFolderFull`), its row has Retry instead. Any other failure is never sent again, since the item may have been made: that is decided by the refusal, never by its words.
    - What was made of a folder by then is noted (`PasteBegun`): it goes on in there. A folder is made anew, with all of it, only once the server says that it is gone, not where it just doesn't open. What was moved within the pasted folder since is made where it is now, though it was made elsewhere before: rather twice than left out.
    - A file goes only as it was first asked for. One saved since is refused, and for a move one renamed or moved since too: the server deletes the source. What came into a folder after its move was first tried stays there (`PasteBegun.knows`): nobody asked for it to go, maybe into a folder others open. It never takes Try again from the rest (`AddedSince`).
    - `Unpasted.drive` keeps the folder's drive, and each try looks the item and the folder up by drive first (`Vault.findAgain`): a key change drops every row, and by an id alone neither a family's own folder nor what was shared with this person is found.
- **Key numbers** (`UnusedNumbers`): in a family's folder a refused ask's number is used again, only while the folder is still at the key it was drawn for.

### Testing uploads

- `UploadWorker` runs whole in `UploadWorkerTest` (androidx.work:work-testing).
    - `TestListenableWorkerBuilder` takes the request `uploadRequest` builds.
    - The test WorkManager needs a synchronous task executor too, or the worker's foreground notice blocks on its own query.

### File tools harness

- `data/transfers/ToolRuns.kt`: what file tools run on (docs/file-tools-design.md, section 6). One PDF is its first user (below).
- `ToolRuns.run` takes one run at a time (a fair `Mutex`; a second waits, told `Waiting(behind)`), runs the work on a thread of its own with an 8 MiB stack under the core's `RunControl`, polls the watchdog each second and cancels the control when the calling coroutine is cancelled.
- A thread can't be killed: cancel and the watchdog end the run for the caller at once, a connection in flight is disconnected and a retry's wait cut short, and the work stops at its next core call (read, produce, progress, check). The thread frees the slot when it returns; a caller cancelled before the thread starts gives the slot back itself.
- Padding a cancelled run still owed comes back through `StoreSource`'s `drainLater` and is fetched in the background by `PaddingDrains.shared`: one drain at a time, at most 4 waiting, each giving up after 1 GiB (64 MiB on a metered network) or 10 minutes, the deadline cutting a request in flight; ciphertext only, no key. The run's slot is free at the cancel. `AccountStore.wipe` calls `PaddingDrains.shared.cancelAll()`. A reader takes `PaddingDrains.generation` when it is made and passes it to `enqueue`: padding handed over after a sign-out moved it is dropped.
- When a run's thread returns, `ToolRuns` calls `control.finish()`: every `VersionReader` made under it drops its chunks and its key at once, not when its Kotlin wrapper is collected. A finished run is not `isCancelled()`: read the state before `finish()`.
- `DriveApi.range` streams the body and refuses a store that sends more than the range, by its length or as it arrives.
- Its `guard` gets a `RangeCall`; cut a request in flight with `call.cut()`, never `HttpURLConnection.disconnect()` from another thread. The JDK's disconnect waits on the lock a read in progress holds, and a reader looping on a trickling body takes it straight back, so it blocked a timer thread (and the sign-out's wipe) for seconds. `cut()` sets a flag the read loop checks after every read and disconnects on a thread of its own. A body that stalls outright still ends only at the 120 s read timeout.
- `DriveApi.versionUrl` takes the same kind of `guard`: a tool run's address requests (the first and each renewal) go through `Cutoff.whileRunning`, and a drain's renewal through the drain's `watch`, so the run's end, the deadline and a sign-out cut those too. With a `RangeCall`, the JSON body is read in pieces, at most 64 KiB.
- `toolReaderOf` copies the version id before building its functions: nothing a reader or a background drain keeps may hold the `OpenedVersion`, whose content carries the key (`nothingTheReaderKeepsHoldsTheVersionsKey`).
- `ToolRuns.budget` is the process's one `ToolBudget`: tools produce into it with their run's control, which answers the budget's generation; whoever takes a result releases it with that generation when uploaded or dropped. A release from before a sign-out's `clear()` takes nothing from the next account.
- `AccountStore.wipe` calls `ToolRuns.shared.cancelAll()` and `ToolRuns.budget.clear()`: nothing runs past a sign-out, and the budget starts empty. A run holds one cancellation from before it is announced until its thread ends, so a sign-out reaches it waiting, being let in or running. It marks every run ended under the list's lock before it ends any (`LiveRuns`), and a run looks at the mark when it is let in and on its thread before the work: ending them one by one lets a waiting one in meanwhile.
- The watchdog's clock is injectable (`clock =`); tests use one that moves a second per read. The watchdogs and the connection cut-offs run on timer threads of the harness's own (`Timers.watchdogs`, `Timers.cutoffs`), never a shared dispatcher, and never one behind the other.
- Tests that implement one of the core's foreign traits (`ObjectSource`, `ToolClock`, and any added later) go in the test package `com.hushos.app.foreign`, which runs in a JVM of its own (`:app:testDebugForeignTraits`; `testDebugUnitTest` runs it after the rest, and not when asked for some tests with `--tests`). UniFFI keeps one callback table per process, set by whichever class loader loaded the bindings last, and Robolectric loads them again in its sandbox, so in the shared JVM a callback can reach the other loader's objects: garbled answers, a watchdog that never fires. A test elsewhere that implements a foreign trait passes alone and fails in the full run.
    - Keeping a file reads it back through one (`LocalSource`), so a class that keeps files goes into the same task by name (`foreignTraits` in `app/build.gradle.kts`).
    - One of them alone: `./gradlew :app:testDebugForeignTraits --tests 'com.hushos.app.foreign.ToolRunsTest'`. From Android Studio, the gutter's Run on a class or test there starts a JVM for it alone, which is fine.
- Tests that run code on `Dispatchers.Unconfined` take their scope from `UnconfinedScopes` and cancel it after each test.
- `Vault.toolReader` (`toolReaderOf`) gives the core's `VersionReader` over a version, each chunk's range fetched through `StoreSource` with the downloads' retries and address renewal (`DriveApi.range`'s `guard` hands it the `RangeCall` to cut off).
- Tests: `ToolRunsTest`.

### One PDF (images to PDF)

- Convert, then One PDF: the item sheet's `Convert` row (`ItemSheet.CONVERT`, then `ONE_PDF`) and the selection's ⋮ `Convert` (enabled when every item is an image a PDF takes); Convert opens `ConvertSheet`, whose one row opens `ui/viewers/ImagesPdfSheet.kt`.
- The sheet: rows to reorder by long-pressing the handle and dragging, or by each row's Move earlier and Move later buttons (also TalkBack actions); segmented Page size and Margins; the name; "Location, camera and other photo details are left out."; progress and Stop (asks first). `DriveViewModel.makeImagesPdf` runs it on `Dispatchers.IO` and hands back the words to show (null once saved); a cancel's words are the save run's own (`stopped`).
- `data/transfers/ImagesPdf.kt`: `ImagesPdf.make` starts a `SaveRun`, builds in a `ToolRuns` run (`vault.toolReader(...)` read in 8 MiB pieces by `readWhole`, never `TextEditing.bytesOf`, which finishes the control; the core refuses one read past 64 MiB), charges the PDF to `ToolRuns.budget` as a `Lease` given back however the run ends, and saves it through `saveMade`, which holds the upload's completion to the job (`holdTo`) and refuses a PDF that landed after Stop, so the run's cancel removes it. The run is held by `DriveViewModel` (`startImagesPdf`, `stopImagesPdf`, `pdfRun`), not the sheet, so a rotation keeps it. Images from more than one folder are refused (`ImagesPdf.MIXED_FOLDERS`); Convert shows only where `mayEditText` allows. An image is read only when it fits a third of the app's heap, each reader closed (`use`) once read, and the writer's output limit is lowered to a third of the heap (`limitOutput`). `leaveSession`, `sessionLost` and `signOut` call `endImagesPdf`, which cancels the run and drops its state; a late update from an ended session is ignored. Decoding: a JPEG never decoded; anything else through `ImageDecoder` (orientation applied, unpremultiplied, software allocator), refused from its header past the lower of `imagesPdfMaxPixels(totalMem)` and a third of the app's heap (`memoryClass`, or `largeMemoryClass` with a large heap) at four bytes a pixel; an opaque image is compressed to JPEG straight from its bitmap. A PNG or an image with a transparent pixel goes in as RGBA; the rest as JPEG at 92. HEIC reads here.
- Not yet: a row in the transfers sheet, and the interrupted-run prompt.
- Tests: `data/ImagesPdfTest` on the JVM (the JPEG path, which never decodes) and `ImagesPdfDeviceTest` on the emulator (`PdfRenderer` reads the PDF back; PNG transparency, WebP as JPEG, the pixel cap): `ANDROID_SERIAL=emulator-5560 ./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.hushos.app.ImagesPdfDeviceTest`.

### Image conversion

- Convert's sheet (`ConvertSheet`) has Format or size beside One PDF, opening `ui/viewers/ConvertImagesSheet.kt`; the run lives in `DriveViewModel` (`startConvertImages`, `convertRun`), so a rotation keeps it.
- `data/transfers/ImageConvert.kt`: one `ToolRuns` run an image, saved beside its source through `SaveRun.file` under the core's `imageConvertedName`, sized by `imageConvertSize`. ImageDecoder decodes upright at the target size (HEIC included) in the source's colour space, refused past the core's cap (the pixels stay in the Bitmap's native memory, so the heap doesn't bound them); `Bitmap.compress` writes JPEG, PNG and WebP. It writes no metadata, so the core reads the source's EXIF, sets its pixel size to the result's (`imageExifResize`) and puts it in (`imageExif`, `imageAddExif`); never ExifInterface, which writes only to a file.
- The result is bounded while it is written (`ImageConvert.BoundedBytes`, a sixth of the app's heap from `make`, so with its copy a third, as One PDF's output; the source read has another third): its buffer never grows past the limit, and a write past it fails (`Bitmap.compress` swallows that and returns false, so the stream keeps `overflowed`), refused as `too-large-here`.
- A failed run goes through `ImageConvert.stoppedWith`: a cancel (or Stop while saving) throws the clean-up's `SaveRunStopped`; a refusal stays itself, with the clean-up's words added when something saved before it may remain (`SaveCleanup.LEFT`).
- Tests: `ImageConvertTest` on the JVM and `ImageConvertDeviceTest` on a device (`androidTest` reads `e2e/fixtures/images` as its assets, these under `convert/`).
- Remove location and camera details (docs/editing-design.md, "As built: cleaned share copies"): `ShareSheet` (`ui/sharing/LinksUi.kt`, `CleanOption`) offers it for what `ImageClean.plan` takes (JPEG, PNG, WebP; HEIC as JPEG, never replaced). A share or New link with it on runs `DriveViewModel.cleanForSharing` over `data/transfers/ImageClean.kt` (`VaultCleanDrive`: Convert's `ImageConvert.produce` with `ImageClean.cleaned`, then `SaveRun.file` for "<name> (cleaned).<ext>" or, after the dialog, `SaveRun.version` and every earlier version discarded).
    - Only the option switched off shares the photo as it is (`ImageClean.choice`, judged by the item as it is when pressed): one that can't be cleaned any more stops Share and New link with `cantWords`, and the option stays on to be switched off.
    - The copy's save run is retired as soon as its version is published and known (`Run.retire`: finished, never cancelled, which deletes by node id; one whose record stays is never shared). From then on only `Vault.removeCopy` takes it away: `DELETE /nodes/:id/while-only/:versionId`, refused once someone saved into it, has it, moved it or renamed it (it names the folder it was saved into and metadata version 1). Never the plain trash or delete, an older server included.
    - `ImageClean.grant` decides by when the request goes out (`onSend`, past every gate in `DriveApi.write`): before it, a stop or a failure takes the copy away; after it, only the outcome counts (made, refused outright, or no definite answer: kept and said, `unsureWords`). Whatever stops or fails between a refusal and the next request carries the refusal as suppressed (`Vault.asShown`), so it stays refused. An account that turns out changed on the way goes to Review as before any share (`changedAccount`), and on from there with the account Review was about: by its pin, or with nobody pinned yet by the address only while it is still that account's (`Interrupted`, `addContact`); an original already replaced is what the next try shares, never replaced again. `seeThrough` runs it in the view model's scope, so closing the sheet never loses the outcome of a request already out; `DriveViewModel.granting` says it as a notice then.
    - Closing the sheet cancels the clean and the run while nothing is published.
    - Whether this person may still share is asked of the family afresh before anything is read, made, replaced or deleted (`Vault.requireShareableNow`, first in `ImageClean.make`), and again before a replacement's earlier versions are deleted: refused then, the cleaned version stays and nothing is deleted or shared.
    - Replace's question first reads the file's changes (`ImageClean.asks`, a `ChangesShown`, which only the list it was asked by makes and which is all the delete takes), which the replacement is held to: with any other save or restore since then nothing is saved, or once it is saved nothing is deleted. Without that number Replace and delete is off, and Try again is another question. The photo editor saves all the same, and says that earlier versions are still there.
    - Replace's question reads the item's place and every share and link on the way up when it is asked (`pathNow` through `whoHasNow`, then `alreadyOpenedBy`), in My files and family folders alike; each lookup stands on its own, and Replace and delete waits for the answer.
    - Tests: `ImageCleanTest` (JVM, a stand-in drive) and `ImageConvertDeviceTest.cleaningForSharingLeavesNoDetailsButKeepsTheProfileAndTheOrientation`.

### Archives

- A zip (name `.zip`, or `application/zip` / `application/x-zip-compressed`) opens as its list in the app (`ui/viewers/ArchiveScreen.kt`), drawn while `DriveState.archive` is set (`DriveViewModel.showArchive`, called before `downloadOpened` at each place a file opens). It is never decrypted to a cache file nor handed to another app. A zip kept on the phone opens from its kept copy through the core's `ZipArchiveSession.openLocal` (`FileLocalSource` reads ranges into memory), so it opens offline and no further copy is made. Link visitors' files still open the old way.
- `ui/viewers/ArchiveBrowse.kt` holds an open zip for the screen and lives in the view model (`DriveViewModel.archiveBrowse`), so a rotation keeps the session (and the password, which only the core holds), the folder, the open item, the entry the Save dialog is choosing a place for, and every download. Closing it (Back, another zip, the model going) closes its sessions and ends its downloads.
    - Every path that ends a session (sign-out, `sessionLost`, `leaveSession`, account deletion) ends the open archive too (`DriveViewModel.endArchive`): its sessions closed, its downloads stopped.
    - A session opened but never handed over (Back while the tree builds, a failure) is closed in `load`'s `finally`; nothing else would close it before a sign-out. Tested in `foreign/ArchiveBrowseTest`.
    - It is opened on an `ArchiveSubject` (id, name, the drive row or the kept file). A drive row is resolved first the way `currentOpened` does (a family file another member replaced), and the screen names and sends the resolved row. The large-file card is judged on the resolved subject too: `resolved` throws before anything is read when it is a tar past 512 MiB the person hasn't asked to list, and `held` shows the card. A kept copy's subject carries its record's `mime`, so a tar named only by its type is held and read as one.
    - "On this phone" opens a kept zip by its record alone (`DriveViewModel.showKeptArchive`), through `openLocal` over the kept copy; Send a copy of such an archive shares the kept file (`sendKept`).
    - A download refused with `wrong-password` (the item has a password of its own) opens the item, asking for its password, and unlocks by its index (`ArchiveBrowse.downloadFailed`), never a dead end on the bar.
    - An encrypted archive inside the archive is never previewed, but its Download asks for the password first, then downloads.
- `data/transfers/ArchiveSessions.kt`: each open zip is a core `ZipArchiveSession`. Every call runs on a thread of its own under a fresh `RunControl` (watchdog polled each second, cancel on coroutine cancel), one call at a time per session; a call's thread finishes its control, leaves the live set and frees the turn before its caller hears the result. A 401 under `archiveSourceOf`'s reads is kept on the call's thread (`CallControl.refuse`) and thrown as `ArchiveSessionRefused` with the session the archive reads under; `ArchiveBrowse.failed` hands it to `DriveViewModel.archiveRefused`, which ends the session only if it is still the one in use. A session the core makes (open, openLocal, sibling) is handed to its `OpenArchive` on the call's thread (`adopt`), kept if the archive is open and closed at once if not: a Kotlin object is only freed by the GC, so a result its caller never heard (Back or a sign-out mid-open) would otherwise keep its key (`aSessionMadeAsItsOpenIsCancelledIsClosedNotLeftWithItsKey`). On iOS the dropped result is released as the call's thread returns, and the core's `Drop` closes it. Every archive is held to an `ArchiveScope` (`Vault.archiveScope`), taken under `FamilyCopies.LOCK` before its key: the session's `FamilySessionState`, its workspace and node, that workspace's invalidation count, and whether it was a family folder then. Every workspace has a count, proven or not, so a forget of a share's folder route 25 never proved still moves it. The registry's one lock is `FamilyCopies.LOCK`, the lock forgets, proofs and a session's end take, and every registry operation checks the scope and acts in the same step: `admit` (registering an open or a sibling), `whileStanding` (each downloaded piece checked), `revoke` (a forget or a proof recorded and its archives marked revoked, called inside the proof's or forget's own locked step, with the node ids it forgot), then `finish` closes them outside the lock. Both are bound to the session that forgot or proved: an ended session's reaches nothing, and never another session's archive. The lock is never held across anything slow. A piece is checked under it and written under the archive's own `OpenArchive.writing`; the stream is opened under that, never the registry's. HushOS's own documents provider takes its `vaultLock` and then this one (`FamilySessions.of`), so this one is never held into a provider. `close` marks the archive closed and cancels its calls at once; the core's `closeArchive`, which waits for a call still writing, runs on `ArchiveSessions.closer` in the background, so nothing on the main thread waits on a provider write. This account's own drive is never held to a family's count (`ArchiveScope.own`), and `forgetWorkspaces` never moves it. By node only for an archive with no workspace (a kept copy recorded before its workspace was; `FamilySessionState.archivePurged`), so another workspace's colliding id closes nothing. Closes run outside the lock: a close waits for the call's thread, which may be writing under it. A forget between the scope and the registration is refused there (`aForgetBetweenAZipsScopeAndItsRegistrationIsSeenThere`). Route 25's proof (`noteFamilyWorkspaces`) and a family's forget (`forgetWorkspaces`) close the archives of those workspaces at once (`ArchiveSessions.closeWorkspaces`), so a share's content key doesn't outlive the proof; the next call says the family's words (`aZipAShareOpenedClosesWhenItsFolderIsProvenAFamilys`). A closed archive's screen is told (`OpenArchive.onFamilyClosed`): `ArchiveBrowse` drops the list, the item open and the downloads, and shows the family's words (`aShownArchiveWhoseWorkspaceIsProvenAFamilysLeavesTheScreen`). A kept zip opened from "On this phone" carries its record's workspace and node, and a proof closes it by either (the purge's node ids). Both local opens of a kept zip (`Vault.openArchive`'s kept copy, a record's `Vault.openKeptArchive`) are first held to every revocation the session holds, not only those since the tap (`Vault.keptAdmits`: a folder let go of, a folder proven a family's unless the copy was kept as that family's or opened through its ledger, by workspace when the record has one and by the node-only purge set only when it hasn't). Its Send a copy (`DriveViewModel.sendKept`) asks `Vault.keptMayLeave` first, as iOS's `ArchiveSessions.keptMayLeave`: refused in the family's words once its folder was proven a family's or let go of (never a copy kept as the family's), its node purged, the session ended, or the kept file is gone. Reads and writes cross the FFI in HushOS's words (`Problems.say`, `ArchiveWords.UNREADABLE`, `KEPT_UNREADABLE`, `NOT_SAVED`), never a system message. `ArchiveBrowse.load` asks `refusal()` before it shows the tree it built, so an archive closed meanwhile is never shown (`anArchiveWhoseFamilyGoesWhileItsTreeBuildsIsNeverShown`). Browsing does not take `ToolRuns`' slot. `AccountStore.wipe` calls `ArchiveSessions.shared.closeAll()`.
- The core reads one call at a time per session, so every download runs on a sibling (`OpenArchive.sibling()`, the core's `ZipArchiveSession.sibling()`: the same listing and the held password, a reader of its own) and previews never wait behind it, password-protected items included. A sibling closes when its download ends, with its archive, and by `closeAll`.
- The object source finds the control of the call reading per thread (`CallControl`): an archive and its siblings share one source while their calls run side by side, so each fetch is cut off by its own call's end.
- `data/transfers/ArchiveTree.kt` is the core's `ArchiveFolders` (each folder's parent as a little-endian u32, names joined by `/`), taken once with `OpenArchive.takeFolders()` (the core keeps none after) and held as `IntArray`s and one string: a folder costs a few bytes, never an object. Each entry carries its `folder` and `name`; `ArchiveBrowse.path` is folder numbers. A folder's rows are made the first time they are shown, off the main thread (`produceState` on `Dispatchers.Default`, shown only for the folder still open; `made` hands back kept ones without waiting on a sort), each sort with a collator of its own (an ICU collator isn't safe across threads), and kept; the core refuses a listing past 2,000,000 folders (`LIST_FOLDERS_MAX`, `directory-too-large`), about 29 MB of the tree's arrays at the cap; names compare with runs of digits as numbers, scanned in place. It dates entries (Unix time, else DOS local). `data/transfers/ArchiveWords.kt` is the web's `lib/archives/words.ts` word for word (with `entryRefusalWords` as `refusal(code, entry = true)`); change them together, with iOS.
- The entry pane checks what can't be read at all (method, encryption, a nested archive) before asking for a password. A `wrong-password` refusal on an item that the held password didn't open asks again for that item and unlocks with its index.
- Previews come from memory only, decoded off the main thread: images through `ImageDecoder` (at most 4096 px a side), text in blocks of at most 200 lines and 16,384 characters (`textBlocks`), Markdown through `MarkdownBlockView`, PDF through `PdfRenderer` over an anonymous memory file (`Os.memfd_create`), its pages drawn on a thread of their own. Other kinds say "This kind of file has no preview yet." and offer Download; an item HushOS can't open offers the archive itself through Send a copy. The large-file card's numbers are the core's `zipEntryPreviewLimits(kind, totalMem)`.
- Download streams through an `EntrySink` into the file the person picks (`CreateDocument`, named by the core's `saveName`), through `SaveDestination` and a locked `SaveStream`: opened `"wt"` at its first piece, and once closed (a cancel, the watchdog, the end) it opens and writes nothing more, whatever the call's thread still does.
    - A failed or stopped download deletes the file only when it wrote to it (a file it replaced is gone by then, and a part is never left under its name). One refused before its first piece (a wrong password, a stop) leaves the document alone, even an empty one the Save dialog may have made: the dialog can hand back an existing document the person chose to overwrite, which can't be told apart, and a stray empty file is the lesser harm.
    - A provider that fails as it commits (`close`) fails the download as `ArchiveException.Failed` in `NOT_SAVED`'s words.
    - The cleanup runs under `NonCancellable`: a stop, Back, a family let-go or a sign-out still deletes what the download made (`aDownloadStoppedMidStreamLeavesNoFileBehind`, `aDocumentStaysWhenNothingWasWrittenAndGoesWhenAPartWas`).
    - A picked file no download will fill (the process went while the dialog was up) is left as the dialog gave it.
    - Over 4 GiB at more than 200:1 (`zipEntryAsksFirst`) asks first.
- The breadcrumb shows only inside a folder or an open item: at the top the bar names the archive.
- The core's close is `closeArchive()`: a method named `close` would clash with Kotlin's `AutoCloseable.close()` in the bindings.
- A family's file is held to its folder's invalidation count as it was when the open began (its `ArchiveScope`): every call asks before it starts and before it hands anything back, a download before each piece (under the lock, with the write), and the archive closes with the family's words (`FamilyFailure`). `FamiliesModel.clear` also closes the family's open zip at once (`FamilyHost.closeArchiveIn`), stopping its downloads.
- A sibling is registered before the core makes it, under `NonCancellable`: a cancel while it is made can't drop a session unclosed.
- Tests: `ArchiveTreeTest` (folders, a million of them, numbers, words), `ui/ArchiveTextBlocksTest`, `foreign/ArchiveSessionsTest` (a sealed `aes.zip`/`basic.zip` from e2e/fixtures/archives through `StoreSource`, kept copies through `LocalSource`, a family let go of mid-download).

### Tools on a device

The unit tests use the host JVM's networking. `src/androidTest/.../ToolCutoffTest.kt` runs the cut-offs on Android's own: a run's end cutting off a trickling range and a trickling address request, and a padding drain's deadline cutting off a trickling range. CI compiles the instrumented tests but runs none; run it by hand after changing `RangeCall`, `Cutoff`, `PaddingDrains` or `DriveApi.range`/`versionUrl`.

- Boot an emulator of your own, headless and read-only, so nothing it installs is kept and nobody else's emulator is touched:
    - `$ANDROID_HOME/emulator/emulator -avd Pixel_9_API_36 -port 5560 -read-only -no-window -no-audio -no-boot-anim -no-snapshot &`
    - Wait for `adb -s emulator-5560 shell getprop sys.boot_completed` to print `1`.
- Run it on that emulator only: `adb -s emulator-5560 logcat -c && ANDROID_SERIAL=emulator-5560 ./gradlew :app:connectedDebugAndroidTest`.
    - Gradle exits 0 even when the APK did not install, so check the result: `grep -o 'tests="[0-9]*" failures="[0-9]*"' app/build/outputs/androidTest-results/connected/debug/TEST-*.xml` must say `tests="3" failures="0"`.
    - `INSTALL_FAILED_UPDATE_INCOMPATIBLE` (and `tests="0"`): the AVD already holds a build signed with another key. On the read-only emulator run `adb -s emulator-5560 uninstall com.hushos.app` and run the tests again; the uninstall may answer `DELETE_FAILED_INTERNAL_ERROR`, and the second run installs all the same (seen twice on 2026-11-17).
- Read the timings: `adb -s emulator-5560 logcat -d -s EmulatorCutoff:I`. Each cut should take well under the tests' 2 s (on 2026-11-17, Android 16 arm64: 8 to 34 ms for a range or an address, 303 to 307 ms for a 300 ms drain deadline).
- Stop it: `adb -s emulator-5560 emu kill`.

## Saves from other apps (write-backs)

Another app's saves of one file through the provider are coalesced in `data/transfers/WriteBacks.kt`. Test: `FilesSaveOrderTest`.

The core rule: the closed edits on disk are the truth. Rows and counters are only caches of them.

### Slots and generations

- Each file has one pending slot under `queue/writeback-<workspace>-<node>/`.
- Every save is a generation of its own: `<id>.bin` and `<id>.json` (generation, a save id never reused, and the target).
- A generation is published by one rename of `record.json`, so contents and identity change together.
    - A death before the rename leaves the earlier save pending.
    - The next look under the lock publishes a complete newer generation.
    - Generations nothing names go only under the lock.
- A generation's id carries its save number (`n<number>-<random>`, `numberOfId`), so a failed row and a ledger key say which save they are.
- A slot has its own id (`slot-id`), made with the slot.
- A slot folder is only ever deleted by a `WriteBacks` call under its lock that looks again first (the sweep's `removeIfEmpty` too).
    - `TransferQueue.discard`/`dropJob` refuse slot folders.
    - A slot is never deleted outside its lock.
- A slot is cleared contents first (`clear`).
- Clearing a settled slot (a landing, a cancel, a dismissal) deletes only what it settled.
    - It leaves a newer family save's `.staged` copy, and the slot id it publishes into.
- A failed staging leaves no empty slot folder.
- The old-slot sweep leaves a slot a family save is staged into.
- A slot whose bounds can't be read is never swept as empty.

### Edits

- Edits live under filesDir (`WriteBacks.EDITS`):
    - `edits/personal/<node>/<id>`;
    - `edits/family/<ws>/<node>/<id>` (via `FamilyCopies.edits(filesDir, ws)`).
- Each edit has the file it would replace beside it (`<id>.json`). Its target names the account (`account`, the user id).
- An open's edit is made, filled and opened only while its account is still here: under the wipe's lock, each step.
    - A sign-out between them deletes what was made and fails the open.
    - A start deletes an edit another account's target names instead of adopting it.
- At close the edit is renamed `<id>.<number>.closed` (no room needed) before anything that can fail.
- From then on it is deleted only when:
    - kept in the slot;
    - dismissed;
    - retired by a landing or cancel at or above its number;
    - its family ends (`FamilySync.end`), or the account signs out.
- A folder that is only let go of (a refusal, a list without it, a record that can't be read, a screen cleared) keeps its edits: they are unsent work, and wait for the next accepted check.
- `WriteBacks.isRetainedEdit` names every form an edit holding a save takes: open, `rescued-`, `.closed`, `.q<number>`. The sweep of targets asks it.
- The abandoned-edit cleanup never deletes an edit a row names, whatever its name (a close whose rename failed).

### Closing and numbering a save

- A save happens in the close callback, under the slot's lock, and only while the account that opened it is still here (`Reservations.whileAccount`).
- Close callbacks run on one thread of their own (`WriteBacks.closes`), never the main one, in close order.
    - The close handlers let nothing escape their thread.
- The close asks nothing of the network.
- Every save is numbered as its app closes the file (`WriteBacks.reserve`).
    - The number is above every number the file's saves had: every closed edit's and staging row's number, the counter and the slot.
    - The counter is kept past the slot in `filesDir/writeback-numbers`, wiped on sign-out.
    - `reserve` only reads: it never publishes or throws.
- A close takes its number and renames its edit in one hold of the slot lock (`reserveAndClose`).
- Then the save is kept (`WriteBacks.stage`, with a `fault` hook per step for tests):
    1. copy the edit into a generation (synced);
    2. write its description (synced);
    3. rename the record;
    4. only then delete the edit.
- So a failure anywhere leaves the edit and a staging row naming it and its number.
- One staging row per edit, however sweeps overlap.
- A generation whose publish fails is deleted: its edit and row are that save.
- A look whose record write fails still serves the newest complete generation.
- Saves, cancels and dismissals tell Files the folder's watched URI (`WriteBacks.notifyFolder`; `Target.root` for the top folder's "root" alias).

### Jobs

- Each save gets a job of its own, unless one of the slot's jobs is still waiting to start; that job sends it (`TransferQueue.enqueueSlot`).
    - Jobs are never chained, so no job's failure takes a newer save's job with it, with or without the transfers panel.
- A slot's job is queued only for the account that kept its save.
    - `enqueueSlot` takes that account generation and checks it again under the wipe's lock before writing the job's name or enqueueing.
    - A sign-out since publishes nothing.
- Jobs of a slot run one at a time (`JobLocks`).
- Each job sends a copy of whatever the slot holds. Its ledger key is the save's (`slot#id`).
    - It clears the slot only if it still holds that save.
    - A newer save is sent next in the same run.
- A sending copy counts as a send under way only while a job of this process holds the slot (`JobLocks.held`). A start deletes the others.
- A job that can't copy its save to send fails with a row for the kept save (Retry sends it), leaving no partial copy.
- Uploads replacing a file resolve it by workspace and node when they run, never through the folder it was queued from.
- Every save after the first in a run, and any after an earlier save's reservation was settled, goes out from a vault opened after the settling.
- None starts while an earlier save of the file has a reservation unsettled: the run retries.
    - A family file's removal is asked about first, so a removed family's saves end at once.
- A job's upload, and what its end means (the landing's bookkeeping), run in one `NonCancellable` block.
    - So WorkManager stopping the job mid-completion never loses a landing.
- The completion's version is kept on the row, though the rename after it answers without one (`packages/db` renameNode).
- A job whose completion landed (a landed row) runs its landing's bookkeeping whatever its end says, and a contents-keeping edit starts from it.
- A slot job WorkManager failed without running it makes no row, so the sweep gives its save a job.
    - That is a job queued behind a predecessor that failed: no `message` in its output.
- A job that finds nothing to send lets a waiting summary out (`TransferNotices.settled`).

### Reads and opens

- Every open (`r` included) reads the slot while it has a save, whatever its job's state, even after WorkManager prunes it.
- Reads, contents-keeping opens and listings all take one choice, `newestLocked`.
    - It is the pending save, or a retained `.closed` edit above the bounds; never an edit that was never closed.
    - Listings means `WriteBacks.pendingMeta` (a pending save's size and date) and the family poll's signature.
- `copyNewestTo` starts every contents-keeping open, and a read, from the newest kept contents by number.
    - It lists closed edits directly, row or not.
    - It reads the bounds, lists the kept contents and copies its choice all under the slot's lock.
- Reads and listings never write a slot.
    - `current` only reads: the newest complete generation above the bounds.
    - `recovered` (publish, tidy) runs only on account-guarded paths: a save, a take, a landing, a cancel, a dismissal, every reconcile.
- A read's pending copy is made under the wipe's lock.

### Landings

- A landing moves the sent copy to the read copy of the version it became (this account's own drive). Then it records the landing on disk.
- The landing marker lives in `writeback-numbers/<slot>` (`filesDir/writeback-numbers/<slot>`, wiped on sign-out) with the landed bound: one file, synced, one rename.
    - Order: move the read copy, then write marker and bound together, then retire.
    - A death before that write leaves the save pending; after it, a marker. Reconcile finishes the retirement (`retireSettled`).
- The provider's next read checks the version with the server.
    - Without an answer it serves those bytes or fails, never the version before.
    - A read clears only the landing it refreshed for.
    - A read looks its file up again after reading the landing: a concurrent read may have cleared it.
- Every landing goes through `WriteBacks.recordLanding(slot, number, version)`: marker and bound in one write, then retirement.
    - The job's own landing goes through it.
    - So does a reservation settled as completed later (`Reservations.completed` → `recoveredLanding`), for a superseded save too.
    - The save still pending is left to its job, which knows the version.
    - Reconcile repeats it for a recording that was refused.
- A landing retires:
    - every row of the slot's saves but a still-pending one's;
    - every closed edit and staging row at or below it, found on disk;
    - the slot's obsolete failure rows and their unposted notices (`TransferNotices.retire`), the summary's failures before their rows.
- WorkManager's failed entries never make an obsolete row again.
- A landing's row bookkeeping (`TransferQueue.retireLanded`: rows numbered at or below the landed bound, and their unposted notices) can run again.
    - The landing's job, its next run with nothing to send, and every reconcile run it.

### Bounds

- The durable bounds live in `writeback-numbers/<slot>`: newest landed, and cancel.
- They are read in one place and honoured by every look at a slot (`current`), by `stage` and by `copyNewestTo`.
- A numbers file that is there but can't be read is unknown, never zero.
    - Nothing of its slot is pending, served, taken, tidied or retired.
    - Reads refresh or fail.
    - A guarded path (a save, a landing, a cancel, a take, every reconcile) rebuilds it.
- A rebuild in the same process restores the last bounds read or written (`lastKnown`, cleared with the account).
- Otherwise a rebuild sets both bounds to the highest number anything on disk of the file carries, with a landing for reads to refresh for.
    - That covers generations, closed edits, staging rows, sending copies and edits set aside.
    - Every one is kept aside (quarantined), never read and never sent unless its Retry is pressed.
    - The newest complete generation leaves the slot as an edit of its own (`rescued-<id>`, never read as contents), keeping its own number, with a staging row.
    - An edit never closed is kept aside as `<id>.q<number>`.
    - A staging row keeps its own number and the ceiling (`quarantined`).
    - A landing above the ceiling retires the rest.
- A rescued generation stays behind any newer retained save.

### Failed saves and Retry

- A failure keeps the slot for the row's Retry (`FailedTransfer.slot`, its `file` the failed generation). Retry queues the slot's job again.
- A failed slot save's Retry is offered while the slot holds a save to send (`WriteBacks.hasPending`), never judged by its record alone.
    - `hasPending` reads without the slot's lock, and the transfers panel asks it off the main thread.
- A save that can't be kept in its slot (a full disk) keeps its edit and makes a failed row (`FailedTransfer.stage`, the target as JSON).
    - Its Retry keeps it, then sends it. Dismissing that row deletes the edit.
    - A family save of this kind: see [Families in the Files app](docs/families.md#families-in-the-files-app).
- A staging Retry keeps the save under its own number, never over a newer save pending or landed.
    - If superseded (`Superseded`), its row and edit go.
    - A Retry superseded by its own copy in the slot sends that.
- A landing retires staging rows numbered at or below it.
- `TransferQueue.retryOutcome` tells a Retry that still couldn't keep its save (`NOT_KEPT`: the edit and row stay, the row's reason is said) from one whose file is gone.
- A Retry of a save kept aside (quarantined) goes only into an empty slot (`intoEmptyAbove`, checked again as it is kept, under the slot's lock).
    - Empty means: nothing pending or being sent, nothing landed or cancelled since, no newer row or closed edit.
    - It is sent under a fresh number only if nothing newer of the file was kept aside or retained.
    - Otherwise it is moot, and its row stays to Dismiss.
    - It checks for anything newer and takes its number in one hold of the slot lock (`withSlot`), then checks again as it keeps, including rows and closed edits above its own number.

### Dismiss and cancel

- Dismissing a row drops only its own save (the slot with it, while that save is still the pending one).
- Dismiss deletes what a row holds before the row.
- Dismissing a failed save keeps its number as a cancel's bound before anything goes.
- Dismissing a slot row also removes that save's staging row and closed edit.
- Dismissing a staging row also deletes whatever generation of that save reached the slot.
- A cancel captures, as it is pressed, the slot's id (`slot-id`) and the save the slot holds (`publishedSave`).
    - When nothing holds the slot's lock it takes the save reads find (`tryLock`, then `current`). So a complete generation whose record was never written is cancelled, not queued again.
    - While a save is being kept, it takes the record's save.
- `cancelThrough` then runs under the slot's lock, off the caller's thread. It cancels that save and every older one, only while it is still that slot.
    - The bound is kept past the slot in `writeback-numbers`, whatever files a newer save replaced meanwhile.
    - A job already sending a save it took stops before landing it.
    - Later saves are numbered above it; a save at or below it is never pending again.
    - It retires staging rows and closed edits at or below it.
- Then the cancel cancels the job, then gives a save made after the press a job of its own.
- A cancel drops the slot under its lock.

### Sweeps and reconcile

- The whole sweep (edits, then slots) runs at every process start (`TransferQueue.startupSweep`), not only from the transfers panel.
- `TransferQueue.reconcileEdits` runs at every process start and queue sweep.
    - A closed edit no row names, whose number the slot hasn't kept, gets its staging row.
- At start, an edit never closed, over a day old and named by no row, is kept while its target is beside it.
    - It gets a staging row ("The save wasn't kept.", numbered then) to Retry or Dismiss.
    - Why: a close whose rename, save and row all failed leaves exactly that.
    - Only an edit without its target is deleted.
- The transfers panel's sweep (`TransferQueue.sweep(context, infos)`) gives a job to a slot no unfinished job owns.
- Every delete that reconcile and the queue sweep make runs under the wipe's lock for the account they began for. It stops the walk once the account moved.

### Account scoping and locks

- Every write a close, cancel, landing, Retry, dismiss or reconcile makes under filesDir is made under the wipe's lock for the account it began in (`Reservations.whileAccount`).
    - `reserve`'s counter and the close's rename too, so a close after sign-out writes nothing.
- A family's cleanup deletes a slot only while the account it began for is still here.
- A family's end settles every key a slot's saves reserved under (`slot#<save>`, `TransferQueue.dropSlot`).
- A removal judges a slot's outcome by the pending save's own reservation.
- Lock order, everywhere: the copies lock (`FamilyCopies.LOCK`), then the account's (`Reservations`), then the slot's.
    - What changes a kept file asks `KeptStore.held`, never `within`, which has the account's alone. `whatChangesAKeptFileHasTheCopiesLock` asks at every step.

### Atomic files and caches

- Every file a later step trusts by its existence alone is written beside its name and renamed into place.
    - A generation's `.bin`, a rescued edit, a cache copy, a landed read copy, the numbers, the record, a sidecar.
- A failed generation write deletes what it made.
- A start deletes stale `.staged` copies.
- A failed cache download deletes its `.part`.
- The Files app's cache copies of a version (`cache/files/<id>/<version>`) come down into `cache/incoming/<random>`, named by nothing of the account.
    - They are moved into place only under the wipe's lock for the opening account.
    - If the account went meanwhile, the download is deleted and the open fails.
    - A start deletes downloads a dead process left there (idle for ten minutes).

## Families

**Read [docs/families.md](docs/families.md) before changing family code:** `data/families/`, `data/FamilyWalkWork.kt`, `data/vault/VaultFamilies.kt`, `data/drive/FamilyKeeps.kt`, `data/drive/KeptRemovals.kt`, `files/ProviderFamilies.kt`, `ui/families/`, or any read, write, upload, share or kept copy of a family folder. The rules both phones and the Mac share are in [docs/families-clients.md](../../docs/families-clients.md): read that too, and change a shared rule on every client.

It covers the group routes, sync and the family guard, joining, writes and the final write gate, uploads, screens, sharing, leaving, kept files, key-change walks, managing members and roles, removal, the outbox, families in the Files app, plans, and the family tests.

Rules that hold wherever you are:

- A family write goes through the family's own path and its final gate, never the personal key path.
- The family guard and the device record are merged, never lowered, and never written over a later one.
- No answer is never read as "removed" or "empty": nothing is signed again, deleted or let go of on it.
- Copies kept from a family go only when its removal is certain, and then all of them do.
- A kept call goes byte for byte until it has a definite answer. Only `stale` signs it again.

## Testing

- `Vault` is tested whole against `FakeDrive` under Robolectric.
    - `FakeDrive` (app/src/test) is a JDK `HttpServer` on loopback serving the Drive, auth, link and object-store routes the vault calls.
    - Robolectric gives it a real `Context` for its files, SQLite mirror and preferences.
    - The real `DriveApi`, `Auth` and `PublicApi` do the HTTP.
- `Shared`'s Keystore-backed preferences have no JVM provider, so the test swaps plain ones into `Shared.opened`.
- `FakeDrive.record` opens what the server holds under keys unwrapped from its envelopes, as another device would.
- It keeps the settings key (stored once) and the settings document (compare-and-set) as the server does.
    - Why: the vault's sealed rollback marks need a settings key before anything opens.
- `VaultAttributesTest` uses it for every re-save path.
- The save path (`data/transfers/SaveRuns.kt`, docs/file-tools-design.md section 2): `SaveRunTest` holds a run's decisions against a stand-in drive (refused before anything is made, the core's room estimate, next free names, each result signed by its own sources, `stale` versions, a version kept through a cancel, a key change or key-only refusal looked up again with `startedFrom` kept, clean-up by delete forever or Trash, a row kept when an item is refused or nothing answers, a stop's network calls outside the run's lock, delete or keep at the next launch, no row written after a sign-out); `SaveResultTest` uploads a result from memory to `FakeDrive` (no plaintext file anywhere while its parts go up, the bytes land), loses a version race (`stale`, the upload aborted), and meets a key-only refusal (`SaveRekeyed`). Results signed by their sources go into family folders (`uploadInside`/`createFolder` `result`), as on the web and iOS.
- Save path: a tool's new version leaves the file's name record as it is (no re-sign, no trust check: docs/editing-design.md section 3); key-change retries look the destination and the file up again from the server, folders included; aborts are read by `data.upload` (an older server's words still understood), `completing` asked again for about ten seconds; a sign-out abandons live runs (`SaveRuns.abandonAll` from `AccountStore.wipe`).
- Save path: still `completing` after the tries is UNKNOWN (row kept, "may have been saved"); the journal's writes throw (`SaveUnrecorded`, once more first), and a begin whose row can't be written is aborted and left idle for `settleAll`; a late file that can't be removed gets a row (`keepLate`); a run checks its session at start and on every call; before a retry `VaultSaveWriter.refreshFolder` syncs the family (`familyJudge`), and a refresh the key change still holds up (`FamilyUploads.waits`) waits again, anything else stops the run; a result whose post-completion step fails is returned as landed, and only a completion naming another item (`ResultLanded`) stops the run; Keep always drops the row.
- Save path: one lock per journal file (`SaveRunJournal`, removals included); a new folder's id is recorded before its creation is sent (`createFolder` `onMinted`); every failure after start goes through `stop`; a row that won't go is marked `done` (`retire`), never offered; the stop's words come from the clean-up (`remains`), and only a version whose completion was sent (`onCompleting`) may have been saved.
- Save path: `SaveRunFaultTest` fails each of a run's waits in turn (listing, folder, begin, part, completion, journal write, abort, trash, purge; network, lost answer, refusal, full disk, process death) and checks that everything published is named by a row, said to be kept, or said to remain, and that nothing offered for deletion was a finished save; a new wait goes in `Point`. A begin or completion after the run stopped throws so the vault aborts; `retire` can fail (`SaveRecordNotUpdated` from finish and Keep); journal writes are flushed (file and folder); work refused before anything is sent is `SaveRunRefusal`, never `SaveRunStopped`.
- Save path: `SaveRunEngineTest` runs the real SaveRun over the real Vault and FakeDrive and fails each wait in turn (sampled, fixed seed); `SaveRunFaultTest` adds a crash after the server acted, an outage, and a cancel, sign-out or lock at each wait, and checks the run's words against what is there. A stop waits for folder creations already sent; `names` opens each listed child as served now (`openServed`), never a cached copy; a cancel checked just before finish took the lock answers "already saved".
- Save path: a 404 abort of a version whose completion was sent may have landed; the journal's `.tmp` staging file goes on a failed write, at open and with ACCOUNT_FILES; FakeDrive checks key epochs at begin and completion and `rekeyFolderAs` re-keys files too; the engine harness adds a share ending (404), a sign-out and a slow journal write at each wait.
- Save path: a folder creation with no answer (`SaveRuns.noAnswer`) keeps its row when the clean-up doesn't find it (`mayExist`); `recordFolder` and `sending` count the creation under the run's lock; a stop aborts the row's uploads before it waits (answers reused by `clean`); the journal's staging file is deleted under the file's lock. The engine harness's LATE fault cuts a folder creation's answer and makes it a second later.
- Save path: `DriveApi` streams every write body at a fixed length (`sentOnce`), so `HttpURLConnection` never sends a write again by itself when its connection drops (the JDK's retryPost, Android's OkHttp retryOnConnectionFailure); before this, every lost-answer fault on a POST in the harnesses was quietly answered by that resend. A folder creation answered 409 `conflict` (its own id) may exist (`noAnswer`). `SaveRunJournal.staged` holds a write between its staging file and the rename, for the staging-under-lock test.
- Save path, recovery rules: a row records each folder whose creation was sent as uncertain (`uncertain`, id and time, written with the id before it goes) until it is answered. A clean-up that doesn't find an uncertain folder keeps the row: the folder may still be made until `SaveRuns.CREATION_SETTLE_MS` (one hour) has passed since it was sent, the bound being the client's request timeout and the network's retransmissions, not the server's upload window. When that happens after the person answered "delete" and all else was done, the row is cut down to those folders with the answer (`chosenDelete`), and later launches only look for them, in the background of `interrupted` (never deleting): a folder found clears the answer and the row is offered again, deleted for good only as its `made` says, like any row; none found once the hour has passed lets the row go. `interrupted` returns the rows to offer at once and never waits on the network. "Keep" marks the row kept (`kept`, `done`: never offered, dropped at the next launch's look), so a Delete chosen from an older read finds it kept (`SaveCleanup.KEPT`) and sends nothing. Keep, Delete and the quiet looks of one run take turns under the run's own lock (`SaveRunJournal.recovering`, never the file's lock, which no network wait may hold) and read the row again inside it before deciding. A key change's pause cut short goes through `stop` like any failure. A creation answered 409 for its own id is the folder the first send made: looked up and used. `interrupted` must be called off the main thread (it reads and writes the journal); its looks run on a thread of their own (`save-runs-quiet`). Every `folder`, `file` and `version` call counts as on its way from its first line (`onItsWay`): `finish` refuses with `RunBusy` until it returns, and once finished a stop removes nothing and new work is refused. `SaveRunJournal.endAccount(files)` ends the session and deletes the journal under the file's lock, so a write under way finishes first. The quiet looks read each row again before acting, and write through `SaveRunJournal.swap` (compare and write in one hold of the file's lock), so a Keep in between is never undone; one process only (no `android:process`), so no other process shares the file. A key change's re-listing must name the same folder and file (`refreshed`, `SaveRuns.DESTINATION_CHANGED`), and a begin in another workspace than the row's is refused (`noteBegun`). On a server without the batch route the clean-up trashes one item at a time (`trashOne`), the session asked before each. The held message is said only when something may remain. `mayPurge` is null (row kept) until confirmed; false only for a share the server lists. `ApiError.held` also reads an older server's 403 with the pause's words. A stale version gives back its thumbnail's room; an all-404 single-item fallback is uncertain (REFUSED: the row kept, nothing settled), never denied or gone. A row names its account (`account`, the user id) and its run's targets (`destinations`): another account's row (or one naming none) is never offered, settled, kept or deleted, only left; an item not found is gone only for a member (`mayPurge` true), a node never sent to be published, or while every destination is still found (`reaches`), else REFUSED (row kept). `isThere` takes a folder in the Trash for found and checks the session before it asks. A result's begin and key wrap go under the checked folder (`uploadResult(held =)`). `interrupted` returns nothing when the session or account changed while it read. A clean-up's trash and purge pass the family's final gate (`finalWriteGate`) before every send, retries included; a folder that may not be written keeps its row. A folder creation's second send settles the first only by naming the folder; anything else (401, the write gate, a failed listing) stays Unreachable. A run's row never adopts a reply's id (`settled`; the vault's checkWritten). A destination outside the run's workspace is refused (`SaveRuns.OUTSIDE_RUN`), and `VaultSaveWriter` refuses one an id alone would resolve to another workspace's row (`heldExactly`); a folder is then made under that checked row (`Vault.createFolder(held, …)`), never one looked up again by id. The journal never writes over a file it can't read (`SaveJournalUnreadable`; only a missing file is empty), and a folder sync that fails (anything but EISDIR) refuses the write. A completion's resend asks the run first (`onCompleting` per send). A `held` abort is PENDING in the reservations ledger. Stop words keep only the server's and the app's sentences (`SaveRuns.reason`). An interrupted clean-up (`SaveRuns.cleanUp`), a live run's stop and its late discards check the session (`journal.live`, a required `stillOn`) before every request, and one a sign-out cut short says what may stay; a stop always settles its outcome (`stop`'s finally): one interrupted while it waits keeps the interrupt, leaves the clean-up for the next launch (LEFT, the row kept) and later cancel or finish calls return that outcome; no catch-all in the save path swallows an interrupt: `SaveRuns.abort`, `discard`, `orUnknown` and the quiet looks throw it on or keep it, so one in an abort's pause reaches the stop the same way, and an interrupt caught as a run's failure stops and cleans up as any failure does, then is kept on the thread (`failed`); `VaultSaveWriter` checks the session it was made in (the journal's epoch, and the vault not closed) before each trash batch, each purge, each try of an abort and each `againOnce` resend (`before`), so a sign-out between two sends nothing more. `VaultSaveWriter.trash` and `purge` are writes like any other: each runs in `writing {}` with `familyTarget`, so a family folder's clean-up passes the final gate (or is left for later while the folder may not be written). The journal replaces its file with one atomic move (`Files.move`, ATOMIC_MOVE); a refused replace leaves the old journal as it was. A family manager's pause is 403 `held` (`SaveItemFate.HELD`, `SaveAbortFate.HELD`): the clean-up keeps its row and says changes are paused, never DENIED/NO_ACCESS. `interrupted` never offers a row with nothing made: it goes, its uploads left to the reservations ledger (`Reservations`, settled by `TransferQueue`), which also keeps a stale version's unconfirmed abort. `DriveApi` sends an abort, a trash batch, a purge and a folder creation once more on a fresh connection when the first got no answer (`againOnce`); a folder creation's second send refused for anything but its own id is reported unanswered (Unreachable).
- Anything thrown off the test's thread while a `FakeDrive` runs is rethrown by its `close` in the test's @After.
    - That covers a route, a hook a test set, an assertion in one, and any thread's uncaught exception.
    - So a handler assertion never passes silently.
    - A hook drops a connection unanswered by throwing an `IOException`, which is not counted.
- Run the unit tests on JDK 21 (see [Build and run](#build-and-run)).
- CI runs them on Linux (`Android` in `.github/workflows/ci.yml`), with the debug build and the device tests' compile, on every pull request that can change the outcome. A failure's message and trace are in the job's log. A new fixture folder outside `apps/android` goes in `touches_android` there.
- Upload worker tests: see [Testing uploads](#testing-uploads).

## Gotchas

- `adb shell content` cannot query the provider (it needs `MANAGE_DOCUMENTS`). Verify through the system Files app or a picker.
- Every folder handed to another app through `FileProvider` must be listed in `res/xml/shared_paths.xml`.
    - Today: `opened/` and `links/` under cache, `offline/` under files (a kept file still readable, whose drive isn't known or for whose copy there is no room).
    - A missing entry crashes with "Failed to find configured root".
- A readable copy (`opened/`, `links/`) goes with the last that has it, but one another app was given stays: when it is done isn't said.
    - One copy is one `ReadableCopy`, a random folder of its own inside `<item>/<version>/`, with one download. Nothing but `DecryptedCopies.use` finds or makes one: who needs the same version and name joins it, also while it comes down. Write into it only through `ReadableCopy.write`, which refuses once it is over; never spell its path out.
    - Whoever has one has its own `CopyUse`, taken before the file is looked for and closed by the one that took it: a fetch (what it gives back, `Fetched` and `KeptCopyFile`, is let go of with `use`), the reader (`DriveViewModel.show`), a batch, a notice, a way out, a download that broke off (`brokeOff`, until its next try has its own). A use is never handed on: the next one takes its own first. Take it before a `launch`, never in it: one begun inside another runs only once that is over.
    - Every way out goes through `AddLinksModel.handOver`: the copy waits while that is asked about, and is given only once the other app was started. Given is the very file, so one made anew after the app lock isn't.
    - The app lock ends every hold (`dropAll`). What it ended is given to nobody, and keeps nothing here.
- What a file was opened from (`opened/`, `links/`, `files/` in the cache) goes when the app next starts (`DecryptedCopies.atStart`), not at every start of the process: Android also starts one to hand such a copy over.
- What was opened from a share goes with the share (`DriveViewModel.dropOpened`), and its viewer closes. Only on the server's list of shares, never on no answer; only copies that were here before it was asked; `KeepRules.within` says which are in a share still listed. While something else of that drive is shared, only the server's answer for the item closes it (`Vault.sharedItemEnd`): a page is asked about once it is on screen, and a file the server refuses asks for the list whatever is on screen (`askSharesNow`). Lists count in the order they were asked for, in the vault first (`Vault.listShares`: one that a later one overtook puts no row or key there), then on screen (`acceptShares`): never write `DriveState.shares` elsewhere. The clearing up after a list goes by the list alone and never asks the network, as a newer list waits for it. What it leaves open is asked about after it (`askInDoubt`), and nothing waits for the answer: a question outlives the lists that come meanwhile, counts whenever it is answered, and is asked again only when its owner shared something more since. Its share is compared once it holds `takingShares`, never before. Kept files take turns, four at a time. The questions are one session's (`EndQuestions`): what waits as that ends asks nobody. What a lock or a sign-out cuts off, the first list after it does: it judges what is still here. What was kept goes first (`dropKept`) and its removal is told of; then what is open closes, told once for each share (`sayShareEnded`). A file of a kept folder may be shared by itself: it closes only when nothing listed holds it. A file in its owner's Trash closes and the app says so; what was kept of it stays, as it may come back. What the model remembers of a session is let go of in `vault`'s setter, never tied to the vault by holding it (`aSignedOutModelHoldsNoVault`). Copies the Files app made (`files/`) stay until the day's sweep. A folder open out of a share closes by the same rule (`FolderStack.kt`): each entry of the stack notes the share it is open through, by workspace and id, however it was opened (a tap, a link into Files, a restart); `DriveViewModel` says which ended (`settleFolders`, `itemEnded`), and Back to one asks again. What is open over it (a menu, a picker, a dialog) is keyed by `FolderStack.closed` and goes with it. Under a viewer it closes only once that has gone; an editor over it stays with its text. A viewer of several kept files loses the pages nobody shares, and closes only if the one on screen is among them.
- Compose, emulator and provider gotchas sit with their topics: [Design rules](#design-rules), [Emulators](#emulators), [Provider rules](#provider-rules).
