# HushOS for Android

- A Jetpack Compose app with Material 3 Expressive, minSdk 29.
- Its DocumentsProvider puts HushOS in the system file picker (Storage Access Framework) and in Files by Google.
    - Samsung's My Files never lists third-party providers.
- `:core` holds the UniFFI Kotlin bindings of `crates/hushos-core` (`com.hushos.core`) and `crates/hushos-client` (`com.hushos.client`, which only a test uses so far), and the one library both are in (`crates/hushos-native`); `:app` is the app.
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

`core:android` records the NDK it built the libraries with beside them (`core/src/main/jniLibs/.ndk`). Packaging (`checkCoreNdk`, before every `merge*NativeLibs`) stops when the libraries are missing, or the file is missing or names another NDK than the pin, so after an NDK change run `bun run core:android` once before `android:build` or `android:release`.

- A fresh worktree has no `local.properties`. The dev tools then need `ANDROID_HOME=$HOME/Library/Android/sdk`.
- Run the unit tests on JDK 21. On JDK 26, Robolectric 4.16 fails every test with "Unsupported class file major version 70".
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
    - thumbnails as JPEG at upload.
- `HushOSDocumentsProvider` serves roots, children, recents (from the change feed), open (download to cache), write-back on close (a new version), thumbnails, create, rename, move and delete (to the trash).
- Writes use `workspaceOf(parentId)`, so an editor can add to a shared folder.

### Main files

Paths are under `app/src/main/kotlin/com/hushos/app/`. Packages follow the folders.

- `data/` by feature: `account` (sign-in, two-step, identity, settings marks), `vault`, `trust` (contacts, pins, the guard), `families`, `drive` (API, mirror, catalogue, links, offline), `transfers` (uploads, saves, file tools, archives), `editor`, `platform` (app links, notifications, problems).
- `ui/` by surface: `account`, `drive`, `sharing`, `viewers`, `families`; shared pieces (`Components`, `Theme`, `Adaptive`, `Screens`, `HushOSApp`) stay in `ui/`.
- `TransferQueue.kt`, `FamilyWalkWork.kt`, `PushTokens.kt` and `TransferNotices.kt` stay in `data/` (package `com.hushos.app.data`): the manifest names `RetryReceiver` and `PushService` by class, and WorkManager stores its workers' class names on the phone, so moving them would drop queued work on update.
- Tests mirror the packages under `app/src/test/kotlin/com/hushos/app/`.

| File                                                       | Role                                                                                                  |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `data/drive/Mirror.kt`, `data/drive/Catalogue.kt`          | SQLite mirror of the feed (nodes, cursors, thumbnails) and the catalogue built from it                |
| `data/transfers/WriteBacks.kt`                             | Other apps' saves through the provider: one slot per file                                             |
| `data/TransferQueue.kt`                                    | WorkManager transfer jobs, failed rows, sweeps                                                        |
| `data/drive/Offline.kt`                                    | Keep downloaded: private storage, one folder per version                                              |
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
| `ui/viewers/ImageViewer.kt`                                | The in-app image and PDF viewer, paged with a swipe                                                   |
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
- Continuity across a configuration change:
    - sheet and dialog targets, typed passwords and links, and upload questions are `retain`ed (Compose runtime-retain: kept in memory, never written to the saved-state bundle);
    - ids and choices without names are `rememberSaveable`.

## What the app does

The same four tabs as iOS: Home, Files, Shared and Account.

### Home and Files

- Home has search and a tags row, with a tag manager offering presets plus any hex colour.
- Tags come from two kinds of list (`data/drive/Tags.kt`): this account's, under its workspace key and kept sealed in the mirror, and each family folder's own, the family's, sealed and opened only by the area ledger (`seal_document`, `open_document`: the folder's write and read key versions, never an older key) and never kept on the phone.
    - A family tag write is a family write (`writing`, `familyTarget`, the final gate): refused before any request while the folder can't be written here. One that meets a key change this phone hasn't caught up with throws `TagKeysMoved`; `DriveViewModel.editTags` syncs the family once and tries once more.
    - Home's tags row and the tag manager group the lists by place ("My files", "<family> › <folder>"); same-named tags in two places stay two tags. Tests: `FamilyTagsTest`.
- There are no type chips. Search's kind words (`data/drive/ItemKind.kt`, the web's split) find "photos", "videos", "documents" and "folders".
- Files has search, tag filters and a floating add menu.
- Names are listed as the phone's language sorts them, numbers by their value (`data/drive/NameOrder.kt`, ICU's numeric collation, as the web's), the one order every list of rows uses. Lists sort as they are drawn, so a row's collation key is made once, where the row is opened (`Opened.nameKey`), and `sortItems` asks the core for a kind once per type of file. 20,000 names in a debug build on a busy emulator: 100 to 500 ms for the keys, then about 5 ms for a list already in order and 20 to 55 ms by kind.
- A selection is the picked rows the list shows, search hits included, each judged by its own place. What takes a folder whole (Copy, Move, Trash, Compress, Save a copy) leaves out what is picked inside it (`withoutInside`), and the Move picker keeps the rows it was opened for (`standing`), closing once none is left.
- Long press opens the item sheet, whose first row is Select. The FAB also offers "Select items".
- Selection shows a contextual bar for copy, cut, move and trash.
- A paste bar shows while the clipboard holds items. It refuses a cross-drive paste.
- Same-name uploads ask: replace, keep both, or skip.
- Keep downloaded lives in `data/drive/Offline.kt` (private storage, one folder per version), with an Offline section on Home.
    - The item sheet scrolls; Keep downloaded sits right under Rename, so it is reachable without scrolling.
    - On this phone lists a kept folder's files as kept (one flat list, from their records) when the session can't open the folder in the tree: a family's or a share's without a connection.
    - Family folders: [Kept files of family folders](#kept-files-of-family-folders).

### New folders and uploads on screen

- A new folder and a queued new file are drawn at once in their folder as a `PendingRow` (`DriveState.creating`, `adding`; `PendingNodeRow`, `PendingTile`): dimmed, "Creating" or "Uploading", no tap, selection or menu, never in `folders`.
    - A folder's row is replaced by the create's own answer before the feed is pulled (`write(answered =)`); a refusal removes it and the alert says why.
    - An upload's comes from its job's tags (`TransferQueue.INTO`, `ADDING`, ids only) and stays until its folder is listed again after it landed; a failure removes it and the panel's failed row says why.
- A landed upload pulls the feed once and lists only the folders its jobs name (`afterLanding`). A job without the tag (a keep, a save from another app, one queued by an earlier version) still redraws every folder.
- New nodes' key epochs (`Vault.newEpoch`): 1 in this account's own drive, without a request (a personal drive answers 1 to n and takes any epoch to `LOW_EPOCH_MAX`); a family folder or a share still asks just before each node is made. No pool: an epoch held ahead could predate a key change another device has begun. Tests: `NewNodeEpochsTest`, `WritesShownTest`.
- `adb logcat -s HushOS.write` (`WriteMarks`): `create:submitted`, `create:row-shown`, `create:confirmed`; `upload:queued`, `upload:row-shown`, `upload:begin`, `upload:completed`, each with the time since the first.

### Items that don't open

- One item whose envelope doesn't open (damaged, sealed by a changed client, a later format) is that row's problem. `Vault.list` and `LinkVault.list` open each row by itself and answer `Listed`: `rows`, and `unread`, the ones that didn't as they were served. `strict` (Compress) still refuses the whole listing.
- `DriveState.folders` holds only opened rows, so no picker, name check or action meets an unread one. `DriveState.unread` is drawn after them (`UnreadableRow`, `UnreadableTile`: the web's "Unreadable item", no tap or selection). Where the folder on screen may be changed, its ⋮ or a long press offers Move to Trash alone (`Vault.trashUnread`: by id, in the workspace it was listed in, nothing sealed; its Undo is `restoreUnread`). My files' Trash counts it as missing (`ownTrash`), and Empty Trash takes it. Write both through `DriveState.with`.
- `NodeCache.unread` keeps them without a key. `Vault.resolve` throws `ItemUnreadable` for one, never `NotFound`: `NotFound` drops kept copies and owed key changes. An unread row's parent and trashed mark still count when climbing the tree (`NodeCache.live`, `catalogueAll`).
- A kept copy of this drive or a share goes only by `Vault.keptGone` (a trashed row, a tombstone, the server's 404) or once its whole kept folder lists without it (`leftFolder`); a family's by `forgetByFeed`. The workspace asked is the copy's own: an entry without one recorded is never judged by this drive's answer to a request.
- A key change opens its item and the folders above it (`openChain`), never what is beside it, and goes past what it can't seal below (`rotateSubtree`, `walkFamilyFolder`): the rest get their keys and it ends as not finished.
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
    - A debug build without all four has no notifications, and Account hides the section.
    - A release build without them fails (`assembleRelease`, `bundleRelease`), and `check-bundle.sh` refuses a bundle whose manifest says `com.hushos.push.configured` false.
- `FirebaseInitProvider` is removed, FCM auto-init is off and `firebase_data_collection_default_enabled` is false in the manifest, so nothing reaches Google until "On this phone" is turned on. Datatransport's `cct` backend (see Scan document) also drops FCM's delivery metrics.
- Token steps (the token, its deletion) run on one serial executor (`PushTokens.steps`), so a quick off-then-on never registers a token about to be deleted.
- `data/platform/PushNotifications.kt`:
    - `PushRegistrar`: register, turn off and settle hold `turn`; `forget` (the wipe) moves a generation under `state`, and every write of the registration happens under `state` only while its session is still signed in and the generation hasn't moved. Tests: `PushRegistrarTest`.
    - The registration (handle and `deleteSecret`) is in `Shared`'s encrypted preferences; a write that isn't committed deletes the new handle at the relay. Retired handles wait in `push-pending-deletions` (not account data) until their relay answers 204 or 404, retried at every start.
    - `catchUp` lists `GET /api/notifications` when the app opens or comes back; event ids shown are in `push-seen.json` (an account file).
    - The words, the tag and which relay may be used are the core's (`notifications.rs`): only `https://push.hushos.com`, or in a debug build `localhost`/`127.0.0.1`, and `10.0.2.2` only on the emulator. A sharer is named by the pin's name only.
- `PushService` checks the tag, fetches the event and posts within 9 seconds, else the fallback. Channels: Security (high), Shared with you, Families, Other activity (low, the fallback); notices and channels `VISIBILITY_PRIVATE` with a public version reading "New activity in HushOS"; local only. Whether a locked phone shows the private version is the person's lock-screen setting, not the app's.
- `POST_NOTIFICATIONS` is asked from the switch (`ui/account/NotificationsSection.kt`) and once per account by the app itself (`AskForNotifications` over `data/platform/PushAsk.kt`):
    - from `Main`, once it has settled with the window's focus, so never while a sheet or dialog (each a window of its own) is up. `PushAsk.read` reads the server's settings and changes nothing; losing the focus cancels the effect, and the mark is set on the main thread right before the question;
    - only on a server with notifications and a usable relay, where notifications are allowed already (before Android 13, switched off since, or a sign-out and back in) the app asks in its own words instead (an `AlertDialog`, "Turn on notifications?", Turn on / Not now), and only Turn on registers;
    - the record is `push-asked.json` in the app's files (an account file) with the marks `ASKED`, `RETRY` (a yes whose registration failed, made once per start: `PushAsk.retried`) and `DECIDED` (the switch, either way), changed only by compare-and-set. The relay waiting for the answer survives a rotation (`rememberSaveable`). Tests: `PushAskTest`.
- `AccountStore.of(context)` calls `PushNotifications.forget`: the registration goes, its handle is held for deletion, the push notices are taken down and the FCM token deleted.
- Taps reach `MainActivity` as `com.hushos.app.push.OPEN:<devices|shared:false|families|app>`, written and read by `PushOpening` (`data/platform/PushNotifications.kt`, iOS's `PushOpening`).
    - A `family-waiting` event carries its family and who waits (`PushEvent.waitingUserId`, null on older events) as the intent's `GROUP`/`WAITING` extras (`PushOpening.LetIn`), lowercase UUIDs only; anything else opens less (the families, or the app as it was).
    - Like the web's deep link, only the family the account is in opens Let them in (`noticeLanding`, route 2 read first if it hasn't been): a notice for another family lands on the account's own family page (or Account when it is in none), the person named ignored.
    - The tap's request is `letin:<group>:<waiting or nothing>`: Account opens the family's settings (`AccountScreen`, `PushOpening.fromRequest`) and `FamiliesModel.openLetIn` keeps the ask (`letInOpening`) until the family's waiting list is read, then opens Let them in for whoever `letInTarget` picks (the one named, or with none named the oldest who can be let in, never someone `inFamily`). Nobody waiting any more: the page as it is. A family this account doesn't manage drops the ask (`dropOpening`).
    - Tests: `PushOpeningTest`, `FamilyManageTest.aTappedNoticeOpensLetInForTheRightPerson`, `FamilyManageModelTest.aTappedWaitingNoticeOpensLetInForWhoItNames`.

### Two-step sign-in

`docs/two-step-design.md` 4 to 6, and 12. `data/account/TwoStep.kt` holds the requests and the rules; `ui/account/TwoStepScreen.kt` the screens.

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
- `OwnChange` is what mutes "You’ve been signed out" for this phone's own rotation, password change or reset: raised before the request (`begin`), dropped on failure, held while the words are up and the sign-in after is out. `signedIn` clears it.
    - `CheckedWords` (account, server, the phrase's own `recoveryVersion`) is what a check made without a session records at the next sign-in, and only for a matching one.
- `TwoStep.confirmAuthenticator` takes only the server's two answers (`TwoStep.confirmed`): `{ backupCodes }` turned the step on, `{ replaced: true }` replaced the app, or added one beside keys (`AppSetup`). Anything else with a 200, `{}` included, is a lost reply: the page says it can't tell whether the app was added, and the settings are read again.
- A lost change says what is unknown, in the web's sentence (`StepWords.lost`).
- The other replies are read the same way, by the web's readers: `Auth.done` (`{ success: true }`), `TwoStep.enrolment`, `TwoStep.removed`, `TwoStep.codes`. Turning the step on without codes in the reply is lost too.
- "Remove my other devices" is offered whenever the step is turned on (by an app, a key or another device), whatever the device list said, and removes when ticked; never when the app is replaced or a method is added beside another (`TwoStepFlow.removesOthers`). The codes show first; the removal runs behind them (`DriveViewModel.removeOtherDevices`), Done closes the codes meanwhile, and a failure is a notice.
- Account › Two-step sign-in's changes run in the view model's scope and their results live in `DriveViewModel.twoStepFlow` (`TwoStepFlow`), not in a screen: the key and the codes are shown once, and a screen rebuilt while the request is out must find them. A lost reply reads the settings again (`reread`).
    - Backup codes stay in the flow until the person presses Done (`TwoStepFlow.seen`); `cleared` never drops unseen ones, and `TwoStepScreen` shows them first whichever page it was on. Back is held while a request is out.
- A copied key or set of codes leaves the clipboard after two minutes, as the recovery phrase does (`SensitiveClipboard`); sharing the codes watches the clipboard for them too.
- What a refusal withdraws is `StepOutcome.left`: a paused app, the app; a spent budget (`step-limited`), both kinds of code together (a key, another device and the phrase stay: none is counted in it); `step-unavailable`, only the method that was tried.
- Password re-checks go one at a time, in the order asked (`Auth.passwordTurn`): the removal of other devices behind the backup codes, and whatever password action the person starts meanwhile, never overlap.
    - The view model runs them through `change`, which tells a waiting one when its scope has gone (`Auth.cancellable`): it gives up its place and never runs late. Any throw while waiting gives the place up, and so does a minute's wait (`StepWords.TOO_LONG`).
    - Each has an `…At(session)` form that takes the turn (`changePasswordAt`, `rotateKeysAt`, `deleteAccountAt`, `removeOtherDevicesAt`), which is what the tests call.
- Account › Two-step sign-in shows nothing on a server that has two-step off (`TwoStep.status` is null for 501).
- The key and the backup codes are on a secure window (no screenshots), as the recovery phrase is.
- "Open in authenticator app" opens only an `otpauth://totp/` address (`TotpEnrolment.link`).

#### Passkeys, security keys and the default

`docs/two-step-design.md` 3 and 12. `data/account/Passkeys.kt` holds the rules, `ui/account/PasskeySheet.kt` the system's sheet. Tests: `PasskeysTest`, `PasskeySheetTest`.

- The app can use a key only for the server it is linked to: `Passkeys.usable` is https, no port but 443, no user or password in the address, and the build's `BuildConfig.LINK_HOST` (the `appLinkHost` placeholder; hushos.com for the store app, localhost for debug, so never in a debug build).
    - Anywhere else it names no methods, so the server never lists a key at a step. Settings still list, rename and remove keys and change the default; there is no Add, and one line says keys are added in a browser. The browser path for self-hosted servers is not built.
- The settings screen is a label, what it is now and its actions: one Status row (`SettingValue`), no sentence under a heading, and `TwoStepStatus.keyNotes` only says why Add is not there (ten keys, or a server this phone can't use a key for). The Add row reads `Add another` once there is a key (`addKeyWords`). The cautions are on hushos.com/security.
- `twoStepMethods` goes only to a server that reads it (`StepNames`). `twoStep: 1` never changes.
    - `login/finish` (`Auth.finishNamed`): sent when this sign-in's `login/start` reply advertised it (the core's `stepMethodsAdvertised`); a 422 or 400 sends the same request once more without it, on the same attempt.
    - `two-step/challenge` (`TwoStep.challenge`): by what the server last said, kept per origin in `Shared` (`StepAdverts`, key `step-adverts`): yes, no, or never heard. A no is kept with its time and believed for a day (`StepAdverts.NO_MS`), then it is never heard again: the server may have been updated since. Never heard sends it once; a refusal is asked again without and remembered as no, unless the request without the field is refused the same way.
- The step opens on `methods.first()`, the server's order (`StepDraft.of`); the rest are behind one Use another way menu (`StepFields`). `StepChallenge.offered` drops a key that came with nothing to ask it, or on a server the app can't use one for.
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
    - `ApprovalInbox` (`DriveViewModel.approvals`) reads the list when the app comes to the front (`resumed`), at sign-in, every five seconds while Account is on screen, when Devices opens, and when a push of kind `approvalRequest` is fetched (`ApprovalPushes`, from `PushNotifications.notice`). Home's banner and Devices' rows open `ApprovalSheet`, drawn by `Main`; what the sheet holds is `ApprovalAnswer`, in the view model's scope, so a rotation keeps it.
    - The inbox never asks whether the server has two-step on (`TwoStep.status`, 501): only the settings and turning it on follow that flag. An account that has the step is still asked for it.
    - Everything the inbox holds is one account's (the list, the request being answered, the opened values). `loadNow` reads the session first and clears all of it when the session is another one, before the look-already-out guard; a list that comes back for a session that is no longer the phone's shows nothing (the session is read again after the reply). Keep that order.
    - `busy` on the sheet (`ApprovalAnswer`) is a request of its own on its way (the open after a scan, the approval, the denial). Waiting for the reveal is not busy: Deny, This wasn’t me and closing the sheet stay within reach. Closing leaves the request in the list.
    - Scanning is the camera the recovery kit is scanned with (`QrCamera`: CameraX frames decoded by ZXing on the phone, the CAMERA permission asked on the press); the QR code shown is ZXing's too, drawn with the HushOS mark as the web draws it (`BrandQr`). No new dependency. A phone without a camera, or without the permission, types.
    - `PromptLimit`: ten prompts a day for each class of sign-in and five for step-ups, counted by the core, kept in `approval-prompts.json` (an account file, wiped with the account).
        - `loadNow` fetches the list uncounted (`DeviceApprovals.listed`), reads the session again, and only then counts and writes (`PromptLimit.shown`), in the same step as that check. A late list of the account that was here before writes nothing into the next one's record. Keep that order.
- Settings: `TwoStepStatus.showsDevice`, `deviceValue`, `canTurnOnDevice`; Turn on is `DeviceMethodScreen`, Turn off is `RemoveScreen`.
    - `canMakeDefault` is offered only on a kind the account has.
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

### Account and plan

- Account shows name, plan and storage, read only, with no way to buy.
- Account also has change password, two-step sign-in, delete account, Contacts and Your twelve words, trash, and sign out.
- `PlanDisplay` in `data/account/Auth.kt` decides the plan card:
    - While `/api/auth/storage` names a `pool`, the card is the family's plan, "Shared with <family>", with the pool's figures.
    - There is no Files row then: the total is counted in whole GB.
    - "Not enough room" reads `availableBytes`, never quota less used.
    - It falls back to the personal plan when `pool` is absent or unreadable.
- A plan is named only while it is live (`PlanStanding`, the web's `planStanding`): not ended, and active, trialing or past_due.
    - Unpaid, incomplete or paused reads Free with the lapsed plan's words (`LapsedPlan`), said and never linked.
    - Anything ended reads Free.

### People and your twelve words

- People (`PeopleSheet` in `ui/sharing/LinksUi.kt`) opens from Account and the Shared header.
- It has the add-by-email field, then a Your twelve words row, then the list sorted by name, with Find someone from eight contacts.
- Your twelve words is one `OwnWordsSheet`, drawn by `Main` while `DriveViewModel.showingOwnWords`.
    - It checks the served identity first (`Vault.currentOwnFingerprint`).

### Image and PDF viewer

- Images (`ImagesPdf.takes`: what ImageDecoder reads) and, on Android 11 and later, PDFs open in `ImageViewer` (`ui/viewers/ImageViewer.kt`), drawn by the app's root while `DriveState.viewing` is set (`DriveViewModel.showViewer`, asked at each place a file opens after `showArchive`). Anything else opens as before.
- A `HorizontalPager` over the files of the list it was opened from that it can show, in that list's order (the folder's sort and filter, a search's hits, Recent), starting at the one tapped (`ViewerPages.of`, by workspace and id). It stops at the ends. A page turns at a quarter of the width or the pager's 400 dp a second flick, the web's and iOS's rule.
- Each page's bytes are read into memory while it shows (`DriveViewModel.viewerBytes`, `ViewerRead`): the kept copy when there is one, otherwise the current version through the tool reader under the session's vault, a family file as it is now (`currentOpened`). Nothing decrypted is written. Past a third of the app's heap, judged on the row as it is now and again on the reader's size, a page is refused before a byte is read and offers Open with (`ViewerPages.fits`, as One PDF reads its images). A page swiped past cuts its read off. A 401 goes to the session check with the vault's own session (`api.session`).
- Every read is held to its folder's family lifecycle (`Vault.viewerMark`, `viewerStands`, taken before the read): a read a forget or a route 25 proof overtook is refused in the family's words, and whenever any vault of the session records a proof or a forget (the app's, the Files app's, a job's: `FamilySessionState.revocations`, which the viewer listens to) `recheckViewer` closes the viewer if a page it read was (content a share opened never outlives the proof). Marks belong to one viewer (`Viewing.token`). A local copy is read only while `keptAdmits` admits it, and a page opened from On this phone only from its own admitted copy (`ViewerRead`). A navigation (a link, a notification, a shortcut) ends the viewer. A family's clear closes it by workspace (`ViewerPages.inWorkspaces`). Tests: `ViewerMarksTest`.
- On this phone opens kept images and PDFs in the viewer too (`showKeptViewer`), paging the loose kept files from their copies, with or without a row of the tree. Open with and Send a copy hand on the kept copy under the name and type it was kept with (`KeptCopy`), offline too; More only for a tree row of that same version.
- Images decode to at most 4096 pixels on their longest side, pinch and double-tap to zoom (up to five times) and pan while zoomed, never past the fitted picture's edge (`ViewerPages.panLimit`); the pager doesn't move while the picture on screen is zoomed in. An animated GIF or WebP plays (`AnimatedImageDrawable`, no zoom). PDFs are `ArchiveScreen`'s `PdfView` over a memfd (no zoom).
- The bar: Send a copy, Open with (the decrypted copy as before; the viewer closes first) and More, the file's item sheet (`ItemActions`, Info as a sheet), its targets retained. Notices show over the viewer. A file trashed or moved (a loaded listing that showed it no longer does) leaves the pages; a listing older than the row it was opened from removes nothing, a listing's row replaces a page only when it isn't older (`freshest`) and, for a page from On this phone, only while it is the version kept; a page whose file the server said is gone (`isGone`) leaves without any listing; and the pager stays on its file by workspace and node, across a rotation or an unfold too (`ViewerPages.reconcile`, the anchor retained). Tests: `ViewerPagesTest`.

### Markdown viewer

- Markdown files (`text/markdown`, or `.md`, `.markdown`, `.mdx`) up to 2 MB open in HushOS's own `MarkdownViewer` (`ui/viewers/MarkdownViewer.kt`), not another app.
    - The app's root draws it while `DriveState.reading`.
- `openWith` in `ui/Screens.kt` routes them. Everything else goes through `openElsewhere`.
    - So does the viewer's Open with, which closes the viewer first so a no-app notice isn't hidden under it.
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

Editing 1a and 1b (docs/editing-design.md, the web's `components/drive/viewers/text-editor.tsx`, iOS's `TextEditorScreen`): Edit in the item sheet for a text file (`TextEditing.opens`, the core's `text_editable_kind`) of at most 8 MiB that this person may change (`mayEditText`: their own only once the own root is loaded, else an editor's folder mount covering it, never a file shared on its own; a family folder only while this phone may write it). Files of no known kind aren't sniffed: they open in other apps, so Edit isn't offered for them.

- `TextEdit` (ui/viewers/TextEditor.kt), held by the view model so a rotation keeps it: lists the file's folder afresh (`VaultSaveWriter.editTarget`, held to the file's own folder and workspace by `TextEditing.target`) and reads that row's version into memory with the tool reader (`TextEditing.bytesOf`; no decrypted copy on disk), then opens it with the core's `text_open`: UTF-8 with or without a byte order mark or UTF-16 with one, LF or CRLF (a mixed file says which a save writes, `TextEditing.mixedNote`), not binary. Anything else opens read-only with the web's sentence, never transcoded.
- `TextEdit` keeps a `TextEditing.SaveState`: the format found at open, kept for the whole session, and the text and bytes last opened or saved. A save writes those bytes while the text is unchanged, otherwise the text in that format (the core's `text_encode`), converted inside the save job, never on the main thread, and built at open from what the load already decoded off it (`SaveState.opening(opened, bytes)`), never decoded twice. The format is never found again from what was saved (a save that removed every line break, or one past 8 MiB, would lose it).
- Markdown (`MarkdownDocument.handles`, asked of the row the text was read from, Open theirs included, never the item sheet's) gets a Source/Preview `SegmentedButton` row under the bar; the preview is the viewer's `MarkdownBlockView` blocks over the text as it was when Preview was chosen, parsed off the main thread, not selectable (a copy would skip the editor's protections), and not offered past `MarkdownDocument.LIMIT` in UTF-8 bytes (it stays on Source with a note, gone at the next edit; the size is asked again at the next Preview). Open theirs goes back to Source. A save or a copy of text holding half a character (a surrogate without its pair) writes nothing and keeps the text (`TextEditing.HalfCharacter`). The `EditText` stays underneath, `INVISIBLE` (no focus, no TalkBack, keyboard hidden).
- Side by side when the window is at least medium wide and medium tall (`editorSideBySide` in `ui/Adaptive.kt`, 600 by 480dp: the Fold opened, a tablet; never a phone, upright or on its side): the source and the preview in one `Layout` (`SourceAndPreview`) that only changes how it places them. The preview follows typing: one parse at a time off the main thread (`MarkdownDocument.parseLined`) and one more if the text changed meanwhile, never a debounce. `EditorScroll` scrolls the two together by source line: each block's first source line from commonmark-java's block source spans (a block cut in pieces shares its lines out), `LineMap` and `TextLines` (`data/editor/MarkdownLines.kt`), the preview's place as its first visible item and how far down it. Only a person's scroll leads: the link's own scroll of the `EditText` is made and seen in one call, its own move of the preview is recognised when it lands, and a preview move counts only while its list is being scrolled. A fold, an unfold or a resize recreates the screen: `TextEdit` keeps the source line at the top and the cursor (`sourceLine`, `selection`), and the new `EditText` is put back there. Narrow, the Source/Preview switch keeps the line that was at the top: a block not laid out yet is scrolled to, measured, then put at the line's fraction. Over the preview's limit (decided by the text's length where that settles it, and counted in bytes only when it could go either way) the side-by-side pane says so in place of the preview (no spinner, no old blocks, no sync) and comes back once the text fits; lines are counted and the source's line starts indexed (`TextEdit.textLines`) in the background parse, never in a scroll callback, and not at all for plain text or a text past the limit. A fold's restore keeps a cheap text offset (`topOffset`, the layout's own line start) instead. The preview's position is read from the item `firstVisibleItemIndex` names, not the first visible one (which may sit in the content padding). Tests: `MarkdownLinesTest`, `AdaptiveTest`.
- The system's `EditText` edits the session's `SpannableStringBuilder` in place (an `Editable.Factory` that hands it back), never copied per keystroke and never saved into the instance state (`isSaveEnabled = false`). No suggestions, no keyboard learning (`IME_FLAG_NO_PERSONALIZED_LEARNING`); a CR typed or pasted goes in as LF. No colouring.
- Save goes through the save path (`TextSave` over `SaveRun`). The next save starts from the version this one minted (`VersionSaved.Saved.versionId`), never the reply row's; a run whose row can't be retired is cancelled after three tries (`TextSave.end`). A stale save offers a sheet: Save on top, Save as a copy (signed as the source: `Vault.copyPrior`), Open theirs after a confirmation.
- One `EditSession` per editor, bound to the vault it opened under: load, save, copy and Open theirs take a token and ask it before a run starts and before the screen changes. A sign-in that replaces the vault ends the editor (`signedIn` calls `endTextEdit`), and ending it cancels a save on its way; `TextSave` asks the session again once its run has started and retires the empty run. Rows are checked again as opened (`TextEditing.held`). The editor is drawn over every screen, so a link or notification never closes it. Shares are matched by workspace and id (`EditRights.nearestMount`).
- Back and Close with changes ask first. Every session end (sign-out, session lost, account deleted, another sign-in) ends the editor with the archive (`endTextEdit`), and a family's clear-out closes a family file's editor.
- Drafts (Editing 1c, `data/editor/Drafts.kt` over the core's `drafts.rs`): the unsaved text sealed under a key derived from the account key for the account and file, one record per file in `noBackupFilesDir/drafts/<workspace tag>/` (the core's `draft_workspace_tag`, so `closeArchiveIn` deletes a removed family's drafts unopened), deleted by `AccountStore.wipe` (`DraftStore.deleteAll`, under the store's lock: a write asked for before the wipe keeps nothing). The caps read the files' dates (set to each draft's time), never a record, and run only after the new record landed; a `.partial` left by a kill or a failed write is deleted in `finally` and swept on the next read or write. A write turn about two seconds after the first change (`markEdited`), and at once on `ON_STOP` and after a save; `DraftRules.step` writes only editable, answered text and, back at the baseline, asks for a removal, which goes only if, once the writes before it have landed (`inOrder`), this session owns the draft (`ownsDraft`); the I/O runs on `draftLane`. A lookup answers `DraftLookup`: absent, unavailable (not readable now: `draftUnread`, no writes until a lookup answers, asked again each turn) or found. Looked for once, at the first open that reaches the text (never after Open theirs); the view model holds `TextEdit`, so a rotation or a fold never asks twice. The offer is an `AlertDialog` that only its two answers close (Restore, Discard); Restore replaces the buffer with its selection and the session format it was typed under (`SaveState.inFormat`), sets `startedFrom` to the draft's base when someone saved since and opens the stale sheet, and when the draft's source version isn't the one just read, Save as a copy re-seals its content (`copySources(contentKnown)`, `SaveSource.contentUnknown`). Removed by a close by choice (`TextEdit.closed`, owned only, not while the offer is unanswered; a family's clear-out removes it whatever), Discard, Open theirs and a save back at the baseline (owned only), and a published copy (the source's, unless typed into since); kept when a session ends (`end`). Tests: `DraftsTest`, `AccountStoreTest` (the wipe).
- Tables (docs/editing-design.md, "As built: tables"): a CSV or TSV (`TableEditing.open`, the core's `table_open`, found in the load's background read with its `TableDocument`) gets a Table/Text `SegmentedButton` row; Table is `TableGrid` (ui/viewers/TableGrid.kt: a `LazyColumn` scrolled sideways as one, a sticky letters row). Whether the text still fits (`TableEditing.fits`, the core's `table_fits`, nothing indexed) is asked again after every table edit, a draft restored, and when Table is chosen after typing (`TextEdit.tableFitsNow`), and Table goes past a limit; a draft carries its dialect (`Draft.table`), restored with it. A tap edits a cell in an `AlertDialog` whose field asks for no suggestions and no keyboard learning (`EditorInput`, as the Text tab's `EditText`), a tap on a row number or column letter opens its menu, one held and dragged moves its row or column (a `pointerInput` over the whole grid, so the drag outlives the row it began on; where it drops is `TableEditing.boundary` and `dropPlace`), a cell held has both menus inside Row and Column, and a + past the last row and column adds one; each edit is the core's one `TableChange` made to the session's buffer (`TextEdit.tableEdit`, `TableEditing.apply`), so drafts, saves and the stale sheet are the text editor's. A table's saves go through `SaveState.bytes(text, table)` (the core's `table_encode`). Rows are lazy, columns are not: past 256 columns (`TableEditing.COLUMNS_DRAWN`) or the core's 100,000 rows or 8 MiB, Text only. The grid is laid out left to right whatever the phone's language, and a drag drops only when the finger lifts. Tests: `TableEditingTest` (the shared fixture, each change made to a `SpannableStringBuilder`) and `ui/viewers/TableGridTest` (the composable in a Robolectric activity, given real `MotionEvent`s).
- Tests: `TextEditingTest` (the shared fixture's byte and edit cases, a stand-in server keeping versions).

### Image editor

Editing milestone 3 (docs/editing-design.md section 2, the builders' contract; the core's `tools/image_edit.rs`): Edit in the item sheet for an image (`ImageEditing.takes`: JPEG, PNG, WebP or HEIC/HEIF by type or name, a current version, at most 64 MiB) where the file tools are offered (`FolderCapabilities.editTools`, as the text editor's Edit). The bytes decide once read (`ImageEditing.kind`); anything else says "This image couldn’t be opened for editing.", an animated one (`ImageEditing.animated`, held to edit.json's `animated` rows: an APNG whose acTL names more than one frame, a WebP with more than one ANMF frame, a GIF with more than one image, a HEIF with a top-level moov track) "This image is animated, so HushOS can’t edit it without losing its frames.", and past the lower of 100 megapixels and `image_convert_limits(totalMem).max_pixels` "This image is too large to edit here."

- `ImageEdit` (ui/viewers/ImageEditor.kt), held by the view model (`editImage`, `closeImageEditor`; every session end ends it with the text editor, `endTextEdit`): the current version read into memory with the tool reader (`readWhole`, a third of the heap at most; never a file), zeroed at the end. The screen shows a copy decoded upright at most 2048 px a side (`ImageRender.SCREEN_LONGEST`), drawn again off the main thread with the operations scaled; every gesture is recorded as the core's `ImageEditOp` at full resolution. No drafts. A text being typed, the selection (`ImageMarking`) and the Resize dialog (`resizeDraft`) are kept in `ImageEdit`, so a rotation or an unfold reopens them as they were; never in the saved-state bundle. `HushOSApp` draws both editors after the viewers: a rebuilt activity shows its dialogs in that order, and an editor opened from a viewer came back under it.
- Marks stay objects (docs/editing-design.md, "As built: marks that stay objects"): `data/editor/ImageMarking.kt` holds the list with Undo (`EditList`), the selected mark, the text being typed and what a finger does, over the core's `image_marks.rs`; a drag changes `live` alone until the finger lifts. `ImageRender.draw` draws a mark in the save, the screen's copy and under a finger alike; `ImageRender.layers` makes what is under and over the selected mark; until it has, the finished picture stays and the mark is not drawn over it, where it would show what a redaction above it hides (`ImageMarking.drawn`). TalkBack's nodes stand on `outlines`, one call to the core for a list (each call hands the whole list over), and `markGestures` leaves nothing of a gesture in the marking when the stage is taken away in the middle of one. `ui/viewers/ImageStage.kt` is the picture with its outline, handles, gestures, TalkBack nodes and the field a text is typed in (clear letters over the drawn ones, as long as they are and never wrapped; Return a line break, Done in the bar; its Copy and Cut are sensitive clips, `SensitiveCopies`); `ui/viewers/ImageMarkBar.kt` takes the tools' place in the one row under it. The way from a mark's image to the picture is asked of the core once a list and mark (`ImageMarking.map`, `size`), not at every frame. A mark's other colours are chosen in `ui/ColourPicker.kt` (an area and a strip of hues, TalkBack's and the arrow keys' steps the web's), over the hex field in the same popover; folders and tags don't use it yet.
- A crop being chosen (docs/editing-design.md, "As built: a crop's shape"): `data/editor/ImageCropping.kt` holds it over the core's `image_crop.rs`; `ui/viewers/ImageCrop.kt` draws the box and its row (the ratios, chips from 800 dp and one menu below it with a cross for Cancel; Custom's two numbers, the swap). Shift is the window's (`WindowInfo.keyboardModifiers`), heard with the finger still and let go with the window's focus; Compose changes it on key events alone, which reach a window only while something in it has the focus, so the picture takes it while the box is free, and each pointer event's own modifiers are heard as well. A drag takes what was under the finger as it came down (`detectDragGestures` with `down`): by the first frame after, a quick one has left its corner. The corners exclude the system's Back gesture, and the stage has the room round the picture, where half of one lies. The number keyboard goes away when a drag ends, never when it starts: the picture would move under the finger. Tests: `ImageCroppingTest` over crop.json, and `ImageCropDeviceTest` on a device: touches and keys sent through the system (a quick drag, a corner at the screen's side, Shift in the middle of a drag).
- `data/editor/ImageRender.kt`: ImageDecoder decodes upright (EXIF orientation, a HEIC's rotation) in the source's colour space; Canvas crops, turns and flips pixel for pixel (`PorterDuff.Mode.SRC`, no filter), resizes by halving then one filtered step, redacts with an opaque fill (SRC: alpha 255 over transparency), strokes boxes on their edges, arrows with two 28° wings of `4 x stroke`, the highlighter in a layer of its own composited at 102/255 (`saveLayerAlpha`), text in bold sans-serif with the em box's top at y, its lines 1.2 of its size apart, each mark turned and mirrored through the core's `image_mark_upright`. `Bitmap.compress` (ImageConvert's) writes JPEG 92, PNG, WebP lossy 92 or lossless for a VP8L source; a HEIC becomes JPEG. Skia embeds a colour profile of its own making for the Bitmap's colour space (a Display P3 photo comes out tagged "Display P3 Gamut with sRGB Transfer": the same colours, not the source's ICC bytes; a profile Android can't express as a `ColorSpace`, a LUT one, isn't carried: not tried on a device) and writes no EXIF, XMP or IPTC. The output is bounded while written (`BoundedBytes`, a sixth of the heap) and again once the details are in; the thumbnail is made from those bytes, then the photo's details go in as the core rebuilds them (`image_edit_exif`, `image_add_exif`: a list of EXIF tags, never a thumbnail or a maker note). **Remove location and camera details** (`EditList.removeDetails`, a checkable item in the bar's More menu, off each time the editor opens) keeps the profile alone; it is part of the edit a save renders (`PictureEdit`), a change of its own, and never Undo's.
- Save renders in a `ToolRuns` run (the budget charged through `ImagesPdf.Lease`), then `ImageEditing.mode` (the web's `saveQuestion`): while the editor writes to a HEIC or a motion photo (`ImageEdit.apart`, from `ImageEditing.savedApart` on the bytes opened), always a new file beside it, which the menu says (`apartNote`) ("(redacted)" when it holds a redaction, "(no location)" when a shared one's is removed), never asked; otherwise a save that hides anything a version it would leave behind shows (`SaveRecord.behind`: every version the server lists, each against the edit by the core's `image_edit_hides_more`; any this session doesn't know is `Shown.UNREAD`, however old) asks, and a shared file whose source has a location (the core's `image_has_location` only; shared from `imageSharing`, under the vault the editor opened with, a 401 ending only that vault's session, asked of the server for each save about the file it writes, a copy made since included (`Vault.sharingNow`: the folders above it and what is shared, both fresh, never this phone's rows), where no answer is shared: links or people on the file or a folder above, someone else's share, a family folder; `ImageEditing.ownAudience` walks to the drive's top folder, and a walk that stops short, at a folder the answer doesn't have or past 256, is possibly shared, naming "People who can open this folder") asks when the save removes the details while one of those still shows the place (`Shown.location`) (Save as a new file, Replace and delete the original, Cancel); anything else is a version in the text editor's `SaveSession`. A new file the editor writes from then on only when it landed in the editor's folder (`Destination.holds`); one that didn't isn't counted as saved, so the next save asks again. `ImageSave` (data/editor/ImageEditing.kt): `version`, `newFile` (signed as the source and as the row its name comes from, `ImageEditing.copyName` into `copySources(named =)`; one that lands after the editor went is removed by the run's cancel) and `replaceAndPurge` (after the confirmation: the version, then every non-current version deleted through `Vault.discardVersion` (its family write gate, `familyTarget`, before each) with `whileCurrent` naming the version just saved, so the server refuses a delete in its own transaction (409 `stale`, `VersionMovedOn`) once someone else's version is current, and the purge stops there. The Versions screen sends no `whileCurrent`. A stale replacement offers Save as a copy and Open theirs, never Save on top. `ImageEdit.decide` is the only way from an edit to a save or its question, Save on top's included: while the answer is awaited (`deciding`, part of `busy`) the list is held, and every close goes through `requestClose`, which lets go of it first. While a question or its confirmation is open the list is held (`EditList.hold`: no change, Undo or Redo), and the save renders the list the question described. A Replace and delete that saved but left earlier versions shows "Saved. An earlier version couldn’t be deleted: delete it from Versions." in an alert with OK, and a close (one asked for during the save too) waits for it (`ImageClose.step`).
- Replace and delete is offered where an earlier version may be deleted here (`imageSharingIn`: `FolderCapabilities.change`, a writable family folder included); elsewhere the question has Save as a new file and Cancel. Not yet: pinch to zoom; the purge lists the file's versions again before each delete; a lossless WebP whose VP8L chunk sits past 1 MiB of metadata saves lossy.
- Tests: `ImageMarkingTest` on the JVM (what a finger does to the list, what is typed and kept), `ui/ColourPickerTest` (colours to the picker's knobs and back), `ImageEditingTest` on the JVM (the save decision, the question's shared rows, the fixture's names, kinds, animation, Replace and delete against a stand-in that keeps versions and refuses a stale delete, stopped saves), `ui/viewers/ImageSharingTest` (where Replace and delete is offered), `foreign/ImageEditSaveTest` (the whole session over FakeDrive: a folder moved elsewhere, a close or an end while the server is asked, Save on top asking again), `FamilyCopyVersionsTest` (`whileCurrent` through the vault in a family folder) and `ImageEditDeviceTest` on a device (every `pixels` case of e2e/fixtures/images/edit/edit.json, a mark past a flip and the layers round one, photo.jpg and photo.heic keep only Display P3 when asked, every `details.json` photo keeps exactly its EXIF and no earlier picture, quadrants.jpg baked upright), and `ImageGestureDeviceTest` (`markGestures`: a gesture the screen is taken from, which Compose ends with every finger up and already consumed, leaves nothing): `ANDROID_SERIAL=<serial> ./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.hushos.app.ImageEditDeviceTest`. The device tests read `e2e/fixtures/images` as their assets (`convert/…`, `edit/…`).

### Sign-up in the app

- "Create an account" on the sign-in screen runs the web's /register in the app (`ui/account/SignupScreen.kt`, `DriveViewModel.SignupFlow`):
    1. email and the terms;
    2. the emailed link (`/register/complete#verify=`, `AppLink.Register`, in the manifest's path filters and the web's app-links paths);
    3. name and password (`SignupRules`, the web's lengths in UTF-16 units);
    4. `Auth.register`: OPAQUE in the core, every key made by `account_create` (the account key never leaves Rust), `POST /api/auth/register/finish`;
    5. a normal sign-in.
- `SignupRules` is the only password check: the server never sees the password.
- No plans, prices or codes on the way.
- A file picker's sign-in screen sends sign-up to the app's own screen (`MainActivity.SIGN_UP`), where the link opens.
- The words come before Drive.
    - `RecoveryWords.begun(userId)` is set once the account exists, before any session.
    - `HushOSApp` shows the kit (`PhraseScreen(firstKit = true)`, read back from the account) whenever the signed-in account is the marker's.
    - It does so until the three-word check confirms it, or the server says it was confirmed elsewhere (`WordsWaiting`).
    - A recovery's new words use the same marker, so an app stopped on them shows them again too.
- A sign-up link opened while signed in is not used: a notice says to sign out first, and the link stays good.

## Data and sync

### Mirror and catalogue

- `data/drive/Mirror.kt` (SQLiteOpenHelper: nodes, cursors, thumbnails) and `data/drive/Catalogue.kt` mirror the web.
    - Pull the whole feed once, open rows parents first, then `sync()` pulls only changes.
    - Rows open in batches through the core's `openBatch` (`data/vault/Batch.kt`, `Vault.openAll`; docs/fast-open-design.md, rules 4 and 6), as `open` would one at a time: the batch only opens, and the vault plans and files each batch under its lock. Early opens (a folder on screen, Recent's rows) use every core; the build and syncs use two threads at background priority (`OpenThreads`). A batch is planned again after it opened and opened again under the lock when what the vault holds changed meanwhile. A row the vault holds newer than the feed's copy (a listing's, a write's) is kept, never filed over (nor at the build's handoff, which reopens only early copies older than the build's), what is under it opens under its key, and it is indexed under its own parent. Each batch holds `Vault.openTurn` from its plan to its filing, and a rotation (`Vault.rotate`) holds `syncLock` then `openTurn` from its first staged key to its last commit, so no key changes under a batch but with a newer row (a listing's, a write's); a sync waits for a rotation. Lock order: `syncLock`, `earlyLock`, `openTurn`, the vault's own, `familyCopiesLock`. What doesn't open is filed as unread in the same pass under the lock. Re-planning and filing hold `familyCopiesLock` too, so a write's answer (`adopt`) never lands between them. Family rows and another account's never batch, and a batch the core refuses whole opens row by row. The handoff indexes each row where the row held now is, so one moved after its batch was filed (a listing's, a write's) is listed in its new folder; it reads the parents and puts the index in place under `openTurn`, the vault's lock and `familyCopiesLock` (what `open`, a batch and a write's `adopt` commit under), so no row's change lands between the two. `earlyLock` is fair, and Recent's early rows open in parts of `RECENT_PART`, each its own turn of it: a folder opened meanwhile opens between two parts, never after all of them. Tests: `DeviceFirstTest` (`aBatchIsNotFiledUnderAKeyReplacedWhileItOpened`, `aNewerRowListedWhileABuildBatchOpensIsKept`, `theHandoffKeepsARowNewerThanTheBuilds`, `theHandoffIndexesARowMovedDuringTheBuildWhereItIsNow`, `aMoveLandingDuringTheHandoffIsIndexedWhereItLands`, `aRotationWhileABatchOpensKeepsItsKey`, `anOlderRowListedWhileABatchOpensGivesWayToTheBatchs`, `aFolderOpenedWhileRecentOpensDoesNotWaitForIt`, through `Vault.whileBatchOpens` and `beforeHandoff`).
- What a write's preflight sync files (`requireAtHead`) is owed to the screens (`owedTouched`): every `sync` names it until the view model says it has redrawn it (`owedNow` taken before the sync, `redrawn` after the redraw, which takes off only the entries it saw), so the screens hear of every change the feed brought, whoever pulled it, and a redraw cancelled with its screen loses nothing. Only what was redrawn is taken off: `redraw` says which folders' listings failed (not one the server said is gone) and whether Recent did, and a change in such a folder, or any when Recent failed, stays owed. Tests: `aWritesPreflightLeavesItsChangesForTheNextSync`, `aPreflightsChangesStayOwedUntilRedrawn`, `DriveViewModelTest.aChangeWhoseRedrawFailedStaysOwed`.
- Nothing of an account is written to the phone after it leaves. Each `Vault` holds a mirror handle made with the account generation its session snapshot was read under (`Shared.Session.generation`, the upload ledger's `Reservations.generation`, which every wipe moves before it clears the mirror; `Mirror.forAccount`). The generation is taken before the session's preferences are read, and the read made again if a wipe moved it meanwhile (`Shared.session`). A snapshot read before a wipe opens no vault (`Vault.of` answers null, the constructor throws `NotAuthenticated`), so a request that waited through a sign-out writes nothing; a start whose snapshot is refused reads the session again before it shows anything (`DriveViewModel.signedIn` answers false). Every mirror write (feed pages, cursors, refill state, documents, thumbnails, purged folders) goes through `Mirror.write`, which checks that generation inside its own transaction on the connection the wipe's clear also takes; a write after the wipe throws `NotAuthenticated`, so a build or sync under way at a sign-out stops. The parent index (`files-parents.json`) is written under the same generation (`Reservations.whileAccount`). A whole clear also drops `resets`, which names the workspace. Never write `mirror.db` past `Mirror.write`. Tests: `aWorkspaceAnsweredAfterASignOutIsNotKept`, `aBuildAcrossASignOutLeavesNothingOfTheAccount`, `aSessionReadBeforeAWipeOpensNoVault`, `aSessionReadAcrossAWipeIsReadAgain`, `DriveViewModelTest.aSnapshotTheAccountWasWipedAfterIsReadAgain`.
- `listChildren`, `recents`, `trash` and `thumbnail` answer from the catalogue first.
- `NodeView.rawJson` keeps the row as served, for the mirror.
- The view model builds the catalogue after `loadRoot()` and syncs before every refresh.
- Family folders are in search and Home's Recent through `data/drive/AreaIndex.kt`, one index per family folder:
    - built from the folder's whole change feed, every row opened through the family's ledger (`Vault.open`), after the own catalogue is ready and the families pass ran (`DriveViewModel.indexFamilies`), and pulled again after every own sync;
    - in memory only: the mirror keeps one workspace (a build clears any other);
    - a row that doesn't open yet (its folder not held) waits in `pending` and is tried again, parents first, with every pull; one that opens counts as a change on a feed that brought nothing, and a row already shown whose newer copy waits is left out until it opens;
    - a `resync` rebuilds it, and a row the old index held that the whole feed no longer names (changed at or before its cursor) is marked gone;
    - search leaves an indexed folder's cached listings out (`searchableRows`' `indexed`), and `FamiliesModel.rejudge` judges Recent's rows and Search's hits (`showing`) again too;
    - only the openable folders of families accepted now, or still shown after no answer (`FamiliesModel.indexable`);
    - an index stands only while its folder's invalidation count is the one it was built under (a removal, fork or refusal moves it) and the session is open;
    - Recent collapses own and family rows together (`catalogueRecents(families = true)`); the Files app's Recent stays personal;
    - a hit says where it is (`placeLine`: family › family folder › folders below); a family folder opened from Recent is Home's `folder:<id>:<workspace>`, found by its workspace only.
    - the pass runs through the family session gate (`FamiliesModel.index`): a pass of an ended session drops its answer and its 401;
    - a family's clear takes its rows out of `recents` and `latest` in the same update, and every Recent read publishes through `stillShown`, so a read begun before the clear never puts them back.
    - Tests: `AreaIndexTest`, `FamiliesModelRacesTest` (marks, removal), `FamiliesModelSessionTest` (ended session's 401).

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

### Provider rules

- Moves answer with the moved document's id. DocumentsContract reads null as a failure.
- A rename's, move's or restore's answer has no current version (as the server answers). The row keeps the version it held.
- Another app's write starts from the current version when its mode keeps the contents (`WriteModes`).
    - "wa" and "rw" keep it; "w", "wt" and "rwt" truncate.
    - This holds on the personal path and in family folders.
- A client reading on its main thread gets `NetworkOnMainThreadException` from the provider (StrictMode travels over binder), personal files too.
- Families in Files and other apps' saves have their own sections: [Families in the Files app](#families-in-the-files-app) and [Saves from other apps](#saves-from-other-apps-write-backs).

## Sharing, links, reports and rotation

- `data/drive/Links.kt`: owner link views, `PublicApi` without a cookie, `LinkVault` for a visitor, `Reports`.
- `data/trust/Contacts.kt`: pins, owned shares, shared-by-me rows, and the matching `Vault` functions.
- `Auth.rotateKeys` and `Auth.recoveryKey`.
- The UI lives in `ui/sharing/LinksUi.kt`: share sheet with People and Links, link browser, report dialog, contacts sheet, phrase grid.
- Shared folders open through `BrowseScreen(start = root)`.
    - So they get search, select, the paste bar and the add button, in the granter's workspace.
    - While a key change runs in a shared folder, the share carries its key from before (`prevShareEnvelope`, same granter, same checks) and a re-keyed folder below its own (`NodeView.previousKey`): both are kept in `NodeCache.previousKey` by epoch, and what the change hasn't reached opens under them. One that doesn't open costs only what is still under it: those items are left out of the listing until the change reaches them. They go once the server stops serving them. Tests: `VaultAttributesTest`.
    - A share naming this account's own workspace is refused in any letters, before either key is kept: `NodeCache` keys everything by the lowercase workspace id, and `checkShare` compares the same way.
    - Pasting a copy across drives re-uploads (`copyAcross`). A cut never moves into or out of a share across drives (`Vault.mayMove`, `SHARE_MOVE_REFUSED`): the server refuses `moveOf` there, so Copy is the route.

### Rotation on revoke

- Revoking a share rotates the subtree (`data/vault/Rotation.kt`, the same protocol as the web).
- Never send a node beside its parent in one batch (`deferChildren`).
    - Why: the server judges each node on its own. Another device can win the parent while this one wins the child, sealed under a key nobody kept.
- A batch goes in parts of at most 4 MiB, each node whole (`rotationParts`), in both walks. Each part is settled as it lands.
    - Test: `RotationPartsTest`.
- A parent another device re-keyed is read from the server (`adoptServedKey`) before its children are wrapped under it.
- Test: `RotationRaceTest`. FakeDrive judges each node; `rekeyedElsewhere` and `beforeRotationSend` stand in for the other device.

## Identity and trust

### Post-quantum identities

Design: `docs/identity-pq-design.md`.

- `data/account/OwnIdentity.kt`: `openOwnIdentity` opens the identity and upgrades a version 1 one before anything is signed.
    - The upgrade is `identity_upgrade`, `POST /api/auth/identity/upgrade`. A 409 adopts the identity another device stored.
    - `Vault.identityKeys()` goes through it, and `loadRoot` calls it first.
- `SettingsMark` keeps the settings sequence, whether a version 2 settings document was seen, and `(keyVersion, identityVersion)`.
    - It refuses the version 1 form once version 2 was seen.
- The rollback marks are one record per account in `noBackupFilesDir/marks/<slot>.json`.
    - Sealed by the core under a key from the settings key (`rollbackMarksUpdate`, the web's format).
    - `Vault.marksKey` finds the key: the envelope kept beside them, then the vault's key, then the server's (made only to keep a first mark).
    - A record that does not open is `MarksUnreadable`; a mark that can't be kept is `MarksUnsaved`. Either fails the step.
- `AccountStore.wipe` (sign-out, deletion, removal) deletes the marks.
    - It also deletes the plaintext `settings-seen.json` earlier versions kept across sign-outs. The first read folds it in and removes it.
- Own words are `identity_fingerprint_of_keys` over the four opened keys.
- `OpenedIdentities` (in `OwnIdentity.kt`) keeps the opened identity and the history for `Vault`.
    - Opened under its lock; `forget` waits for an open under way.
    - A history read is kept only while the identity it was read beside is still the one in use.
    - `OpenedIdentitiesTest` holds the fake server's reply to prove both.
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
- Shares are suite 4 (`SHARE_SUITE`).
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
- Tests: `ContactGuardTest`, `ContactTrustTest` (FakeDrive serves lookups, successions, `startOverGrace`, settings edits and a lost save answer), `SettingsTest`.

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
    - The panel rebuilds rows only for its own account's jobs, under the same lock.
- Every write a job makes after a blocking call goes through `forItsAccount`, under the lock the wipe moves the generation in.
    - That covers its failed row, its notification, its `LandedJobs` mark, its waits and its landed row.
    - So nothing of an account that signed out reaches the next one.
- Every download (`Vault.download` → `Resumable.download`'s `guard`) writes only under the wipe's lock for the vault's account, after the copies lock.
    - A wipe that comes before the vault closes stops them.
- Sign-out closes the vault off the main thread, still before the wipe.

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
- A Retry's new job holds the failed one's records and landed row as they are; nothing is moved.
    - So a process dying anywhere in a Retry leaves only the row to retry again.
    - Two jobs of one key never reserve over each other.
- A row rebuilt from a failed WorkManager job (`FailedTransfer.fromWork`) keeps its family, folder workspace and ledger key.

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
- `AccountStore.wipe` calls `ToolRuns.shared.cancelAll()` and `ToolRuns.budget.clear()`: nothing runs past a sign-out, and the budget starts empty. A run holds one cancellation from before it is announced until its thread ends, so a sign-out reaches it waiting, being let in or running.
- The watchdog's clock is injectable (`clock =`); tests use one that moves a second per read. The watchdogs and the connection cut-offs run on timer threads of the harness's own (`Timers.watchdogs`, `Timers.cutoffs`), never a shared dispatcher, and never one behind the other.
- Tests that implement one of the core's foreign traits (`ObjectSource`, `ToolClock`, and any added later) go in the test package `com.hushos.app.foreign`, which runs in a JVM of its own (`:app:testDebugForeignTraits`; `testDebugUnitTest` runs it after the rest). UniFFI keeps one callback table per process, set by whichever class loader loaded the bindings last, and Robolectric loads them again in its sandbox, so in the shared JVM a callback can reach the other loader's objects: garbled answers, a watchdog that never fires. A test elsewhere that implements a foreign trait passes alone and fails in the full run.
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
    - `ImageClean.grant` decides by when the request goes out (`onSend`, past every gate in `DriveApi.write`): before it, a stop or a failure takes the copy away; after it, only the outcome counts (made, refused outright, or no definite answer: kept and said, `unsureWords`). `seeThrough` runs it in the view model's scope, so closing the sheet never loses the outcome of a request already out; `DriveViewModel.granting` says it as a notice then.
    - Closing the sheet cancels the clean and the run while nothing is published.
    - Whether this person may still share is asked of the family afresh before anything is read, made, replaced or deleted (`Vault.requireShareableNow`, first in `ImageClean.make`), and again before a replacement's earlier versions are deleted: refused then, the cleaned version stays and nothing is deleted or shared.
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
- Previews come from memory only, decoded off the main thread: images through `ImageDecoder` (at most 4096 px a side), text in blocks of at most 200 lines and 16,384 characters (`textBlocks`), Markdown through `MarkdownBlockView`, PDF through `PdfRenderer` over an anonymous memory file (`Os.memfd_create`, Android 11 and later only), its pages drawn on a thread of their own. Other kinds say "This kind of file has no preview yet." and offer Download; an item HushOS can't open offers the archive itself through Send a copy. The large-file card's numbers are the core's `zipEntryPreviewLimits(kind, totalMem)`.
- Download streams through an `EntrySink` into the file the person picks (`CreateDocument`, named by the core's `saveName`), through `SaveDestination` and a locked `SaveStream`: opened `"wt"` at its first piece, and once closed (a cancel, the watchdog, the end) it opens and writes nothing more, whatever the call's thread still does.
    - A failed or stopped download deletes the file only when it wrote to it (a file it replaced is gone by then, and a part is never left under its name). One refused before its first piece (a wrong password, a stop) leaves the document alone, even an empty one the Save dialog may have made: the dialog can hand back an existing document the person chose to overwrite, which can't be told apart, and a stray empty file is the lesser harm.
    - A provider that fails as it commits (`close`) fails the download as `ArchiveException.Failed` in `NOT_SAVED`'s words.
    - The cleanup runs under `NonCancellable`: a stop, Back, a family let-go or a sign-out still deletes what the download made (`aDownloadStoppedMidStreamLeavesNoFileBehind`, `aReplacedFileStaysWhenNothingWasWrittenAndGoesWhenAPartWas`).
    - A picked file no download will fill (the process went while the dialog was up) is left as the dialog gave it.
    - Over 4 GiB at more than 200:1 (`zipEntryAsksFirst`) asks first.
- The breadcrumb shows only inside a folder or an open item: at the top the bar names the archive.
- The core's close is `closeArchive()`: a method named `close` would clash with Kotlin's `AutoCloseable.close()` in the bindings.
- A family's file is held to its folder's invalidation count as it was when the open began (its `ArchiveScope`): every call asks before it starts and before it hands anything back, a download before each piece (under the lock, with the write), and the archive closes with the family's words (`FamilyFailure`). `FamiliesModel.clear` also closes the family's open zip at once (`FamilyHost.closeArchiveIn`), stopping its downloads.
- A sibling is registered before the core makes it, under `NonCancellable`: a cancel while it is made can't drop a session unclosed.
- Tests: `ArchiveTreeTest` (folders, a million of them, numbers, words), `ui/ArchiveTextBlocksTest`, `foreign/ArchiveSessionsTest` (a sealed `aes.zip`/`basic.zip` from e2e/fixtures/archives through `StoreSource`, kept copies through `LocalSource`, a family let go of mid-download).

### Tools on a device

The unit tests use the host JVM's networking. `src/androidTest/.../ToolCutoffTest.kt` runs the cut-offs on Android's own: a run's end cutting off a trickling range and a trickling address request, and a padding drain's deadline cutting off a trickling range. CI runs no instrumented tests; run it by hand after changing `RangeCall`, `Cutoff`, `PaddingDrains` or `DriveApi.range`/`versionUrl`.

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
    - its family is revoked, or the account signs out.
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
    - A family save of this kind: see [Families in the Files app](#families-in-the-files-app).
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

Plan: `docs/groups-mobile-plan.md` ("Android 1 to 6"). The Android code is the twin of the iOS families work (iOS 1, iOS 3 as #243 rewrote it, and #244's removal handling) and follows the web where iOS has no counterpart.

### Group routes

- `data/families/GroupsApi.kt` reads routes 2, 3, 5, 6, 14, 15, 23 and 25, and sends the managing routes (see [Managing members](#managing-members-invite-and-let-them-in)).
- `GroupsApiError`: status 0 is no answer. Only a 404 `not-member` wipes.
- Every group request (`call` and `raw`) carries `HushOS-Group-Write: 3` (`GROUP_WRITE`), the web's family-write number: the server refuses an admission whose signed invitation gives roles from an older client with 426 `unsupported`, said as "Update HushOS to do this." (`callWords`). Test: `FamilyManageTest.anUnknownOutcomeResendsTheSameBytes`.
- `sendCall` answers a `CallAnswer` (status 0 is no answer) and never throws for a refusal.

### Sync and records

- `data/families/FamilySync.kt` (`Vault.families`, one per vault) is the web's `sync.ts` + `pins.ts` over the core's `AreaLedger` (`Vault.areaLedger`). A sync:
    1. hands settings to the ledger first (`useForFamilies`, `use_settings_envelope`);
    2. calls `accept_served` with the device record;
    3. stores the guard the acceptance hands back, before the record (`FamilyRecords`, `noBackupFilesDir/groups/<user>_<group>.json`, never over a later roster version);
    4. opens route 25's folders with `open_family_area` and lists them through the ledger;
    5. settles the settings pin by compare-and-set (`saveGroupPin`, with the `familyChecks` marker and `before` records in the same save, `FamilySettings.kt`).
- One family at a time (`exclusive`, a `ReentrantLock` per family).
- The core takes user ids lowercase (`Vault.familyUserId`). The web fixture's account id is uppercase, so tests depend on it.

### The family guard

- `data/families/FamilyGuard.kt`: `noBackupFilesDir/guard/<slot>.families.json`.
    - Sealed with `contact_guard_seal` kind `families` under the settings key, its envelope beside it.
    - Written under the contact guard's lock and generation.
    - Merged with `merge_pin` and never lowered.
    - Deleted with the contact guard on every wipe.
- Only a confirmed `NoSuchFileException` reads as absent (`GuardFile.read`, also used by the contact guard). Any other read error is `GuardUnreadable`.
- A not-member wipe goes through `forget_group` two-phase (`forgetInCore`) and keeps the guard.
- The write barrier (`familyGuardOwed`) goes up before `accept_served`/`accept_joining`. It comes down only once the guard is stored.
    - `refuseFamilyWrite` (every write's entry), `sendingIntoFamily` (before each send) and `requireGuardKept` check it.
- A guard is owed per acceptance (`GuardDebt` in the session's `guardDebts`).
    - Shared by every vault of the session, whose syncs and turns are separate.
    - An acceptance discharges only its own debt.
    - One whose guard couldn't be stored stays owed, holding the barrier, until a stored guard covers its pin (`mergePin` behind, or merged without moving ahead), or its own vault's core lets the family go.

### Family sessions

- A session's family state lives in `FamilySessions`: proven folders, holds, owed guards, invalidations, purges, and its end.
- It is shared by every Vault of the session in the process: the app's, the Files app provider's, and each job's `jobVault`.
- It is seeded from the device records' folders (`seedFamilyAreas`).
- Closing a vault ends it for all; the next vault starts a fresh one.

### Family workspaces and what shares left

- Nodes of a family workspace open only through `open_listed_node` (`Vault.open`), and are served only when the ledger opened them (`NodeCache.viaLedger`).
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

### Joining and checking

- Joining (`data/families/FamilyJoin.kt`): `join_first_use`, the v4 joins record, `accept_joining`, then guard, record, folders and pin.
    - A relaunch finishes from the joins record.
    - A join that lands schedules the family work at once (`FamiliesModel.joined`).
- `/join#invite=` parses as an `AppLink.Join`.
    - It reaches the app both as `hushos://join` and through the verified https filter's `/join` path.
    - `LinkFilterTest`: the manifest hands it to `LinkActivity`, and nothing the app can't do (such as `/join/other` or billing) leaves the browser.
- `data/families/FamilyCheck.kt`:
    - `memberStandings`: one guarded read (`guardedStandings`);
    - `checkCode`: the sync's outcome handed back;
    - `checkMatch`: `pair_match`, with the check record and a verified pin committed as any trust act.

### Writes in family folders

- Family folders allow a new folder, an upload, a rename, a move within the folder, a move to or from one's own files, a copy within the folder (`Vault.copy`: keys from the ledger, each record signed as `FamilySync.prior` judges it), Move to Trash and its Undo, Restore and Delete forever from the Trash, a new version (an upload's Replace), and an earlier version restored or deleted.
- A move between one's own files and a family folder, either way, is `Vault.moveAcross` (the web's `lib/drive/move-across.ts`):
    - each file is downloaded at the version read and uploaded under the destination's keys with `moveOf` on begin (`MoveOf`, signed as a copy by `movePrior`);
    - the server deletes the source in the transaction that completes the upload. Nothing goes to the Trash; a source that changed fails `stale` and stays (`movedMeanwhile`);
    - a folder is made at the destination (`createFolder(moving = true)`), its files moved one by one, and the source folder goes to the Trash once the server lists only folders in it. Never purged.
- Each Vault write runs in `writing {}` (`writingSuspend` for the batches).
- It decides at its entry, per workspace, whether it writes as a family's (`familyTarget`). `WriteIntent` records it. A family write needs:
    - the folder proven by route 25;
    - held by this vault's ledger;
    - the guard kept;
    - the core's `require_writable`.
- Family writes take keys from the ledger only:
    - `new_node_key` (dropped with `forget_node_key` when the server refuses);
    - `writable_node_key` at the epoch opened (`writableKey`);
    - `rewrap_node` for a move.
- A record signed again (a rename's, a replacement's name) takes its form from `FamilySync.prior`.
    - That is the core's `copy_form` over the guard-filtered pins (`trustAndPins`, never the raw settings pins).
    - It is asked of the sync that registered itself as the vault's `familyJudge`.
- A write's answer is kept as the ledger's row (`viaLedger`).
- What family folders don't offer is refused by `refuseFamilyWrite` (`FamilyUnavailable`, iOS's words):
    - reports;
    - copies in or out (a move in or out is `moveAcross`; a copy stays within its family folder), a walk;
    - a restore under the account's top folder. One whose folder is in the Trash too goes under its family folder's own (`Vault.restore`'s `top`, listed afresh, its key wrapped by the ledger).
- Keeping has its own check, `keptFor`: see [Kept files of family folders](#kept-files-of-family-folders).
- `Vault.purge` deletes exactly the row given, in its own workspace: a family's or this account's, never a share's.

### The final write gate

- Every write's last word is `DriveApi.beforeWrite` → `Vault.finalWriteGate`, right before it is sent and under `FamilyCopies.LOCK`.
- It refuses:
    - a closed session;
    - a workspace held by a family whose guard is owed;
    - a family folder the write didn't decide at its entry to write as the family's (begun on a share's or this account's path);
    - a write whose folder was let go of since it began.
- A family write passes `familyTarget` again. Only reports and upload aborts skip it.

### Family uploads

- Uploads into family folders go on the transfer queue (`TransferQueue.upload` with its `Family`, tagged `family:<group>`) and finish after the app closes.
- The job's own vault accepts the family itself on every run (`FamilyUploads`).
    - Through `Vault.jobFamilies`: a `FamilySync` that never sweeps family copies.
    - It lists the folder through its ledger, then uploads through the same write path.
- A family route 2 no longer lists, with no not-member come back, is asked about directly (`FamilySync.notMember`, route 5).
    - So a process that died between the family's wipe and the end of its uploads, leaving no record, still ends them as a removal.
- Group routes that don't answer, and a 408, 429 or 5xx inside the family's sync (`FamilySync.Failed.transient`), make the run the network's.
- A completion refused because a key change reached the file or its folder while the parts went up is `KeyChangeConflict` in a family upload.
    - The server answers 409 `conflict` with `data.conflicted` (`packages/db/src/drive.ts` `finishCompleting`); `ApiError.data` keeps it.
    - It is waited out like `rotating`: aborted, the family opened again and the file sealed afresh.
    - For a new version it counts only while the server's `currentVersionId` is still the version replaced. Someone else's newer version stays an ordinary conflict.
- A key change not reached yet is waited out inside the run: the ledger's refusal, the server's 409 `rotating`, or `stale` once waited.
    - A look every 30 s (`FamilyUploads.waitingOutKeyChanges`), for half an hour.
    - Its row says "Finishing a key change…" (`KeyChangeWaits`, kept across runs).
    - The wait is the job's own (`runUpload`'s `waitKey`, the worker's id), never its ledger key's. A Retry starts its half hour afresh, and its row says so.

### Ending a family's uploads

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

### Family screens

- `ui/families/FamiliesModel.kt` (`DriveViewModel.families`):
    - route 2 with `listReconciling`;
    - each family's state and marks;
    - the removal bookkeeping in `FamilyFolders`;
    - the invitation and member-check sheets `Main` draws, so they outlive their screen.
- `ui/families/Families.kt`:
    - the family's row at the top of Files (`FamilyPlaceRow`, over the sort button), and Account's section;
    - `FamilyPage`, one family as two pages (`FamilyPart`) that share its check and its join: its folders, which Files' row opens, and its settings, with members and Verified/Not verified, which the folders' gear and Account's row open. Both show the hard warning;
    - `FamilyRoute`, one saved value in Files (`FilesScreen` in `ui/drive/FilesScreen.kt`: folders, settings, a folder opened) and one in Account (the settings only). A `family:` request (a join) opens the folders in Files, a `letin:` one the settings in Account; a leave goes back to the tab's own page (`onLeft`);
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

### Sharing from family folders

Design: `docs/family-sharing-design.md`. Code: `data/families/FamilyShares.kt`, `ui/families/FamilySharing.kt`.

- `Vault.share` and `Vault.createLink` in a family folder are family writes (`writing {}` + `familyTarget`), keyed by `writableKey`, with a record the core signs (`familyShareRecord`: the grantee's checked keys, or `link:<id>`) sent as `record`. A 409 `family-sharing` is the server's word that the setting doesn't allow this person.
- No personal ledger entry: the record's digest goes on the folder's sealed `family-shares` document instead (`listFamilyShare`): read, opened with `areaLedger.openDocument`, checked (`familySharesCheck`, its mark kept), signed (`familySharesSign`), sealed (`areaLedger.sealDocument`, whose key version goes with the PUT) and PUT over the version read; keys that moved on (409 `key-changed`, or the core's key-change words: `keysMoved`) check the family again (`catchUpFamily`) and try once more, as the tag list does; a 409 reads again and redoes the change over the newer list, three tries (`updateFamilyShares`, `FamilySharesListTest`). A list that didn't take it leaves the share standing and says `FAMILY_UNLISTED`.
- The list's entries are `[recordDigest, addedAt, nodeId, grantee]` (grantee: a user id, or `link:<id>`); the phone reads and writes `FamilyListEntry { digest, nodeId, grantee }`. A share or link made puts its entry on, replacing any entry for the same item and recipient (a role change in one edit). Ending one takes off every entry for that (nodeId, grantee), whatever record the server serves: done when none is on the version written, or at once with no write when the list has none. Both places people end things go through `endGrant`: a 404 `ended` (an earlier end landed, its answer lost) is done; no definite answer (silence, a 5xx) owes the removal before the error is said; any other refusal changes and owes nothing.
- `FamilySharesStore` (`noBackupFilesDir/groups/<user>_<workspace>.shares`, wiped with the family records) keeps the folder's whole mark (its `records` too), removals owed (`Grant.key`: only after a list write genuinely failed or an end got no definite answer, said as `END_UNLISTED`, retried with the next list write or family check by `settleOwedRemovals`: the background pass and a family page's refresh; sharing the pair again drops it), and item key changes this phone started (`node@target`). The mark is moved on (`keepMark`) at every read; the mark `familySharesSign` hands back only once the PUT landed; a walk keeps `FamilyCarry.mark()` once the server took a node it judged. A list whose envelope doesn't open goes to `familyCarry` as ""; when `carry.unreadable()`, every grant it judges ends (the report says `LIST_UNREADABLE_WORDS` for `LIST_UNREADABLE`/`LIST_MISMATCH`), and once the server took such a node the walk writes `familySharesReplace`'s fresh empty list at the served version (`replaceUnreadableList`), keeping its mark only once that PUT lands. A roster call's `carries[].mark` are held with its kept entry (`FamilySharesStore.hold`, `<user>_<outboxId>.marks`) and kept when `sendKept` finishes it landed, dropped on any other end.
- Ending a family share or link re-keys the item (`rekeyFamilyItem`: `POST /drive/nodes/:id/rotation`, then `walkFamilyFolder` from it with the family carry, so its other listed shares are sealed again). The walk lists its top only when it is a folder (held here, else the rotation work's kind). 403 `forbidden` is the folder's top (`Rekey.TOP`), 409 or a run from another node is `BUSY`: both stay due. `FamilySync.rekeyDue` (the background pass) first walks an item key change route 25 names as running and cut short (a manager's device any, a member's one it started), then, on a manager's device, re-keys every item `GET /drive/workspaces/:id/rekeys` names, a top folder by `replaceKeys`. Its maker or a manager may end it (the server's 403 otherwise); the share sheet offers role changes to the maker only, calls this account "Family member" and lists "Everyone in {family}" as "Family".
- Received family shares (`ShareView.family`): the row says `receivedFrom` ("From Maya in Lindqvist family"), and the maker's record is checked (`familyRecordHolds`: the maker trusted as a granter is, then the core's `shareRecordCheckAsGrantee` with this account's identities); "Unverified" only when it fails, in place of the item's own mark.
- The walk (`walkFamilyFolder`) builds `familyCarry` afresh for each batch, at its first node with shares or links, after its page of work is fetched (the first's too), so a share listed mid-walk is carried (the list as served now, the family's rosters from route 5), and sends every node with shares or links through `rotateNodeCarrying`; the carried ones go in `rotated.shares/links/unsealableLinks`. `CarryTally` is the report the family page shows managers. A roster call's gather sends the top folder's shares and links whole with `AreaRotation.familyShares`, and `family-shares` is among the documents it carries.
- Every batch is judged by this device's mark as the walk began (`startMark`): one that moved with each batch would let a list read twice pass what its first reading refused (a departed maker's ended share). The list read must still follow the newest mark kept, read before it (`familySharesCheck` in `familyCarryFor`); a refusal (older, unlinked, a gap by someone who left) is `WalkStopped`, with nothing ended. An unreadable list takes the replacement path instead, written once per walk over the newest mark; the marks go on being kept after it.
- Shares outlive their maker only where the walking device saw them listed while the maker was in the family, so this phone reads each writable folder's list (`FamilySync.seeFamilyShares`, a folder that can't be read skipped):
    - In a removal, after the hold and any running walk and before the folders are gathered (`removeInTurn`, again for every rebuild). Whoever has left unmarked is marked left first; the hold is placed right before the read, and again with another read when it took long enough for the hold to lapse (`HOLD_LASTS`).
    - At each family check, on every member's phone (`FamiliesModel.refreshFamily`, the end of `runDue`, `FamilyWalkWork`).
    - In two steps: every list is read with no mark kept, then the family is asked again, and the marks are kept only when it stood as the view handed in has it both times (`standing`: the server's head at that view's member list, nobody in `due.markLeft`, everyone active on it served as active) and the list was checked at that member list. While someone has left unmarked, what is listed for them would pass as made while they were in; one marked left or let back in during the read is told only by the head.
    - A removal whose family changed under the read (`Looked.CHANGED`) goes round again from a fresh sync. A mark that can't be written costs that folder's alone (`keepLists`).
- The mark only moves forward, and only one read counts a list as seen:
    - `FamilySharesStore.keepSeen` (from `seeFamilyShares` alone) keeps the list's records whole.
    - `FamilySharesStore.keepMark` (an edit's check and signed list, a walk's batch, the empty replacement, a roster call's held marks) moves the version and digest; its records are those already held that are still on the list, or its own when none are held (`movedMark`). Never pass a read of the list to `keepSeen` elsewhere: it may have been read while someone who left was still on the member list.
    - Both merge into what is stored (`mergeMarks`, the web's; on a tie the later records win), under `FamilyCopies.LOCK`.
- A vault uses its own `Vault.familyShares`, never `FamilySharesStore.of`: it is bound to the session it was made in (the wipe's generation, and the vault not closed), checked under the wipe's lock, so a late answer writes nothing into the wiped store or the same account's next session.
- Ending a share made again since (409 `conflict`, `SharedAgain`) is a refusal in the server's words: the list stays and nothing is owed. In My files the ledger entry leaves before the DELETE and is put back when the server refuses outright (`endMine`); ended already or no answer, it stays out.
- Tests: `FamilySharingTest` (setting, managers' list and End, record and list, re-keys, the recipient's check), `FamilySharesListTest`.
- The setting: `FamilySync.setSharing` stages the core's `policiesBody` through `stageCall` (route 7), managers only (refused before staging otherwise); a list with `unknownPolicies` is never changed. Narrowing asks first (`FamiliesModel.askSharing`).
- Shared outside the family (managers): `GET /api/groups/:id/shares` (`outsideShares`, rows outside the family's proven folders dropped), names through the ledger (`familyItemNamed`), End by `DELETE /drive/shares/:id` or `/drive/links/:id` (`endOutside`).
- Info's Who can open for a family item (`familyWhoCanOpen` over `DriveViewModel.familyGrants`): "Everyone in {family}", each person once by the nearest grant ("Ana Ruiz, through “Taxes”" for a folder above), and "Anyone with the link" only while a link that hasn't ended reaches it.
- Info says who only when everyone is known (`familyPath`, up to 64 steps up: the top is depth 0, so 65 places; never one twice; a place's shares and links each read on their own, and the walk goes on past a failed one; `familyWho`): a read that failed, or a folder above that can't be found, says `WHO_INCOMPLETE` with Try again, never the family alone.
- Rows in a family folder say who as My files' do (`familyRowWho` over `DriveState.familyGrants`): only an item's own people or link. `FamiliesModel.refreshGrants` reads `GET /drive/workspaces/:id/grants` with `refreshAccess` and when the open family folders change; it goes with the family, as `familyTags` does.
- Remove location and camera details works on a family's photos as in My files (`ImageClean` over the save path, which writes as the family):
    - Offered by `cleanIn` (`ui/drive/FolderCapabilities.kt`): writable here and no key change on its way; Replace also where this device may change the file and its versions. Switched on and no longer offered, the sheet refuses the copy, never shares the photo as it is.
    - `Vault.shareableAsFamily` refuses before anyone is looked up and before a copy or a replacement is made.
    - The copy's share or link goes on the version's own route with its own record, and gets its own entry on the folder's list. Made but not listed keeps the copy (`FAMILY_UNLISTED`): once the server made it, nothing after it is thrown.
    - Replace and delete's question names the family first, then everyone outside it on the item and every folder above, whoever shared it, and anyone with a link (an ended one included). Not all of it read: `COULDNT_CHECK_WHO` first, then whom is known.
- `CarryTally` counts a link the core couldn't seal again as ended, never among what is left of those who left (`unsealedFromRemoved`), and only nodes the server applied.
- A share's 409 `member`, `shared-by-other`, `too-many-shares` and a link's `too-many-links` are said in the person's words (`familyShareRefusal`).

### Leaving a family

Follows the web's `family-leave.ts`.

- Leave family (route 20, `GroupsApi.leave`) sits under Leaving on the family page.
- It is disabled with `FamilySync.leaveBlocker`'s reason (the web's `leaveBlocker`):
    - "Make someone else the organizer first."
    - "Let someone else manage the family first."
- A refusal says the web's words (`leaveWords`; the payer's in the server's own).
- `ends-lapsed` names the plans (`FamilyLapsedPlan.endsWhenYouLeave`, the web's `lapsedEndsWords`), and the next press confirms them by id.
- A leave that lands runs the not-member wipe (`removedNow`):
    - keys, device record, rows, opened/family copies, kept files (no notice: the dialog says they go when there are any, `Offline.keepsOf`);
    - the sealed thumbnails `forgetWorkspaces` drops from the mirror;
    - the settings pin and the family guard stay.
- The dialog's state is the model's (`LeaveAsk`: family, request under way, named plans, words; `askLeave`/`confirmLeave`/`dismissLeave`), drawn by `FamilyPage`.
    - So a rotation or a fold redraws it as it was.
    - A second press while a request is under way sends nothing.
- A landed leave sets `leftFamily` and the page moves on.
    - It reads the account's storage and plan again (`FamilyHost.accountChanged`), so Account stops showing the family's pool and plan.
- Test: `FamilyLeaveTest`.

### Kept files of family folders

Keep on this phone as My files has it (the same sheet rows, mark, panel and On this phone list), with the family's own record, keys and end.

- The record (`Offline.Entry`, `Offline.Folder`) carries `family` (group id, and its name for the notice) and `seq`, how far the folder's feed had been read when it was kept. A record without them reads as before.
    - Records are looked up, replaced and removed by family, workspace and node (`Offline.Key`), never by a node's id alone: `via`, failures, list keys, job names (`TransferQueue.keepWork`) and the screens' marks too. A share of a family's kept file is a second record with a copy of its own.
    - A row's key is `Vault.keepKey`: a family's only when that family's ledger opened the row. `Vault.keptCopy(item)` is the row's way to a copy, `Offline.file(entry)` On this phone's.
    - The bytes are under `offline/family/<group>/<workspace>/<node>/<version>/`. Every id in a path is checked to be a UUID where the path is built (`folderOf`, `versionFolder`, `familyFolder`); the server picks them. The file's name is one leaf (`leaf`).
    - A rename moves the copy as it is recorded (`remember`); a copy under its old name is still found (`whole`), so a stop between the two loses nothing.
    - Two keeps of one file may overlap: `remember` replaces nothing for a version whose copy isn't there, nor for one whose `seq` is behind the record's.
- The bytes come through the family's ledger only: `keptFor` wants the folder's area open and the row opened by the ledger, as a preview does.
    - `KeepWorker` opens the family in its own vault first (`FamilyKeeps.run`, `FamilyUploads.open`). No answer and a refused family both end in `Result.retry()`: it waits, with no failed row, and deletes nothing.
    - The folder's invalidation count is taken before that check and carried to the last record (`epochAt`), so a removal another vault finds meanwhile leaves nothing to write back.
    - `download(sweptToo = false)`: the app's allowlist sweep of `opened/family` never stops a keep.
- One rule for deleting while the family stays (`mayJudge`, asked again with the record under the lock in `forgetByFeed`): the family's latest check that ended, in any vault of the session, ended accepted (`FamilySessionState.acceptedCheck`); this reading of the feed (`AreaIndex.check`) was made under that very check; and it reaches at least to the copy's `seq`.
    - Then it is gone by a row in the Trash (its own or a folder's above it), a tombstone, or the server's 404 for a node the whole feed leaves out (`goneByServer`). A row or a folder above it that doesn't open or isn't held says nothing.
    - A check that got no answer, was refused, or never got route 2 takes the standing away, whatever the screens still show (`indexable` goes on listing after no answer; that is for browsing). Nothing is fetched meanwhile either.
    - One family folder route 25 no longer lists takes its copies when that same check ends accepted (`FamilySync.acceptedNow`), never as the folders are read, and without a notice, as a folder deleted in My files does.
- Kept current by the family folder's feed, never by the own catalogue: `DriveViewModel.refreshKeptFamilies` after a pull that changed something, and once a minute on a quiet feed (a fetch that failed changes nothing in it); `Vault.refreshOffline` for loose files, the folder's job for a folder (`familyFolderStale`: a version or a name that differs).
- It goes in the wipe that forgets the family's keys (`FamilySync.wipe`), whichever vault finds the removal. `data/drive/KeptRemovals.kt` is the one journal (`offline/removals.json`, the account's own), for a family and for one folder:
    - Noted before the core forgets the family (taken back when the core keeps it: its guard not stored), whether or not anything is kept yet: a first keep may be on its way. While a note stands, what it covers is listed nowhere and nothing new of it is recorded. A wipe holds its note until the folders' counts moved (`holding`), and no other cleanup finishes it before.
    - A disk that takes no note (a full one) has the bytes moved aside or deleted at once instead; when that fails too, the core keeps the family and the next check tries again.
    - Then the folders' invalidation counts move, and `letGoOfKept` finishes it: the notice, the bytes moved aside (`offline/gone/<note>`) and the records in one step under `FamilyCopies.LOCK`, the bytes deleted outside it, the note last, once they are gone. Every step holds the account's generation and reads the note again, so a late cleanup never takes what was kept after a rejoin.
    - A process that died anywhere in it: the next one's first vault finishes it in the background, without a network (`seedFamilyAreas` runs on the main thread at sign-in).
    - Leave family is noted before its request, so whichever vault hears not-member first says nothing. A refusal clears it, and so does a later accepted check with no leave on its way. That note alone deletes nothing.
    - `TransferQueue.endKeeps` ends this account's jobs of the family only (the `account:` tag, and the generation), found by `kept-family:` and `kept-workspace:`, never an upload's `family:`.
    - A family something is kept from is asked about even with no device record (`listReconciling`, `unsettled`).
- A whole family folder: the row's menu on the family page (`KeepFolderItem`), for every member; Rename and Delete family folder stay a manager's.
- The notice is kept on disk until read (`offline/removed.json`, `Offline.Removed`, `sayRemovedKept`); none when the person left from this phone.
- A refused family's copies still open from On this phone, the viewer and the zip viewer, and may be sent on (`keptStands` admits what is recorded as the family's). Files reads them too (`ProviderFamilies.readCopy`, and `keptRead` when the family can't be opened, only while this phone knows of nothing newer: no save pending or landed, no newer row, and not `Entry.behind`).
- A move between places forgets the copy recorded at the old one (`forgetMovedKept`); what landed is another item.
- Tests: `FamilyKeepsTest`, `KeepRulesTest`, `ProviderFamiliesTest` (`aFileKeptOnThisPhone…`, `aKeptCopyOlderThan…`).

### Walks (key rotation of family folders)

Follows the web's `walks.ts` and runRotation's family case. Code: `data/families/FamilyWalks.kt`.

- Route 25's `rotation` is parsed (`SpaceRotation`, carried on `FamilyArea.rotation`).
- `ownReasonToWalk`: the top folder listed at the run's target under the latest key.
- `FamilySync.walk`: one walk per folder in the process (`FamilyWalkLocks`). A run route 25 no longer names was ended elsewhere.
- `Vault.walkFamilyFolder` runs in `writing {}` with `familyTarget` at entry, and `rotate_node` per node.
- Never send a node beside its parent in one batch (`deferChildren`).
    - Why: the server judges each node on its own, so another device can win the parent while this one wins the child, sealed under a key nobody kept.
    - Children go once the parent's key is confirmed.
- Parents not open at the target are opened by listing them (`openWalkParent`).
    - In or under a trashed folder, they come from the folder's change feed from cursor 0 instead. The children route refuses those, and the trash listing names only folders trashed themselves.
    - The feed is followed to its end with no page bound, and stopped once every row above them, up to one the ledger holds, is in.
- Every send goes through `DriveApi.beforeWrite`'s final gate, after `requireWriteStands`.
- `rotate_commit` only for what the server applied, and `rotate_drop` for the rest.
- The batch holds `FamilyKeyLocks` for the folder from its first fresh key to the last committed or dropped.
    - `Vault.newNodeKey` and a move's re-wrap derive keys only outside it.
    - Why: the core's `wrap_key_for` prefers a pending key, so a write meanwhile could be sealed under a key another device's win makes the server refuse.
- Sent rows are forgotten, to be opened again through the ledger.
- `FamiliesModel.startWalks` walks what an accepted sync finds, with the web's backoff (`walkWait`).
- The family page shows the web's KeyChangeNotice words (`KeyChanges`).
- Test: `FamilyWalksTest`. FakeDrive keeps previous keys, `prevKeyEnvelope` and re-keyed origins; `FamilyFixture.replaceKeys` is Sam's member list re-keying the folder (option A).

### Background family work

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
- A pass answers RETRY for no answer, 408, 429 and 5xx, from route 2 or a family's sync (`FamilySync.transient`, `FamilyState.Failed.transient`).
- Jobs are per session: a tag, unique names, and input carrying `FamilyWalkWork.sessionKey` (a digest of account and token).
    - A pass works and stops only while its vault is open and still the session signed in (`current`).
    - Stops cancel only its own session's jobs; a job of an ended session does nothing.
- The jobs are cancelled on sign-out, account wipe, and once route 2 lists no family and this phone keeps none (`FamilySync.unsettled`).
    - A family it still keeps whose not-member never came (no answer, a wipe that couldn't finish) keeps the check scheduled, and the pass answers RETRY.
- To prove it live, advance the clock past the period.
    - WorkManager re-checks a periodic job's own period, so `cmd jobscheduler run -f -n androidx.work.systemjobscheduler com.hushos.app <id>` alone runs nothing.

### Managing members: invite and Let them in

- Routes used to manage a family:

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

- Invite someone: `FamilySync.invite(summary, email, manages)` (the web's signedInvitation).
    - The id is a fresh lowercase UUID picked here; the family is synced first in its turn (the ledger may hold nothing committed, or not even the account open, before the first sync), then the core's `invitation_sign` signs the statement for it with roles `[members]` (Let them manage the family) or none and its expiry (`expiresAt`: now + 7 days in whole seconds, `INVITATION_SECONDS`, computed once per send; the server refuses one more than 5 minutes off its own and expires the row at that second), and route 11 sends `email`, `roles`, `id`, `statement` and `signature`. `SyncFirst` syncs once more; a non-manager is the core's `NOT_MANAGER`.
- Let them in: `letIn` in `data/families/FamilyManage.kt`.
    - It pins the newcomer first-seen (`firstSeen: "family"`) from route 16's identity, or hands back `Changed` for the account-change notice (`FamilyHost.accountChangedFor`).
    - It sends that person's kept entry first (`sendKept(only =)`). Another person's is `Other` and untouched.
    - It returns `Pending` while the entry stays unanswered. It signs anew only after a definite `stale` or a superseded roster.
    - Then it stages the core's `admit_body` as the web's `stageLocked` does, and sends it, at most three rounds.
- Staging an admission:
    - the family synced first, in the same turn;
    - route 3's head checked against the chain that sync accepted, and synced again if another manager's change landed in between;
    - the person's keys and invitation read afresh from route 16, so a row drawn before their account changed, and this phone's Continue, never stage the old ones;
    - their invitation handed to `admit_body` as an `AdmitInvitation` (`admitInvitation`: route 16's id, statement and signature, the inviter's ML-DSA key from route 6, the address route 16 shows, and `now` from `FamilySync.now` in whole seconds, read in the family's turn right before `admit_body`, after the sync and any key opening: a statement at or past its expiry gives nothing), roles always empty. The core applies the roles the statement gives on the committed chain and, for `members`, seals the family's key to them in the same call (`keySeal`). One that doesn't verify (another family, invitation or address, changed, an inviter who isn't a manager or whose account is gone) admits a plain member, no second question;
    - the group key opened when the core asks.
- The core does not check `expectedRevision` against its chain, so the head check is the only guard.
- The core lets in over a first-seen pin (see `crates/hushos-core/AGENTS.md`).
- Route 16 rows whose served identity or invitation doesn't read whole fail the list. Route 3 without a head refuses staging.
- `letIn(shown =)`: the roles the dialog said. A newly staged admission is read back before the outbox's first write (`stageCall(vet =)`, `stagedRoles`: the body's `roster.statement` through `rosterParse`, the newcomer's entry); other roles than shown are never written (so no stop or resume can send them) and say "What {first}’s invitation gives has changed. Open Let them in again." (`invitationChanged`). What is shown is written against every kept admission for them, held ones too, before anything is asked (`FamilyOutbox.confirm`): whoever sends one later, a resume included, sends it only if its very body gives those roles, and drops it once the server says it never landed (`settleWithheld`); one is signed for what was shown. Drop it and let them in is held to the roles the dialog showed (`WaitingRow.shown`).
- What the invitation gives, for the dialog: `FamilySync.invitedRoles` (the core's `invited_roles` over route 6's inviter key). A statement served that doesn't verify is logged (`Log.w`, `HushOSFamilies`) and gives none; the person is never alarmed.
- Tests: `FamilyManageTest.aSignedInvitationToManageAdmitsAManagerWithTheFamilysKey`, `anInvitationThatDoesntCheckOutAdmitsAPlainMember`, `anInvitationAdmittedAtItsExpiryAdmitsAPlainMember` (`FamilyFixture.phone(now =)` sets the clock), `anAdmissionGivingOtherRolesThanShownIsNeverSent`, `theClockIsReadWhenTheAdmissionIsStaged`.
- A kept admission for keys the account has since replaced is `OtherKeys`: held, never sent. Let them in offers to drop it (`dropKeptAdmission`).
- Let them in that meets `stale` and finds the person off route 16 is a landing only when the synced member list has them active (`admittedNow`).
    - A list read without them says they aren't waiting any more (another manager turned them down).
    - A sync that didn't read says "Couldn't check {family}. Try again."
- Not now deletes every kept admission of the person first, in the family's turn, and only then sends the decline.
    - A lost answer or a failed delete never leaves one to replay.
- Not-member, from the admit route or any read Let them in or the resume makes, goes through `removedNow` (two-phase, published to the screens).

#### Seats and refusal words

- A phone never buys a family place.
    - The server refuses an admission that would need one as 402 `seats`/`full`, decided from `HushOS-Client`, which every resend carries.
    - `callWords` says the web's seats words, `full` as "Every place in {family} is taken.", with no billing link.
- `callWords` says the web's `refusalCopy` for every code route 17 answers (`pool-full`, `in-family` and the rest of `chainAnswer`, the route's 426/429/413).
    - "Reload and try again" is said as "Try again".
    - Only a code-less answer is the generic retry.
    - `pool-full` drops the web's "or move to a bigger plan": billing is read only on phones.

#### Manager screens

- The family page shows Invite someone and Waiting to join to a manager (`FamiliesModel.manages`: own entry with `members`), and Invitations under the members.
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

#### Notices

- One notice is on screen at a time (`DriveState.notice`), kept by `ui/NoticeQueue.kt`.
- Until-read notices wait their turn and come back after a passing one.
    - So the refusals a resume meets (shown until read, one each) are never replaced unread.
- Cleared on every sign-out.
- Tests: `NoticeQueueTest`; `FamilyManageModelTest`'s host shows notices through the same queue.

### Roles and the organizer handover

Follows the web's MemberList.

- A manager's member-row menu adds Let them manage the family / Stop them managing the family.
- For the organizer it adds Make them the organizer.
- Each is confirmed once with the web's RoleConfirm words (`RoleAsk`, `RoleKind`, `FamiliesModel.askRole`/`confirmRole`, `RoleConfirmDialog`), and goes.
- No role waits for a check of their words: the manager rule was dropped 2026-12-01 (`docs/optional-verification.md` 3.6), in the core's `roles_body` too. Check it's {first} stays optional in the member row's menu (`personalCheck`: their own words when their account changed).
    - Tests: `FamilyRolesTest.managingTheFamilyNeedsNoCheckAndSealsTheKeyToThem`, `theHandoverNeedsNoCheckEither`; `FamilyManageModelTest.managingTheFamilyIsConfirmedOnceAndLandsWithoutACheck`.
- `changeRole` (route 18, PATCH, `roles_body`):
    - Grant seals the key to them.
    - Take carries the succession and seals the new key to every manager who stays.
- `handOver`: billing `To` them, then `StepDown`.

#### How a role call runs

- `changeRole` and `handOver` go through `callFor`, which sends that person's kept call first (`sendKept(only = ChainRoute.Member)`).
- Kept calls on that route are told apart by what they do (`RoleOperation`: grant, take, billing to them, step down).
    - The operation is kept in the entry's own file with it (`FamilyOutbox.Kept.operation`), since all four share the route.
- Only the same operation is this call's own. An unanswered one stays the only one.
- Another operation's end is never said as this one's: it goes to `keptEnds`, and this one goes on.
    - Landed or overtaken, a request the member list then already satisfies is done.
- While another operation is unresolved, this one is Waiting.
    - Except the handover's billing step (`waitsKept`): it stays Pending, with its record kept unstaged, so the next open goes on with it.
- A settings read that doesn't answer is Pending only for the caller's own call (its person read from the entry).
- `stale` signs again over the winner. A change that no longer changes anything after a landing or a win is done.
- A sync that got no answer while staging throws (nothing signed, a handover waits) instead of reading as a refusal.
- An ended session's answer to a role change touches nothing of the next session's.
- A role change that doesn't land or fails part way, and a resume that met any handover outcome or failed, read the family again at once.

#### The handover record

- The handover is kept on the device before its first call (`FamilyOutbox.markHandover`, `<user>_<group>.handover`).
    - Marked `staged` once billing's call is kept.
    - Left as it is when the same handover is confirmed again, so a second press never unstages it.
    - So a refused or overtaken billing call is never signed afresh.
- One this attempt made and never staged goes when a read before staging throws.
    - So the next open never hands over a handover the screen said failed.
    - Unless billing's call to them is already kept (`billingKept`: an entry tagged billing-to, about them), which is staged in fact.
- Whatever the marker says, billing's call ending marks the handover staged before its entry goes.
- Its step down refused for good retires the handover.
    - Both stay organizers; Finish handing over to {first} is the person's to press.
- A handover stopped between its two calls is finished by the next resume (`finishHandover`).
    - `handed` is told whatever it came to, pending included, before the record goes or is kept.
    - The family page reads the family again on any outcome.
- One that couldn't be staged yet (a change for them still waiting) goes on from its start once that change ends.
- `deleteGroup` takes the record with the family.

#### Never two organizers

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

#### Testing PATCH

- Unit tests send PATCH through the JVM's HttpURLConnection, which lacks it.
- `FamilyFixture.allowPatch` adds it in the test JVM (`build.gradle.kts` opens java.net for tests only).
- Tests: `FamilyRolesTest`, `FamilyManageModelTest` (the role flow; an overtaken admission said when a later call throws).

### Removing members and deleting family folders

Follows the web's `removal.ts`, `rotations.ts`, `outbox.ts`'s rebuild and `spaces.ts`'s deleteFamilyFolder, over the core's 5b builders. Code: `data/families/FamilyRemoval.kt`.

#### `removeMember` (route 19)

1. The removal preview (`remove-preview`) first. `ends-lapsed` plans are confirmed by id.
2. `demoteFirst` takes `members` from them first (the way out of their hold).
3. The hold (route 27) before anything is read, and again before each walk and each gather.
4. Any walk running in a folder is finished (`walk`).
5. Then `removal_body`.

- A kept removal of them goes first; a second press signs nothing new.
- `left-due` marks the departed left (`markDepartedLeft`, route 7) and removes again.
- `stale` is built over.
- `members-changed` is said as changed.
- Steps (`RemovalStep`) and outcomes (`RemovalEnd`) are the web's.

#### Other calls and due work

- `deleteFolder` (route 30, `area_delete_body`).
- `createFolder` (route 21, `area_create_body`, the web's createFamilyFolder): New family folder. The core names, seals and signs the top folder and grants the key to every active member (their ML-KEM keys from `stageCall`); nothing of the folder's keys crosses the FFI. It goes through the staging gate (an earlier change unanswered is said, never sent in its place) and is built again over another manager's change (`stale`), three times at most.
- `replaceKeys` (route 24) and `markDepartedLeft`, for route 3's due. Route 3's `due` is `GroupDetail.Due`.
- `runDue` runs on a manager's open, after `resumeOutbox`:
    1. `due.markLeft`;
    2. `due.rotations`;
    3. `repairPreviousRoots` (route 28, `previous_root_repair`, from route 25's root).
- Nothing of due work is staged while the outbox still holds an entry (`DueDone.deferred`).
    - Why: a new roster would overtake a kept removal, which the next resume would drop as superseded.
- A removal meeting `left-due` likewise waits (Pending) while another change is kept.

#### Gathering

- `gather` puts route 29's top folder, as a walk maps it (`rotating`), under the next key version. No shares or links are handed on.
- The epoch is drawn after it was read (`Vault.drawFamilyEpoch`, a family write decided at its entry).
- Document kinds come from `folderKinds`, the one answer for staging, rebuilds and rechecks:
    - `tags`;
    - every kind the call's rotation of that folder already carries;
    - any kind a 409 names. A kind once named is never dropped by a later rebuild or recheck.
- Live folders are the committed chain's (`FamilySync.liveAreas`), never route 25's list.
- The rotating builders get `Vault.accountKeyVersion()`, never the identity's.

#### Removal screens

- A manager's member menu ends with Remove from family.
    - Disabled, with the web's removeBlocker words, for the only billing holder.
- `RemoveDialog` is one dialog through confirm, the plan's confirm, the steps and the outcome (held, with Stop managing, then remove; changed; pending; failed).
- A family folder row's menu has Delete family folder (`DeleteFolderDialog`, snackbar `“<name>” is deleted`).
- A manager's Family folders section ends with a New family folder row (`NewFolderDialog`: Name, Create, as Drive's New folder; snackbar `“<name>” is ready. Everyone in <family> can open it.`). The name is trimmed and checked as a new folder's (`typedName`); a refusal stays on the dialog. Once staged (the outbox holds its entry), anything thrown while sending is said as kept (`FolderEnd.Pending`), never offered as a fresh Create; a kept one another manager's change overtakes is said until read (`sayEnd`, `ChainRoute.Areas`). Sign-out clears the dialog (`reset`).
- The left-due notice (`due.markLeft`, names from route 3's members whatever their state) says the phone is finishing it (`dueRunning`), or will at the next check.

### The family outbox

Code: `data/families/FamilyManage.kt`.

#### Files

- `FamilyOutbox`: `noBackupFilesDir/groups/outbox/<user>_<group>_<outboxId>.call`, under `FamilyCopies.LOCK`, wiped with `FamilyRecords.deleteAll`.
- An entry is one file, `<user>_<group>_<outboxId>.call`: a JSON envelope of the core's sealed entry, its recheck marker and its notes.
    - Written beside and moved over in one rename.
    - So no crash leaves a marker or notes describing another version of the call than the one on disk.
    - An older file holding the sealed entry alone reads as that entry, settled, with no notes.
- `<user>_<group>.handover`: the handover record.
- `<user>_<group>.removals`: removal intents.
- `<user>_<group>.unsaid`: words to say about a landed call.
- A wipe takes the family's outbox entries with it (`FamilyOutbox.deleteGroup`, the web's `forgetGroup`).

#### No failure reads as absence

- An outbox folder or entry that can't be read throws `OutboxUnreadable`.
    - Never an empty or partial list, so nothing is signed again or skipped.
- A write or delete that doesn't hold throws `OutboxUnsaved`. Both words live in `GuardWords`.
- Only an entry read whole that the core then can't open (Sealed) is lost, with a notice.
    - That is an entry sealed before a master-key change. It is deleted and said lost in the web's `changes-lost` words.

#### Sending kept entries (`sendKept`)

- Before every attempt, the settings pin is read again (`familyPin`) and the entry opened with `outbox_open`.
- The same bytes are sent each time. `outbox_step` decides:

| Answer                   | What happens                                                      |
| ------------------------ | ----------------------------------------------------------------- |
| No answer, 5xx, 408/429  | Resend up to three times, then kept as `Pending`                  |
| `send-grants`            | Post `grants_body`, then the same bytes                           |
| `grants-due`             | Post every owed grant or none (`sendGrants`), then the same bytes |
| `stale`                  | Drop and sync                                                     |
| Landed, moved or refused | Drop                                                              |
| `wiped`                  | Run the not-member wipe                                           |

- A member whose ML-KEM key route 6 doesn't serve makes `sendGrants` post nothing.
- A call that carried a full 256 grants (the core's cap; more were owed) fills route 3's `due.grants` on route 22 once it lands, and so does a call found landed on reading it back (`fillDueGrants`, best effort; a not-member from routes 3, 6 or 22 lets go of the family as every removal does), and a manager's `runDue` fills them first at each open, as the web's does (`GroupDetail.Due.grants`). Test: `grantsRouteThreeSaysAreOwedAreFilledAtTheNextOpen`.
- Route 22's not-member is a removal.
- A settings read that fails sends nothing.
    - Why: the ledger would judge against the pin it read last, which another device may have replaced.
    - No answer or a server error keeps the entry `Pending`. Anything else is thrown, with the entry kept.
- Syncs inside the outbox are `syncRevised`, so whatever they let go of is published too.
- `sendKept` finishes any recheck marker before it sends.
- The resume is lossless: `sendKept` hands every outcome that drops an entry to `told` before deleting it.
- The staging gate's ends are kept on disk: `sendKept(saysLater = true)` writes what a kept call came to (`KeptEnd`: a refusal, or an admission, role change, removal, folder deletion or new folder another change overtook) to `<user>_<group>.ends` before its entry is deleted, one per outbox id; an entry whose end is kept already (a crash before its delete) is finished with that end before anything is sent (`endOf`), never sent again nor said twice. `FamiliesModel.sayCleared` reads them on every family page (a manager demoted since too) and says each once a session (`saidEnds`, cleared with the session) in `KeptEnd.notice`'s words (the live resume's `sayEnd` uses the same); each stays on disk until its notice is closed (`Notice.read` → `dropKeptEnd`; `NoticeQueue.dismiss(id)` reads only the notice the person closed, and a drop that fails leaves it for the next session). An unreadable file is never replaced, and a family's wipe removes it and its `.next`. iOS: `FamilyRecords.UnsaidEnd`. Tests: `FamilyManageTest.aRetiredAdmissionIsStillSaidAfterTheProcessDies`, `aCallWhoseEndWasRecordedIsNeverSentAgain`, `NoticeQueueTest.aNoticeIsReadOnlyWhenItIsClosed`.
    - The model turns a refusal into an until-read notice there.
    - `told` has the route, so the resume says an overtaken call before its entry goes: an admission in the web's `admission-dropped` words, a role change in the web's `stale` words.
    - A kept removal or deletion another change overtook (`Stale` on resume) is said as a role change's is.

#### Resuming

- `resumeOutbox` sends what a kill or a lock left.
    - The family page runs it before it loads.
    - `FamiliesModel.loadManaged` says each refusal, and re-reads the family after a landing.
- `loadManaged` runs in `familyScope`, never the page's effect. So leaving the page, or a later entry that throws, loses nothing.

#### One kept call per family

- `stageCall` is the one staging entry point of every roster call: admit, roles, the handover, remove, mark-left, key replacement, deletion.
    - `stageAdmit` is `stageCall` with route 16's identity.
    - It syncs first, checks route 3's head, reads ML-KEM keys, and opens the group key when asked.
- It first sends every kept entry of the family. What they come to is queued in `FamilySync.keptEnds` and said by the model.
- It stages nothing while any entry is still unresolved (`Staged.Waiting`).
    - A removal is Pending with its intent kept; anything else is refused with `earlierWaiting`.
    - So a family holds at most one kept call, and `finishHandover` waits too.
- An admission held for other keys (`OtherKeys`) whose person no longer waits on route 16 (per reads that answered) is retired (`retireOrphan`).
    - One in the synced member list retires as landed (quiet).
    - Otherwise as `Stale`, said in the approved "An earlier admission of {first} wasn’t sent; let them in again."
    - One still waiting stays held, dropped from its row (Drop it and let them in).
    - So a held entry nobody can drop never blocks the family.
- Definite answers are never swallowed by a catch:
    - route 16's not-member there is thrown to `notMemberLetsGo` (wiped and published);
    - a sync that let go of the family is `Wiped`;
    - so is not-member in `whoHolds` and in a hold's `members-changed` re-sync;
    - invite, invitations, cancel, pending and Not now let go of the family on not-member (`notMemberWipes`) before throwing it.

#### Paired writes across files

Ordered so a crash between them is safe:

- the intent's link before the entry (an intent with no entry is staged anew);
- the intent's retirement before the entry's deletion (the entry left replays to the same end);
- the unsaid words before the entry's deletion (said once: `takeUnsaid` drops repeats).

#### Rebuilds and rechecks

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

#### Removal intents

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
    - its removal call landed, refused or overtaken;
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
    - a fork, or a family that couldn't be checked;
    - `Staged.Refused(retry)`, a demotion's `RoleEnd.Refused(retry)` or `RoleEnd.Waiting`;
    - a stale mark-left, or kept changing;
    - a thrown failure that is `FamilySync.transient`.
- Any other thrown failure is said as it is and keeps the intent too: the call may be kept already, and the next open tries again.
- `resumeOutbox` continues it once nothing is kept (`continueRemovals`, `continued`). The model reads the family again after any continued end.

#### Removal tests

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
- `FamilyManageTest.aHeldAdmissionWhosePersonWasTurnedDownNoLongerBlocks`.
- The admission tests follow the one-kept-call gate: `anUnresolvedKeptAdmissionHoldsNewCallsBack`, `anotherPersonsKeptRoleChangeGoesFirst`.
    - The two model tests of two kept calls set one aside to build an earlier version's outbox.
- `FamilyFixture` applies 5b calls as the server does: rotation checks, the root re-keyed with its previous key, Maya's grant and self-grant, documents.
- Not tested:
    - the `rotating` rebuild (needs a walk served mid-call);
    - the repair (needs an own previous key from a Drive rotation's commit);
    - shares or links on a family root.
- Managing tests: `FamilyManageTest` (FakeDrive's admit route applies the body over `FamilyFixture`'s chain, or answers as scripted; `FakeDrive.failSettingsReads`; `FakeDrive.another` for a second newcomer) and `ui/FamilyManageModelTest` (refresh, resume notices).

### Families in the Files app

Code: `files/ProviderFamilies.kt`.

#### Roots and document ids

- One root per family, `family:<groupId>`, titled the family's name.
- Document ids: `family:<group>` (its folders) and `family:<group>:<workspace>:<node>`.
- Recent stays personal: no `FLAG_SUPPORTS_RECENTS` on family roots, as the web.
- The provider's vault fills its own ledger with its own `FamilySync(sweeps = false, tellsFiles = false)`, made with the vault under `vaultLock`.
- A root is a family that sync accepted. It holds only the folders route 25 proved and the ledger opened (`FamilyArea.openable`).
- These keep the root they had, read only, until a sync accepts the family again (`FamilyRoot.readOnly`: no create flag, direct writes refused):
    - a sync that got no answer;
    - a family route 2 leaves out without a confirmed not-member;
    - a failed family list.
- Anything else drops the root.
- Each root's folders carry the revocation count read before the sync accepted them (`FamilyRoot.Folder.epoch`).
    - A load that gets no answer keeps a cached root only while that count holds.
    - Every family request refuses a folder whose count moved, until a load accepts it again.
- Files is told when a root's title or its create capability changes.

#### Loading the roots

- Loads run off the binder thread (`familyLoads`).
- A load is due when none was made, after 5 min (30 s after a failure), or when `FamilyRootsSignal` moved.
- Any other vault's sync moves `FamilyRootsSignal`, and notifies the roots URI, when it accepts a family for the first time or publishes a removal (join, leave, removal, fork, refusal).
    - The provider's own sync never moves it, so there is no loop.
- A load tells Files of changed roots, and of each family whose folders changed (`family:<group>` children).
- Every family request first `require`s the root, loading again whenever the roots are due (the signal moved, or past their expiry).
    - So a family left in the app is refused before anything is read or written.
    - And a document Files reopens directly sees a read-only root turn writable once the family answers.
- Refreshing a family's own listing (`family:<group>`) loads the families again (`ProviderFamilies.reload`).
    - A family-root refresh loads in the background with a bounded wait.
- The provider's own load runs `endFamily` when it confirms a removal, so no save's plaintext outlives the family.

#### Rows, listings and trees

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

#### Reads and edits

- Reads go to the copy kept on this phone when it is the current version, else to `opened/family/<ws>/files/<node>/<version>`.
    - Each download goes into its own `incoming/<random>` in the folder's copies, and is kept under the copies lock.
- Edits go to `edits/family/<ws>/<node>/<random>` (`FamilyCopies.edits`).
    - Every forget deletes them with the copies, but no allowlist sweep does: an app vault's first sweep once deleted an edit under way.
- Writes (create, rename, move within the folder, Move to Trash) are the vault's family write path.
- A read or an edit that keeps the contents lists the file's folder again first (`current`).
    - So a version the queue landed from another vault is the one read and built on.
    - An edit refuses when that can't be checked.
- A family read after a landing never falls back to the row held.
- Every open of the file, `r` included, reads the pending save while there is one (`pendingRead`, a copy under the family's copies).
    - The pending read writes only under the wipe's lock for the vault's account, after the copies lock.

#### Revocation counts

- Every family plaintext the provider writes reads the folder's invalidation count before its access check, and checks it again with the session under `FamilyCopies.LOCK` before writing.
    - That covers a read's download, a pending read's copy, an edit, and a save into the queue.
    - `afterAccessChecked` is the tests' hook between the two.
- An open carries its count to its save (`epochOf`), so a family let go of between open and close keeps nothing.
- That count is the revocation count: removal, refusal, fork, a family no longer accepted, the session's end.
- The allowlist sweep of read copies moves only the copies count (`FamilySessionState.copyEpochs`).
    - It stops a download into a swept folder, and nothing else.

#### Family saves

- A closed edit becomes the file's pending save in the close callback itself (`ProviderFamilies.save`).
    - It uses `WriteBacks`, shared with the personal path: one slot per file holding only the newest save, one job per slot with its `Family`.
- The close asks nothing of the network.
    - Whatever blocks a write only for now (no answer, a guard owed, keys being checked) is the job's to wait out.
    - A family that let go of the file first deleted its edits, leaving nothing to save.
- A family save copies and syncs its generation outside the copies lock, as `.bin.staged`/`.json.staged`.
    - No look publishes or removes those.
    - It then rechecks the folder and publishes under the lock. If revoked meanwhile, the copy goes.
- A family save tells the folder's plain node id (what its listing watches).
- The job opens the family in its own vault and finds the file by workspace and node where it is now (`FamilyUploads`).
    - Listed afresh on every look of a key-change wait.
    - The folder this vault last saw it in, else the folder it was queued from, else where the feed puts it.
    - A folder gone or in the trash holds nothing, never a failure to answer.
- It keeps the reservation on the ledger, waits out key changes, and is retried until it lands.
- A removal ends it and its slot (`endFamily`).
- A family save that can't be kept in its slot keeps its edit with a retry row (`ProviderFamilies.EditKept`), which records the folder's revocation count.
    - Its Retry keeps the edit only under `FamilyCopies.LOCK`, while the folder's count is no higher than the row's and the edit is still there.
    - Otherwise it deletes the edit, and the row says not in family.

#### Proving it live

- Live-proved with a small SAF client (`ACTION_OPEN_DOCUMENT`, read or write `wt`): the release Play image has no root and no editor.
- Tests: `ProviderFamiliesTest`: the real provider under Robolectric; a slot's job run through `UploadWorker` with its slot request, under the waiting job's id.

### Plan on the family page

- `ui/families/FamilyPlan.kt`, `data/families/FamilyPlan.kt`, `GET /api/billing/groups/:id`.
- It shows the plan's tier and the pool's size, Used, Paid by (only as the server names the payer), and "Billing is managed on the web."
- Nothing while billing is off.
- Test: `FamilyPlanTest`, including a source scan: no family or account screen links to billing.

### Save to HushOS into a family folder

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

### Family tests

- `FamilySyncTest`, `FamilyGuardTest`, `FamilyJoinTest`, `FamilyCheckTest` run against `FakeDrive` with `FamilyFixture`.
    - `FamilyFixture` has rosters the core signs, and the group routes as `extraRoutes`.
- Also `FamilyFoldersTest`, `AppLinksTest`, `FamilyWritesTest`, `FamilyLeaveTest`, `FamilyWalksTest`, `FamilyManageTest`, `FamilyRolesTest`, `FamilyRemovalTest`, `ProviderFamiliesTest`, `FamilyPlanTest`, `SaveTargetsTest`, `FamilyKeepsTest`.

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
- Save path, round 2: a tool's new version leaves the file's name record as it is (no re-sign, no trust check: docs/editing-design.md section 3); key-change retries look the destination and the file up again from the server, folders included; aborts are read by `data.upload` (an older server's words still understood), `completing` asked again for about ten seconds; a sign-out abandons live runs (`SaveRuns.abandonAll` from `AccountStore.wipe`).
- Save path, round 3: still `completing` after the tries is UNKNOWN (row kept, "may have been saved"); the journal's writes throw (`SaveUnrecorded`, once more first), and a begin whose row can't be written is aborted and left idle for `settleAll`; a late file that can't be removed gets a row (`keepLate`); a run checks its session at start and on every call; before a retry `VaultSaveWriter.refreshFolder` syncs the family (`familyJudge`), and a refresh the key change still holds up (`FamilyUploads.waits`) waits again, anything else stops the run; a result whose post-completion step fails is returned as landed, and only a completion naming another item (`ResultLanded`) stops the run; Keep always drops the row.
- Save path, round 4: one lock per journal file (`SaveRunJournal`, removals included); a new folder's id is recorded before its creation is sent (`createFolder` `onMinted`); every failure after start goes through `stop`; a row that won't go is marked `done` (`retire`), never offered; the stop's words come from the clean-up (`remains`), and only a version whose completion was sent (`onCompleting`) may have been saved.
- Save path, round 5: `SaveRunFaultTest` fails each of a run's waits in turn (listing, folder, begin, part, completion, journal write, abort, trash, purge; network, lost answer, refusal, full disk, process death) and checks that everything published is named by a row, said to be kept, or said to remain, and that nothing offered for deletion was a finished save; a new wait goes in `Point`. A begin or completion after the run stopped throws so the vault aborts; `retire` can fail (`SaveRecordNotUpdated` from finish and Keep); journal writes are flushed (file and folder); work refused before anything is sent is `SaveRunRefusal`, never `SaveRunStopped`.
- Save path, round 6: `SaveRunEngineTest` runs the real SaveRun over the real Vault and FakeDrive and fails each wait in turn (sampled, fixed seed); `SaveRunFaultTest` adds a crash after the server acted, an outage, and a cancel, sign-out or lock at each wait, and checks the run's words against what is there. A stop waits for folder creations already sent; `names` opens each listed child as served now (`openServed`), never a cached copy; a cancel checked just before finish took the lock answers "already saved".
- Save path, round 7: a 404 abort of a version whose completion was sent may have landed; the journal's `.tmp` staging file goes on a failed write, at open and with ACCOUNT_FILES; FakeDrive checks key epochs at begin and completion and `rekeyFolderAs` re-keys files too; the engine harness adds a share ending (404), a sign-out and a slow journal write at each wait.
- Save path, round 8: a folder creation with no answer (`SaveRuns.noAnswer`) keeps its row when the clean-up doesn't find it (`mayExist`); `recordFolder` and `sending` count the creation under the run's lock; a stop aborts the row's uploads before it waits (answers reused by `clean`); the journal's staging file is deleted under the file's lock. The engine harness's LATE fault cuts a folder creation's answer and makes it a second later.
- Save path, round 9: `DriveApi` streams every write body at a fixed length (`sentOnce`), so `HttpURLConnection` never sends a write again by itself when its connection drops (the JDK's retryPost, Android's OkHttp retryOnConnectionFailure); before this, every lost-answer fault on a POST in the harnesses was quietly answered by that resend. A folder creation answered 409 `conflict` (its own id) may exist (`noAnswer`). `SaveRunJournal.staged` holds a write between its staging file and the rename, for the staging-under-lock test.
- Save path, recovery rules: a row records each folder whose creation was sent as uncertain (`uncertain`, id and time, written with the id before it goes) until it is answered. A clean-up that doesn't find an uncertain folder keeps the row: the folder may still be made until `SaveRuns.CREATION_SETTLE_MS` (one hour) has passed since it was sent, the bound being the client's request timeout and the network's retransmissions, not the server's upload window. When that happens after the person answered "delete" and all else was done, the row is cut down to those folders with the answer (`chosenDelete`), and later launches only look for them, in the background of `interrupted` (never deleting): a folder found clears the answer and the row is offered again with how many items it holds (`holds`); none found once the hour has passed lets the row go. `interrupted` returns the rows to offer at once and never waits on the network. "Keep" marks the row kept (`kept`, `done`: never offered, dropped at the next launch's look), so a Delete chosen from an older read finds it kept (`SaveCleanup.KEPT`) and sends nothing. Keep, Delete and the quiet looks of one run take turns under the run's own lock (`SaveRunJournal.recovering`, never the file's lock, which no network wait may hold) and read the row again inside it before deciding. A key change's pause cut short goes through `stop` like any failure. A creation answered 409 for its own id is the folder the first send made: looked up and used. `interrupted` must be called off the main thread (it reads and writes the journal); its looks run on a thread of their own (`save-runs-quiet`). Every `folder`, `file` and `version` call counts as on its way from its first line (`onItsWay`): `finish` refuses with `RunBusy` until it returns, and once finished a stop removes nothing and new work is refused. `SaveRunJournal.endAccount(files)` ends the session and deletes the journal under the file's lock, so a write under way finishes first. The quiet looks read each row again before acting, and write through `SaveRunJournal.swap` (compare and write in one hold of the file's lock), so a Keep in between is never undone; one process only (no `android:process`), so no other process shares the file. A key change's re-listing must name the same folder and file (`refreshed`, `SaveRuns.DESTINATION_CHANGED`), and a begin in another workspace than the row's is refused (`noteBegun`). On a server without the batch route the clean-up trashes one item at a time (`trashOne`), the session asked before each. The held message is said only when something may remain. `mayPurge` is null (row kept) until confirmed; false only for a share the server lists. `ApiError.held` also reads an older server's 403 with the pause's words. A stale version gives back its thumbnail's room; an all-404 single-item fallback is uncertain (REFUSED: the row kept, nothing settled), never denied or gone. A row names its account (`account`, the user id) and its run's targets (`destinations`): another account's row (or one naming none) is never offered, settled, kept or deleted, only left; an item not found is gone only for a member (`mayPurge` true), a node never sent to be published, or while every destination is still found (`reaches`), else REFUSED (row kept). `lookFolder` returns `FolderCount` (Uncounted for a folder in the Trash, written as `uncounted`, never 0) and checks the session before each page. A result's begin and key wrap go under the checked folder (`uploadResult(held =)`). `interrupted` returns nothing when the session or account changed while it read. A clean-up's trash and purge pass the family's final gate (`finalWriteGate`) before every send, retries included; a folder that may not be written keeps its row. A folder creation's second send settles the first only by naming the folder; anything else (401, the write gate, a failed listing) stays Unreachable. A run's row never adopts a reply's id (`settled`; the vault's checkWritten). A destination outside the run's workspace is refused (`SaveRuns.OUTSIDE_RUN`), and `VaultSaveWriter` refuses one an id alone would resolve to another workspace's row (`heldExactly`); a folder is then made under that checked row (`Vault.createFolder(held, …)`), never one looked up again by id. The journal never writes over a file it can't read (`SaveJournalUnreadable`; only a missing file is empty), and a folder sync that fails (anything but EISDIR) refuses the write. A completion's resend asks the run first (`onCompleting` per send). A `held` abort is PENDING in the reservations ledger. Stop words keep only the server's and the app's sentences (`SaveRuns.reason`). An interrupted clean-up (`SaveRuns.cleanUp`), a live run's stop and its late discards check the session (`journal.live`, a required `stillOn`) before every request, and one a sign-out cut short says what may stay; a stop always settles its outcome (`stop`'s finally): one interrupted while it waits keeps the interrupt, leaves the clean-up for the next launch (LEFT, the row kept) and later cancel or finish calls return that outcome; no catch-all in the save path swallows an interrupt: `SaveRuns.abort`, `discard`, `orUnknown` and the quiet looks throw it on or keep it, so one in an abort's pause reaches the stop the same way, and an interrupt caught as a run's failure stops and cleans up as any failure does, then is kept on the thread (`failed`); `VaultSaveWriter` checks the session it was made in (the journal's epoch, and the vault not closed) before each trash batch, each purge, each try of an abort and each `againOnce` resend (`before`), so a sign-out between two sends nothing more. `VaultSaveWriter.trash` and `purge` are writes like any other: each runs in `writing {}` with `familyTarget`, so a family folder's clean-up passes the final gate (or is left for later while the folder may not be written). The journal replaces its file with one atomic move (`Files.move`, ATOMIC_MOVE); a refused replace leaves the old journal as it was. A family manager's pause is 403 `held` (`SaveItemFate.HELD`, `SaveAbortFate.HELD`): the clean-up keeps its row and says changes are paused, never DENIED/NO_ACCESS. `interrupted` never offers a row with nothing made: it goes, its uploads left to the reservations ledger (`Reservations`, settled by `TransferQueue`), which also keeps a stale version's unconfirmed abort. `DriveApi` sends an abort, a trash batch, a purge and a folder creation once more on a fresh connection when the first got no answer (`againOnce`); a folder creation's second send refused for anything but its own id is reported unanswered (Unreachable).
- Anything thrown off the test's thread while a `FakeDrive` runs is rethrown by its `close` in the test's @After.
    - That covers a route, a hook a test set, an assertion in one, and any thread's uncaught exception.
    - So a handler assertion never passes silently.
    - A hook drops a connection unanswered by throwing an `IOException`, which is not counted.
- Run the unit tests on JDK 21 (see [Build and run](#build-and-run)).
- Upload worker tests: see [Testing uploads](#testing-uploads).

## Gotchas

- `adb shell content` cannot query the provider (it needs `MANAGE_DOCUMENTS`). Verify through the system Files app or a picker.
- Every folder handed to another app through `FileProvider` must be listed in `res/xml/shared_paths.xml`.
    - Today: `opened/` and `links/` under cache, `offline/` under files.
    - A missing entry crashes with "Failed to find configured root".
- Compose, emulator and provider gotchas sit with their topics: [Design rules](#design-rules), [Emulators](#emulators), [Provider rules](#provider-rules).
