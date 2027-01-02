# HushOS for iOS

SwiftUI app for iOS 26 and later, on the App Store (Android is on Google Play). The repository's root `AGENTS.md` applies here too.

## Targets and packages

| Folder           | Target                | Bundle id                      | Role                                                                  |
| ---------------- | --------------------- | ------------------------------ | --------------------------------------------------------------------- |
| `App/`           | `HushOS`              | `com.hushos.app`               | The app                                                               |
| `Files/`         | `HushOSFiles`         | `com.hushos.app.files`         | File Provider extension                                               |
| `FilesUI/`       | `HushOSFilesUI`       | `com.hushos.app.filesui`       | Sign-in action extension (OPAQUE sign-in inside Files)                |
| `Share/`         | `HushOSShare`         | `com.hushos.app.share`         | Save to HushOS share extension                                        |
| `Widgets/`       | `HushOSWidgets`       | `com.hushos.app.widgets`       | Live Activity for uploads and downloads (Dynamic Island, Lock Screen) |
| `Notifications/` | `HushOSNotifications` | `com.hushos.app.notifications` | Notification Service Extension: writes a push's notice                |

- Everything the targets share is the Swift package `Packages/HushOSKit`: keychain, Drive API, the vault that opens keys, OPAQUE sign-in.
- HushOSKit sits over `Packages/HushOSCore`, the UniFFI bindings of the Rust crates, which are built into one library (`crates/hushos-native`).
    - `HushOSCore` is `crates/hushos-core`. `HushOSClient` is `crates/hushos-client`: the feed, the tree and the rules for saves (`docs/client-design.md`).
- Feature folders:
    - HushOSKit's `Sources/HushOSKit` and `Tests/HushOSKitTests`: `Account`, `Vault`, `Trust`, `Families`, `Drive`, `Transfers`, `Editor`, `Photos`, `Platform`. Each suite sits in its code's folder. `Resources/` holds the BIP-39 list.
    - `App/`: `Account`, `Drive`, `Sharing`, `Viewers`, `Transfers`, `Families`. The shell (`HushOSApp`, `AppModel`, `MainView`, `TabSidebar`, `Theme`, notices, the privacy cover, quick actions, push) stays at the root, beside the plist, entitlements and xcconfig.
    - Suites that read the checkout's fixtures go through `Checkout.file(_:)` (`Tests/HushOSKitTests/Platform/Checkout.swift`), never a walk up from `#filePath`.

## Build and run

```sh
bun run core:apple      # Rust -> Packages/HushOSCore: iPhone, simulator and Mac (needed once, and after any change to the crates)
bun run ios:project     # XcodeGen: project.yml -> HushOS.xcodeproj (not committed)
bun run ios:build       # simulator build into apps/ios/DerivedData
bun run ios:run         # install and launch on the iPhone 18 Pro simulator (SIMULATOR=<udid> to pick another)
```

- The API is the web dev server on http://localhost:5173 (`bun dev` at the root). The simulator shares the host's network.
- A real phone defaults to `https://hushos.com` (`AppModel.defaultOrigin` under `#if !targetEnvironment(simulator)`); the simulator keeps `http://localhost:5173`.
- The sign-in screen has a field for another origin, on either.
- `Files/`, `FilesUI/` and `Share/` build in Swift 5 mode (`project.yml`). The File Provider API is callback based and Swift 6's sending-closure checks reject it.

### On a real iPhone

- `DEVELOPMENT_TEAM=<team id> bun run ios:device` builds for the plugged-in iPhone with automatic signing and installs it through `devicectl`.
- Xcode must be signed in to an Apple Developer Program account. The app group and keychain sharing are not available to free accounts.
- On a device the Files location starts disabled: Files > Browse > the ... menu > Edit > turn HushOS on.

### Entitlements

- Entitlements come from `App/HushOS.xcconfig`, not from the XcodeGen `entitlements:` block. A target-level setting would shadow the per-SDK choice.
    - The simulator gets `App/HushOS-Simulator.entitlements`, which adds the File Provider testing mode.
    - A device gets `App/HushOS.entitlements`.
- Simulator debug builds skip the disabled-domain step through `NSFileProviderDomain.testingModes = .alwaysEnabled`. That needs the `com.apple.developer.fileprovider.testing-mode` entitlement the app carries.
- A device build without that capability in its profile must drop the entitlement.
- Simulator builds embed entitlements in the binary's `__entitlements` section. Check them by reading `__TEXT,__entitlements`; `codesign -d --entitlements` shows an empty dictionary, and that is fine.

### Release builds

- `DEVELOPMENT_TEAM=<team id> bun run ios:archive` (`scripts/archive.sh`) archives for the App Store and uploads to App Store Connect. `UPLOAD=0` stops after the export.
- The unsigned IPA for sideloading: `bun run ios:release-ipa vX.Y.Z` (`scripts/release-ipa.sh`).
    - Release, generic iOS arm64, `CODE_SIGNING_ALLOWED=NO`, the default app group.
    - Each bundle is then signed ad hoc only to carry its entitlements (the app group, associated domains), which the sideloading tool reads to know what to request.
    - `keychain-access-groups` is left to the tool, since items are kept under the app group.
    - `--here` builds the checkout as it is without uploading.

### Debugging

- Extension logs:

    ```sh
    xcrun simctl spawn <udid> log show --last 2m --predicate 'subsystem == "com.hushos.app.files"'
    ```

- fileproviderd's own view: predicate `process == "fileproviderd" AND eventMessage CONTAINS "hushos"`.
- Inspect the mirror on the simulator with `sqlite3 <app group>/mirror.sqlite`.
- The simulator caches launch screens: reboot it after changing them.
- The simulator opens the document camera but can't capture ("Unable to capture media"). Try a scan on a device.
- Live Activity: requested, updated and ended correctly (ActivityKit log, SpringBoard aperture assertions). The compact island content was not legible in simulator captures; check on a device.

## How it fits together

### Session and keychain

- The session cookie, the remembered device (account key sealed under a device key) and the origin live in the shared keychain.
    - Access group: the app group. Service: `com.hushos.files`.
    - The extensions read the same session the app signed in with.
- What is known of a session is in `local/sessions`, by its tag (`SessionVerdicts`), shared by the app and its extensions. Only the session route (`Auth.checkSession`) ends one. A 401 to any other request suspends it: nothing opens, goes out or is written under it, in any process, until that route is asked, and its "signed in" lifts it.
    - `SharedKeychain.sessionInUse`, `Vault.fromKeychain` and the Files gate go by it. `SharedKeychain.session` is only what is stored.
    - A launch opens the drive at once on a session last said to be good, and asks behind it (`AppModel.start`, `SessionWatch`). The first answer is acted on; without one it is asked again on reconnecting and when the app comes to the front.
    - After every request, answered or not, `SessionWatch` reads the recorded verdict: an end or a removal another process recorded meanwhile (Files, Finder) outranks the app's own "signed in", and closes the drive at once without an answer too. The app's end of a session (`sessionLost`) then wipes a recorded removal, as it always has.
    - A launch on a suspended session asks first, for `SessionLaunch.patience`. Without an answer it shows sign-in, deletes nothing, and opens the drive if a later answer says the session stands.
    - After every wait, read the keychain's session and its verdict again before adopting an owner, wiping or showing the drive.
    - A drive opened before the session check answers shows the address the server last confirmed for that account (`LastEmail.placeholder`, kept with its owner), or none: never the last account's. An answer is kept, and its session said good, only for a session of that account, server and user id both (`SessionVerdicts.confirm`): one Files stored for someone else meanwhile gets neither. Following another account clears the sign-in address.
- Keychain items are replaced with `SecItemUpdate` (added only when missing), never deleted and added again. The app and both extensions read them, and a read between the two found no session.
- Signing out deletes the session, removes the Files domain and wipes everything of the account on the phone, the remembered device included. The next sign-in starts from the password. The server is told after that, once and behind it, with the token from memory (`AccountWipe.signOut`), in background time held from before the wipe (`BackgroundTime`). One it never reaches goes on listing the device as signed in until the session runs out, 30 days after its last request.
- Files signs in from its own process, so an account's wipe (`AppModel.wipe`: a sign-out, a deletion, a removal, one still owed) and a sign-in take the app group's lock, `SessionLock` (a `flock` on `local/session.lock`).
    - The wipe is written down first (`OwedWipe`, `local/wipe-owed.json`) and the queue cleared, outside the lock. Under it (`AccountWipe.run`): a look at the stored session, the Files locations (`FilesDomain.remove(while:)`, the look asked around every wait), and one synchronous step that looks again and deletes the session, the data and the notices. Another session stored first is followed, untouched.
    - A wipe put off (no lock, no time, the keychain not answering), cut short, or whose mirror another process held (`Mirror.wipe`) stays owed. The app ends it at the next launch or return to the front, before anything opens; the Files extension ends the data's part (`AccountWipe.finishOwed`) when it is refused a session; a sign-in does it as it claims the phone. Never clear `local/wipe-owed.json` anywhere else. Kept files that couldn't go have a mark of their own (`KeptOwed`, under Keep downloaded).
    - A sign-in claims the phone and stores its device memory and session in one step under the lock (`Auth.land`). The Files sheet that can't have it within 15 seconds stores nothing (`SessionBusy`); the app goes on without it.
    - A start claims the phone for the stored session under the same lock (`SessionLaunch.claim`), looking there again at what is stored; one whose phone is its account's already takes no lock. Without the lock it claims nothing and shows sign-in. `AppModel.openDrive` claims nothing itself.
    - A sign-in the app makes by itself (after a password change, a rotation's probe and step, once its words are saved) belongs to the session the change was asked under (`SignInBy.change`, never a default). It asks before each request, not only as it lands: the finish ends the session this device has at the server, which may be a newer one. And before a second step is shown (`Auth.holding`), which ends the session on the phone.
    - A sign-in that claims the phone needs the last account's session and keys gone (`Auth.land`): while the keychain keeps one it is refused (`SessionBusy`), since the claim takes away the mark that the wipe is owed.
    - What signs out is the session and both keys, and the wipe stays owed if the keychain kept any (`AccountWipe.clear`); while it is owed, `SharedKeychain.sessionInUse` answers nobody.
    - The device key a registration made is stored under the lock too, and tried again while the account is here (`AccountWipe.keep`): the server registers a device once.
    - The lock is held only in time the system granted (`Hold`), 30 seconds at most, and never across a request to the server: iOS kills a process it suspends holding one (0xdead10cc). A wait on the system under it goes through `Hold.whileStanding`, which gives up when the time is over.
- iOS deletes the app group's folder with the app and leaves the keychain. HushOS installed again starts signed out: what the deleted one left in the keychain goes as an ordinary owed wipe, and `NewInstallation` only decides that it is owed.
    - `note()` comes first in every process that can be the first (the app, the Files extension, its sign-in sheet, the share sheet), before anything touches the group's folder: `Unbacked` and `SessionLock` make their own in it. A folder with nothing but iOS's own names gets an empty file, `new-installation`. The notices' extension can't be the first: iOS drops the push token with the app.
    - `settle()` comes before anything opens, under `SessionLock`: the wipe is written down, then that file goes. While it stands (the keychain can't be read, the wipe can't be written) nothing is deleted and `SharedKeychain.inUse` answers nobody. A sign-in takes it away as it claims the phone.
    - Every doubt keeps the person signed in: a name in the folder that isn't iOS's, a folder that can't be listed, a file that can't be written. An update never signs anybody out. Never add a file of ours to the names it ignores.
    - Not on a Mac, where the folder stays.
- What this process kept for a session is guarded by `CopySession`, and the mirror between processes by its own generation (`Mirror.writing`): a wipe moves it in the transaction that empties the store, and a mirror opened before writes nothing more.

### The app group

- The app group is `AppGroup.current` in HushOSKit, the same answer in every process. It covers the container, shared defaults, the keychain access group and background transfers' shared container.
- It is `APP_GROUP_ID` (`group.com.hushos.app` unless `App/Local.xcconfig` sets another), carried as `HushOSAppGroup` in every bundle's Info.plist.
- Exception: the bundle's `embedded.mobileprovision` grants `com.apple.security.application-groups` that don't include it. An extension without a profile reads its app's, two folders up. Then the group is:
    - the entry that extends it (`group.com.hushos.app.<TEAMID>`, what AltStore, SideStore and iloader give a sideloaded build);
    - else the profile's only group.
- App Store, TestFlight, simulator and unsigned builds carry no profile and keep `APP_GROUP_ID`.
- The profile is a CMS envelope. The plist is read from between its XML declaration and `</plist>` (no public CMS decoder on iOS).
- Tests: `AppGroupTests`, with fixtures in `Packages/HushOSKit/Tests/Fixtures` (real CMS envelopes signed with a throwaway key).

### Vault and keys

- `Vault` (an actor) opens the account key from the device memory, the workspace key from the grant, and node keys under their parents.
- It keeps a node-to-parent index in the app group container, so a cold extension process can find an item by listing its folder.
- Node keys and opened nodes are kept by workspace and node (`NodeTable`). The server picks a share's ids; keyed by id alone, a share could replace one of the account's own folder keys.
    - Look up a parent by `NodeRef(node.workspaceId, parentId)`. Id-only lookups prefer the own workspace.
    - A share into the own workspace, or whose node names another workspace, is refused before anything opens (`Vault.checkReceived`).
    - A write's reply is adopted only for the workspace written into.
- A new node's key epoch (`Vault+Epochs.swift`): 1 in the own drive, with no request (the server takes any epoch to LOW_EPOCH_MAX there, and hands out 1 when asked). A family folder allocates one right before each create or upload, never ahead: an epoch drawn before a key change another device started could leave a new node under the old key once the walk has passed its folder. A share received asks too: its drive may be a family's.

### One account at a time

- Per account, never across. The queue's records (`BackgroundTransfers.Record.owner`) and Save to HushOS's notes (`ShareHandoff.owner`) say whose they are.
- What the queue is given belongs to the session it began in (`QueueSession`, `DriveStore.queueSession`), an upload's taken when its files are picked and carried to the queue: copying them can outlast a sign-out. It ends where the queue is cleared (`BackgroundTransfers.cancelAll`), never with a session that is only suspended. Once it ended, the queue takes nothing, the copies go and nothing is said. A session that ended by itself (a bare 401) stands for the queue: `AppModel.sessionClosed` closes the store (`DriveStore.close`), a late photo or scan goes where its folder was when it was picked (`UploadPlace`) and waits for its account, and what needs the session (a picked folder, a share) is said to have stopped (`sayStopped`). Never `AccountOwner.signedIn` for what was picked earlier. What an app before 2.0 queued may name the wrong owner (`Record.ownerPicked` unset): it goes with its file only when its folder was never this drive's, by the phone's whole copy of this drive and the server's not-found, given twice (`Vault.ownsOlderUpload`). A row of a share or a family, or where an item was last seen, proves nothing here. One named as Take photo or Scan document names it stays then, as it may be the only copy. Until a row is settled it is not offered Files. Tests: `QueueSessionTests`, `anOlderUploadGoesOnlyWhenItsFolderWasNeverThisDrives`.
- `TransferOwnership` runs them only for that account and keeps them while nobody is signed in. A sign-in wakes the queue (`BackgroundTransfers.signedIn`), as coming on screen does. It drops another account's (or an unowned one's) without a request to the server.
- `AccountStore` keys the group's account data by `AccountOwner`: the same user id on another server is another account.
- `TemporaryCopies.claim` does the same for each process's temporary folder (the app at sign-in, the Files extension through its gate).
- The app checks the keychain's account when it comes back on screen (`AppModel.checkAccount`), so a sign-in from the Files sheet replaces what it shows. It checks at once, too, when the session question (`SessionWatch`) finds another session stored while it was out (`replaced`).
    - It runs over `SessionChange`: the same account's new session is adopted in place; another account's stops the last one's queue and notices first.
    - The signed-in screens are keyed by the account they show (`MainView().id(model.shownOwner)` in `RootView`): another account always gets a new `DriveStore`, never the last one's root, listings and places, however SwiftUI groups the state changes; the same account's new session is adopted (`DriveStore.adopt`).
    - Every change but none drops the last session's family sync, ledger keys and vault (`SessionChange.forgetLastSession`).
    - One check runs at a time (`OneAtATime`): an ask while one runs waits for it and shares one more run after it. Two at once each forgot the last session, so one could end the vault the other installed. An adoption whose vault ended while it waited is looked at again, never installed.

### Out of backups

`HushOSKit/Drive/Unbacked.swift` keeps the account's data on this phone and out of iCloud and computer backups.

- Covered: the sealed kept files (`kept`), and decrypted files (`offline`, the queue's `transfers`, Save to HushOS's `share-staging`).
- Covered: anything naming what is in the drive.
    - `state/`: the kept-file lists, the last folder, recent searches and the last email.
    - `local/`: `files-parents.json`, `account-owner`, `files-domain-owner.json`, `mirror*.sqlite*`, the families' records in `groups/`, the sealed rollback marks in `marks/`, the editor's sealed drafts in `drafts/` and `previews-begun/`.
- Lists the app and its extensions share go in `state/` as JSON through `Unbacked.read`/`write`. Never in the app group's `UserDefaults` or the app's own: those are plists a backup takes.
- Only folders carry the mark. An atomic write replaces a file and drops its mark, and SQLite makes its side files when it likes.
    - So no loose file at the top of the group: put it in `local/`. An older version's loose files are moved there once by `apply()`.
- A folder sign-out removes is made again with `Unbacked.folder(_:)` before each write (the queue does), never with a bare `createDirectory`.
- Make any new top folder for such data with `Unbacked.folder(_:)`. Add its name to `Unbacked.names` and, if it belongs to the account, `AccountStore.accountFiles`.
- A restore can drop `isExcludedFromBackup`, so `Unbacked.apply()` marks everything again at every launch of the app, the Files extension and the share extension.
- The temporary folder is never backed up and needs no mark.
- Group folders and the mirror are `completeUntilFirstUserAuthentication`: background transfers need them while locked.
- `TemporaryCopies.sweep` runs in the app and the Files extension. In the app (`launched`) every opened copy goes, whatever its age.
- A readable copy (`opened/`, `links/`) is one object (`ReadableCopy`: a version and a name) in a folder of its own, and goes with the last `CopyUse` of it. Everything it does is under the copies' lock: joining it and its last end, every write (`gate`, which refuses once it is over) and the deletion of its folder.
    - Whoever asks for a copy takes a use before looking for it (`TemporaryCopies.use`), and keeps it as long as it is needed. Nobody hands theirs on: the next one takes its own first (`another`), then the last one ends.
    - A page ends its own as it closes (`letGo`). Dropping it from `@State` isn't enough: SwiftUI keeps values of a page that is gone, with what they hold. The copies a link's pages show are in `PageCopies`, one for each folder opened in it, which whoever takes a page away ends (`open` and `went` in `Received.swift`).
    - A download is the copy's, not whoever's asked first (`whole`): it ends when nobody waits or has it, and its error reaches all who wait. One that broke off by itself stays for the next try (`brokeOff`).
    - The app lock ends every copy, and nobody joins one from before it. Only one being handed to another app (`handed`) stays to the end of that. `given`: that app may read it later, so it stays until the lock or the next start, for whoever joins it too.
    - `handed` begins as the system is asked, never before a question or a wait. After a wait, `DriveStore.stands` first: a lock or a sign-out meanwhile, and nothing is shown or handed over.
    - Every tap on a file has a number (`TappedCopies`), and only the last one's answer is shown or handed on.
    - After Copy, Save to Files and Save Image that end is the system's completion call: with the file removed right there, all of it had arrived (iOS 27 simulator). AirDrop, a printer, saving a video, other apps' extensions and Open in stay until the lock or the next start: what reads the file after the call wasn't or can't be measured, and Open in doesn't say that an app was picked.
- What was opened from a share goes with the share (`DriveStore.dropOpenedCopies`), and its viewer closes. Only on the server's list of shares, never on no answer; only copies that were here before it was asked; `Vault.within` says which are in a share still listed. While something else of that drive is shared, only the server's answer for the file ends it (`Vault.sharedItemEnd`): `DriveStore.goneFromShares` asks for what is open, and its kept and opened copies go by the same answer. Lists count in the order they were asked for, in the vault first (`Vault.listShares`: one that a later one overtook puts no row or key there), then on screen (`ShareLists`): never list the shares past `refreshMounts`. Every one that counts is settled to its end, whoever asked, by the list alone: that never asks the network, as a newer one waits for it. What it leaves open is asked about after it (`ShareQuestions`), and no list waits for the answer: a question outlives the lists that come meanwhile, counts whenever it is answered, and is asked again only when its owner shared something more since, by the newest list that arrived, drawn or still waiting. Each answer comes with what was here before the request that decided it (`SharesHere`), and takes nothing else: the very copies, so one kept anew since stays. What is kept takes turns, four at a time; once it is found gone, whatever shows it closes (`keptGone`), though the viewer's own question goes unanswered; what is opened after that was found doesn't, as it may be back in its folder. A new session begins with no questions (`ShareQuestions.reset`). What a sign-out or the app's end cuts off, the first list after it does: it judges what is still here. What was kept goes first and its removal is told of, once for each share (`sayUnshared`); then what is open closes, told once for each share (`sayShareEnded`). A file in its owner's Trash closes and the app says so; what was kept of it stays, as it may come back. A folder open out of a share closes by the same rule (`ClosesWithShare`, `SharedHold`): each place on the stack has the row it was opened with, never an id to look up, and notes the share it is open through as it is opened (`Vault.openedThrough`), whether or not this account's own drive is loaded (`owner(of:)`). Under a viewer it closes only once that has gone; an editor stays with its text.

### Errors people read

- Every failure a person reads goes through `ErrorWords.say` (HushOSKit). It returns:
    - nil for a cancellation (show nothing);
    - HushOS's own words (`WordedError`, the core's sentence);
    - or the caller's fallback. Never an error's `localizedDescription`.
- `DriveAPI` turns a request cancelled under a cancelled task into `CancellationError`, not `transport`. A tab switched mid-load once set the offline line or, through Shared's `.task`, marked every file "Couldn't check".
- A request the system cancelled (`URLError.cancelled` while the task runs: a torn-down session, a killed request) stays `transport`, retried and reported. Otherwise a failed upload looks finished.
- A save or upload loop never takes a cancellation for success. Save to HushOS stages through `StagedSave`, which puts the shared copy back and always has words.
- Store-wide state (trust, mounts) is never left to a view's task to finish.
- A 426 (this version is below the server's minimum) is `AppUpdate`: the same words everywhere, and a button to the App Store, or to the releases on GitHub for a sideloaded build (`AppUpdate.page`). Never the session's end.
    - Once the server itself says it serves this version no more (asked without a session, kept in `state/`), `UpdateView` takes the tabs' place. Every menu then offers only what works on the phone (`FolderCapabilities(_:updateOwed:)`).
- A key change refused for it stays owed and is said until read (`KeysStillToChange`): `AppUpdate.toFinish`, since the app goes on otherwise, also for an item that doesn't open here. The app gives a server too old for it the same number (`AppUpdate.serverTooOld`): there the server needs the update, and the person isn't told to update the app.
    - `GroupsAPI`'s reads say it too. A family write's own 426 stays "Update HushOS to do this."
    - Every transfer waits for the update where it was, says so in the list, and keeps its files (`BackgroundTransfers.outdated`). The queue asks the server nothing more until the app comes on screen, gets background time or starts again.
    - An upload into someone else's folder, which the app sends itself, lies beside the queue's with a note (`SharedUpload`) before its first byte goes: after a stop its row is back with Retry (`DriveStore.findUnsent`), and never goes by itself.
        - Whose folder files are added to is told once, as the picker, camera or scanner opens, by what its screen shows (`UploadPlace`). It goes with them through copying, the same-name questions and a picked folder's own folders, never looked up again by an id another drive may have too. The names a pick is compared with are that drive's folder's as well (`UploadPlace.rows`). Every folder's files of one pick are kept before the first is sent.
        - What the queue holds for this person's own drive names that drive as well (`Vault.sealQueued`, `intoFolder`).
        - `Vault.uploadKept` sends it, the first time and again: into the very folder noted, by `NodeRef` (another drive may have that id), and over the file it replaces only while the folder still lists that at the noted version. The file goes the moment it is there, so a Live Photo's picture is off the phone before its video lands; both come into the folder together (`SharedUpload.placing`), so a video alone always means that. The server isn't asked to put it there without the `.asked` mark on the disk.
        - The sign-out count is unknown, never none, where a note is there and can't be read (`ShareHandoff.unsent`), and has what is still being made or placed (`DriveStore.onTheirWay`).
    - An upload already sealed must finish within `UPLOAD_TTL_HOURS` (24) of the last time it asked for part addresses, and within `UPLOAD_MOST_HOURS` (7 days): past that the server has let go of it, and its file is gone from the phone.

## Design rules

- Native structure and controls, Liquid Glass from the system. No custom cards or buttons.
- Colours, radii and spacing come from `Alpine` (`packages/tokens`, generated; see `App/Theme.swift`), in both appearances. The app keeps the system font.
- Tag pills lighten their ink in the dark.
- Icons: light = mark on sheet; dark = mark on transparent (iOS backs it); tinted = white mark on black (iOS's tinted and clear styles derive from it).
- Splash: black mark on white, white mark on black.
- A Photos picker inside a Menu never presents. Use a button and `.photosPicker`.
- A `.sheet` never hangs inside a `ScrollViewReader`'s content: hang it on the reader. In a sheet over a tab, iOS closes and reopens it empty when the theme, the text size or the phone's turn changes, and what was typed is lost.

### Navigation bar

- Every screen uses the system navigation bar (`screenChrome` in Theme.swift), so the bars move where iOS puts them (iPhone Duo's vertical strip, the tab sidebar's toggle).
- A tab root (Home, Files, Shared, Settings, Search, `root: true`) has its big title on the row with its buttons (`inlineLarge`).
- A pushed screen follows Apple's Files app: the browser toolbar role (title leading, after Back), a 20pt bold title in the title slot, on the same row as its buttons.
    - UIKit documents that a large inline title moves to its own row under the buttons once there is a Back button (`UINavigationItem.LargeTitleDisplayMode.inline`). So pushed screens never ask for one.
- What sits under the title (Shared's With me / By me, Home's tags row) is a section's header. Give such a section `listRowInsets` of zero and its rows explicit insets of 20, or the rows lose their margin.
- A folder's search is the system `.searchable` field under the bar.
- A link pushes onto a tab's stack only once that tab's screen has finished appearing (`onFinishedAppearing`, UIKit's viewDidAppear, Appeared.swift).
    - Used by Files (BrowseView), the Trash (AccountView) and a share link's page (SharedView).
    - Pushed earlier, the pushed screen's bar could be laid out before the tab had its safe area.
    - What opened the app (a link, a notification, a quick action) waits for the tabs themselves to finish appearing (`MainView.appeared`). One taken sooner, as `-HushOSOpenLink` hands its link over, left the tab's title over the status bar, and a folder pushed there crashed the app (its header's buttons drawn with no `DriveStore` in their environment).
    - The tabs never go up while the window itself is appearing (`RootView.appearing`): put up between its `viewWillAppear` and the end of its `viewDidAppear`, they lost their top safe area at the first page pushed, and "On this phone" crashed. A stored session's tabs come before that, so `AppModel.start` waits for nothing it can look up at once (`NewInstallation.unsettled`): one added `await` was enough.
    - A pushed page is handed the `DriveStore` and `AppModel` it reads, at every `navigationDestination` and `NavigationLink`, never left to inherit them: its bar's title can be drawn before the page has its stack's environment.
    - A notification's tap is answered by the completion handler on the main thread, never by the delegate's `async` form (`TransferNotices`): that calls it on a background thread, and UIKit throws when the tap brought the app to the front.
    - Files asks for its top folder again every ten seconds while it couldn't be read and asking may help (`rootMayLoad`), saying nothing more (`loadRoot(quietly:)`).

### Privacy on screen

- Nothing names a file on the Lock Screen. The Live Activity and transfer notifications carry counts, and a finished summary's second line says where a tap goes (Android's words).
- The app covers itself in the app switcher (`PrivacyCover`, a window above sheets).
- `PhraseGrid` hides the words while the screen is captured.
- Nothing shows the 24 words before `PhraseCheck` says so (`HushOSKit/Account/PhraseCheck.swift`; Android's `PhraseCheck.kt` keeps the same rules). `Vault.recoveryPhrase` takes a `PhrasePass`, which only it makes.
    - It asks the phone (`ScreenLock`: Face ID, Touch ID or the passcode), every time a screen of words opens.
    - No passcode on the phone: the password of the account the words are of (`Vault.checkPassword`), whoever Files has signed in since. Too many wrong tries is a no, never the way to the password.
    - `Foreground` counts the times the app went to the background. The check, the kit's share sheet and words made just now each take its `stay` as they begin (before the request, for new words) and count only while it `stands`. Never ask at the end whether the app is in front.
    - Going to the background ends all of it: the words, an answer under way, the kit, a typed password. Coming back asks. Face ID's own prompt only makes the app inactive.
    - Words made just now are shown at once, once (`AppModel.takePhraseMade`, `PhraseCheck.made`).
    - On the first kit's page, Continue needs no check once something took the kit: it shows nothing. The page keeps the kit's version and session for it, never the words.
    - Words only in memory, with no certain session, are shown on a phone that can't check: they are nowhere else.
    - A new screen of words uses `PhraseSections` and `phraseGate`.
    - It guards what is on screen, not the key: the phone still holds what opens the words. Say no more than that anywhere.
- Copies to the pasteboard are local-only and expire.

### Keyboards and password fields

- Third-party keyboards are refused (`AppDelegate`).
- The eye shows a password in place by switching the field's secure entry (`ShowablePasswordField`: no autocorrection, predictions or Writing Tools). This is safe only because the app refuses third-party keyboards.
- In the Files sign-in sheet (an extension that can't refuse them) it stays a secure field with the characters drawn over it (`revealed`).
- The recovery phrase goes into `PhraseEntry` (no autocorrection, predictions or Writing Tools; paste, select and delete, but no copy, cut, share or drag).
- A UIKit text view wrapped for SwiftUI never writes back a value it reported itself (`TypedEcho`, HushOSKit): with VoiceOver or another accessibility tool on, iOS announces each letter and SwiftUI updates the view with the text from before it, and writing that took the letter away (“old” became “od”). The same goes for the value of the update before, handed over again once everything typed was seen back. `if view.text != text { view.text = text }` alone is that bug. To see it, type fast in the simulator with accessibility on; without it the bug never shows.
- An approval's code goes into `CodeEntry` (`ApprovalCodeField`, App/Account/DeviceApproval.swift), a UIKit field for the same reason: no autocorrection, spell checking, capitals, predictions (bar or inline), smart punctuation or Writing Tools. SwiftUI's `TextField` can only say the first three.
    - While the screen is recorded, mirrored or AirPlayed (`ScreenCapture`), the field and the words offered under it are blurred, as `StepField` is. A code a screen shows (`ShownCode`: the asking panel's, and the one drawn on Approve) is not drawn then, as the authenticator key and the backup codes are not. No unit test: `ScreenCapture` is the app target's, which has none.

## Screens

### Home

- Tags row whose last chip, Manage, pushes `TagsView`; recent files, and On this phone once something is kept.
- A row leads with where it is (`DriveStore.location`, search's words), asked for in the row itself, so Home doesn't redraw as folder names arrive.
- No type chips. Search's kind words (`ItemKind` in HushOSKit, the web's split) find "photos", "videos", "documents" and "folders".

### Tags

- One list over every place (`DriveStore.tagPlaces`), a tag's items behind a tap, and New tag, which asks where it is used: the place chosen decides who sees it, so one that goes while the sheet is open leaves nothing chosen, never another place.
- From an item's own tag sheet it opens in a sheet with `browse: false`: a tap there would lead away from the item.

### Files

- The tree, with search, tag filters and a floating add button.
- A photo out of the picker comes as a file under its own name (`PickedPhoto`, Uploads.swift), a Live Photo's video beside it (`StagedFile.video`): the item's types don't say it is one, only asking for a `PHLivePhoto` does. Never load it as `Data`, and never name it.
- A Live Photo's two uploads are one (`LivePhoto` and `PhotoHalf`, HushOSKit; `Record.half` in the queue): one name, one question, queued in one save, live only as `LivePhoto.mayFinish` says, and cancelled, removed and retried together. Whatever is new in the queue asks `otherHalf(of:)`. Into somebody's shared folder, which the queue doesn't serve, `LivePhoto.send` keeps the same order; one that fails there keeps its row, and the rest of the pick goes on. Only an error `LivePhoto.isLost` names leaves the video behind, counted in `leftVideo`: no status alone is one, and a new error isn't until it says that the video itself is the reason.
- Take photo keeps the camera's own details in the JPEG (`CameraPhoto`), never a place. Names made here use the phone's own time zone (`DatedName`).
- Scan document is VisionKit's document camera. Its pages are made into one PDF on the phone by `ScannedPDF` in `Uploads.swift`.
- Select mode with copy, cut, move and trash for many.
- A paste bar while the clipboard holds items.
- Same-name uploads get the same replace, keep both or skip prompt the web shows.
- A new folder's row is drawn as soon as its name is given (`PendingFolders`), and a new file's for as long as the queue holds it (`PendingUploads`, read from the queue's records for the account signed in, so uploads restored at a launch and Save to HushOS's are drawn too): muted, with a spinner, no tap, menu or selection, also over a first listing's skeleton. A folder's goes when the server answers (its real row filed first, only for the session and family it began in, and ahead of any listing begun before the answer), or fails (its error said). Its node id is minted before it is sent: an accepted listing that holds that node before the answer draws it in its place, as its real row or one that doesn't open (matched by id, never by name), and a real row so drawn stays until the answer, put back into any later-landing listing that lacks it (each began before the answer; `PendingFolders.listing`). Never once it is known to have left: listed in another folder, moved or trashed from here, or moved, trashed or gone by the vault's word after a sync (`left`, `settle`); a copy put back is then taken off (`dropStale`). A family's pending folders and the rows kept for them go when it is cleared, and all of them when the session changes. A confirmed folder whose parent's first listing is still out is drawn as a real row (filtered and selectable like the rest) and merged into that listing when it lands (`ConfirmedFolders`, also what `known` finds until then); one whose parent is listed goes straight into it and isn't held. A held one is let go of when the vault says it left that folder (`ConfirmedFolders.settle`: asked with every listing that may show, in the turn that reads it, `FolderContents.held`, and after each sync), when it is trashed from here, when its family is cleared, and when the session changes. A file's placeholder stays after the transfer panel lets its row go, and is retired for good the first time its folder lists its node (readable or not, acknowledged or not), when its row didn't open in this process, or when the vault says a landed node moved to another folder, is in the Trash or is gone (`settle`: files landed or being completed, whose answer may be lost, all asked in one turn of the vault, one pass at a time, after each sync); a listing without it proves nothing. Every listing on screen reconciles, the offline family fallback included. A family upload whose row doesn't open lands as `FamilyUploadStep.landedUnopened`. A landing carries its record's owner and is kept or drawn only for the account of the drive told (`PendingUploads.account`); those that come while no drive is on screen (a background launch, or between a session's end and the next one's screens: the relay holds its drive weakly, and `sessionClosed` has it leave) are handed over together when one listens (`LandingRelay`; a drive adopted for a new session listens again), and go with the account (`cancelAll`). A retired id is retired for the node it had: a Retry, sealed anew, is drawn again. A failure or a cancel takes it off (the queue row says why). A landed upload lists only its own folder again, on screen or with its first listing under way (`Landing`). Signposts: `Create folder` and `Upload start`, with a `Row added` event. Tests: `PendingWritesTests`, `PendingUploadRowsTests`, and `CreateHandoverTests` (each item drawn exactly once, pending or real, at every step from submit until its listing, through every order the answers and listings can land in).
- An item that doesn't open here is an `UnreadableRow` after the folder's rows: the web's "Unreadable item", muted and italic, with no tap or selection. A long press offers Move to Trash where the folder may be changed (`FolderCapabilities.change`), and nothing else.

#### One damaged item

Anyone who can write in a shared folder can leave a row in it that no phone opens. It is that row's problem alone (`UnreadableItem.swift`).

- `openChain` opens each child by itself. One whose own row doesn't open (`Damage.explains`: an envelope, or a later format) comes back as a `ClosedRow`. The core's other refusals (`CoreError.Input`: a family held back, a key this phone doesn't hold yet) still fail the listing, since every row would say them.
- A row held from before stays, as it was.
- `contents(of:)` is a folder's items and its `UnreadableItem`s; `children(of:)` the items alone. An `UnreadableItem` is never an `Opened`: no key and no write can take it.
- Move to Trash alone takes one (`Vault.trash(_: UnreadableItem)`, its Undo `restore`): by its id in the workspace it was listed in, nothing sealed. Without it a damaged item can't be removed from a phone, and a key change can't finish.
    - Only rows of the folder's own workspace are listed as unreadable, so no other drive's item is trashed by its id.
    - This account's Trash lists only what opens here and says how many it doesn't show (`TrashList.unread`). They are counted, and Empty Trash takes them, offered under the list when they are all it holds (`TrashWords.empties`). A family's Trash leaves them.
- `Damage.ofRow` turns any refusal while reading one row (a content key of the wrong length) into that row's.
- The catalogue keeps such rows in `catalogueClosed` and tries them again at each sync that brings anything (one may have waited for its folder).
    - Such a row still has a parent and a trashed mark. The feed's tree holds both (`feed.place(id:)`), so a trashed folder that doesn't open still hides what is below it.
- `resolve` throws the row's own error for one that is listed and doesn't open, never "no longer exists", which the Files app and the keeps take for a deletion.
- What needs a whole folder:
    - Compress refuses, as on the web.
    - Copy, Save a copy and Keep on this phone take the rest and say how many were left out (`ItemsLeftOut`, `TransferWords.keptWithout`).
    - A move across drives moves the rest, and the folder stays with what didn't.
- A move across drives deletes its source, so it copies only a row as the server serves it now (`asServed`), never one held from before that a listing keeps on screen. The server checks the version alone. The source folder goes to the Trash only when all that is left in it are folders this move made at the destination.
- Tests: `DamagedItemTests`.

### Shared

- What others gave you, and By me (what you shared).

### Settings

- `SettingsView` (App/Account/AccountView.swift) is the first page; Profile, Sign-in and security, Notifications, Appearance, Advanced and About are in `SettingsPages.swift`. DESIGN.md, Phones, has the order.
- Every page is a value on one `NavigationPath` (`SettingsRoute`, a family's `FamilyRoute`), declared at the stack's root. A view-based destination beside value links popped the family page when a folder was pushed. What opens the app (Trash, Devices, a family) sets the whole path, so Back leads to Settings.
- What must go on while any page is open (requests from other devices, the notifications' state) hangs on the `NavigationStack`, not on its first page.
- A row is `SettingsRow`: the label, what it is now, an arrow. The value goes under the label where the two don't fit on a line.
- Plan and storage are read only, with no way to buy (App Review 3.1.3(f)). Change password and delete account go through OPAQUE in the core.
- Invite friends (`InviteView`; the rules and the words are HushOSKit's `Invite`, Android's twin `data/account/Invite.kt`) says only what the server gives, and offers space for a plan only where `/api/billing` says plans are sold (`enabled`). Nothing on it opens a page about buying (App Review 3.1.1). No row on a server that answers 404. The seats last shown are `InviteSeats`, in the account's own files. A page of Settings that couldn't be read, or read again, says so with `NotRead`, over what it still shows if that is of use. A page that can ask again while an answer is out keeps what it read in HushOSKit's `PageRead`: only the newest question decides, for what is shown and for what went wrong.
- Appearance (`Appearance`, HushOSKit) is kept in the app group's defaults, for this device, through a sign-out. `AppearanceWindows` sets it on every window as it is shown; never use `preferredColorScheme`, which stops at the view that asks. Save to HushOS and the Files sign-in set it on their own controller. The widgets follow the Home Screen.
- The phone's own settings are named by `PhoneSettings` ("iPhone Settings"), never "Settings" alone.
- What Plan and storage shows is decided by HushOSKit's `PlanDisplay`:
    - While `/api/auth/storage` names a `pool`, the card is the family's plan: "Shared with <family>" and the pool's figures. No Files row: the total is counted in whole GB.
    - It falls back to the personal plan when `pool` is absent or unreadable.
    - It names that plan only while it is live (`PlanStanding`, the web's `planStanding`: not ended and active, trialing or past_due).
    - Unpaid, incomplete or paused reads Free with the lapsed plan's words (`LapsedPlan`), said and never linked. Anything ended reads Free.
- "Not enough room" reads `StorageAllowance.free` (`availableBytes`), never quota less used.
- What is used is `StorageAllowance.used`, and this account's own part of it `own`: files and the Trash alone where the server says that earlier versions make room (`versionsMakeRoom`). Never `usedBytes` by itself. The storage page's rows are `StorageBreakdown.parts`, held with the question's words to `e2e/fixtures/versions/cases.json` (`VersionCasesTests`), as the web's and Android's are.
- Remove earlier versions deletes what its question was asked about: the press makes an `EarlierVersions.Asked` of the figures on the screen (their words and `removableUpTo`), and nothing else can make one. It goes as it is to every batch. The store finishes it and says how it went, whatever becomes of the screen; only the session's end stops it. A server that doesn't say `removable` is asked until it takes none; after a lost answer "couldn't remove" is said only when what is left was asked about, else that it isn't known. "Not enough room" asks first too, for these and for the Trash (`EmptyTrashAsk`: the list and what waits from links read for each question, no number where the list wasn't read just now), offers versions only when they may give room back (`asked(toFreeRoomOf:)`), and counts a waiting file sealed (`Thumbnails.room`). Its Trash goes by the server's batches alone (`emptyTrash(whole:)`). Then the uploads that waited at the press go again, in the same session, except those into somebody else's drive; its Try again sends all that wait and deletes nothing. Whether a batch may have landed is `EarlierVersions.mayHaveLanded`, by the app's one rule for no answer.
- Whatever deletes for good asks the screens once more as the request leaves (`SendPermit`; `Vault.deletingForGood` for versions and single items). `allowed` has no default, so each caller says what leave it has. Only `removeFile`, which takes back a copy just made, runs to its end without.
- An upload refused for room in someone else's shared folder says the file tools' words for it (`SaveRuns.sharedFull`) and offers Retry, never Make room: that is about this person's own storage.

### People

- A sheet from Settings and from the Shared header.
- Add someone and Your twelve words rows sit above the list, sorted by name. Find someone appears from eight contacts.
- Your twelve words is `OwnWordsSheet` in `Sharing.swift`. It checks the served identity first (`Vault.currentOwnFingerprint`) and closes when the session ends.

### Viewer

- `FileViewer` (App/Viewers/Viewer.swift) pages through the folder's files: a swipe across (`SwipeAcross`, a UIKit pan recognizer attached through SwiftUI, beside the content's own gestures) or the side strips, wrapping at the ends.
- Who wrote the file on screen, when that isn't simply someone checked (the mark, Saved from a link, "Added by … · Not verified"), is `FileVerdict` (App/Sharing/Unverified.swift) in the viewer and both editors: its own line under the bar, never in the bar's title, which cuts it. Where the viewer's foot already names that person ("From Sam"), it says only "Not verified". It asks for each only once the one before had nothing, and as a view of its own it isn't asked again while a swipe redraws the page. It follows the text size to the largest: the sentence with the name is two lines at most, cut in its middle, and "Not verified" (or that nobody confirms a saved copy's original) is whole under it.
- A person's name in a line about them is the core's `shown_name` (one line, 64 characters, nothing invisible or that turns what follows) and their address `shown_address` (the same, whole). `TrustedSigners` and `FamilySync.name` clean them once for every sentence, `SeenWriter` for "Added by"; what a check looks up stays as it was served.
- QuickLook draws in another process, and touches on what it draws never reach the app's recognizers, so a swipe can't page over it. Images, videos, PDFs, text and tables are therefore drawn in the app (App/Viewers/PagedContent.swift; `TextReader` for text and tables; `VideoPlayer.swift` below): `ZoomingImage` (a zooming scroll view whose zoomed view is the fitted picture, centred by insets (`ZoomFit`); ImageIO-decoded to 4096 pixels at most, one decode at a time, latest first (`LatestWins`); pinch and double tap) and PDFKit's `PDFView` (its smallest zoom held to the fitted page, `FittedPDFView`: PDFKit's own made a page at rest count as zoomed in, and no swipe left it). Anything they can't read (an SVG, a damaged file) falls back to QuickLook for that version, as does an animated image, which QuickLook plays. Which copy is drawn is paired with the file and version it was fetched for (`ViewerDrawing`, HushOSKit), so paging from an image to a PDF never reads the image as a PDF. Tests: `ViewerDrawingTests`. Other kinds still open in QuickLook, where only the strips step. It never begins over a scroll view that is zoomed in or can still scroll that way (a zoomed photo, a wide page), on an earlier version or over a zip's list. Whether a lifted swipe steps is HushOSKit's `ViewerSwipe` (a quarter of the width or a 400 points a second flick, the web's and Android's rule). Tests: `ViewerSwipeTests`.
- A video is played by `VideoPlaying` (App/Viewers/VideoPlayer.swift): AVPlayer over the opened copy, with our own controls, because QuickLook and `AVPlayerViewController` both open with theirs hidden. When they stand and go is `VideoControls`, and where the picture is `VideoPlace` (HushOSKit, `VideoControlsTests`). `VideoPicture` lies under the whole page, as large as the screen, so that a header coming or going never moves it. The controls also stay while anything is presented over the page, a menu included (`covered`): a SwiftUI `Menu` doesn't say when it closes. A pinch zooms it as `ZoomingImage` does, in a scroll view as large as the screen whose recognizers are put on the page's view, since the picture lies under it; where it may be panned to is `VideoPlace` too, and what the fingers asked for is kept apart from the least it may be (`VideoZoom`), which grows as the controls go. Fingers on it hold the controls' wait. The player ends (`stop`) when its copy is let go of, slid past or left, and there is a new one where it was left when it is slid back to (`VideoHere`). The audio session is taken at play, never at opening.
- What stands in for a picture (its thumbnail where the picture will be, else the file's mark and progress) stays until `ZoomingImage` says it has drawn, with no empty frame between. It then takes its place without a fade, during a swipe too.

### Text and tables

- What the editor opens (`TextEditing.opens`: the web's text kinds) up to 8 MiB opens to read in `TextReader`, by `TextReading` (HushOSKit): a CSV or TSV as `TableGridView` with editing off, where a tap on a cell shows its whole value, anything else in the editor's protected text view.
- Bytes that aren't text, and a table past what the grid draws (100,000 rows, 256 columns), go to QuickLook without a word. Markdown and SVG are shown their own way.

### Markdown viewer

Markdown files (`text/markdown`, or `.md`, `.markdown`, `.mdx`) up to 2 MB open in `MarkdownView` instead of QuickLook's raw text. Larger ones go to QuickLook.

- HushOSKit's `MarkdownDocument` parses them with swift-markdown under the web's rules:
    - raw HTML dropped;
    - links to http, https or mailto only, and only on a tap;
    - images named and never fetched; a linked image opens its link;
    - a leading byte order mark dropped.
- Depth: swift-markdown builds its tree by recursion, and a background thread's stack holds only a few thousand levels.
    - So the depth is measured first on cmark's own tree with its iterator (`MarkdownDocument.depth`, swift-cmark used directly).
    - Past 64, the file is shown as its text.
    - Within it, quotes and lists are drawn 16 deep and emphasis and links 32; their words are plain past that.
- A file with more than 200,000 emphasis and link marks (`*`, `_`, `~`, `[`) is shown as its text before parsing. 2 MB of `*a* ` ran the Android parser out of memory.
- Big blocks come in pieces so the view lays out only what is on screen (`MarkdownDocument.cut`):
    - paragraphs and headings of at most 4,000 characters, cut between words;
    - lists and quotes of at most 200 in weight: a block each, a table row each, one per 200 characters. An item too heavy goes on in the next piece unmarked (`continued`);
    - image descriptions past 2,000 characters shortened;
    - code of 200 lines or 4,000 characters;
    - tables of 200 rows, 4,000 cells or 40,000 characters, repeating the head;
    - line and paragraph separators drawn as spaces (a line from Markdown counting 20 characters toward weight);
    - at most 50 columns, with a "…" column for the rest;
    - an image counted as at least 20 characters;
    - cells past 2,000 characters shortened with "…".
- Table columns stop at 320pt and wrap (`TableCellWidth`, since Grid measures rows at one line).
- Code with a line past 1,000 characters wraps.
- Tests: `MarkdownDocumentTests`.

### Text editor

Editing 1a and 1b (docs/editing-design.md, the web's `components/drive/viewers/text-editor.tsx`): Edit (the pencil) in the viewer's bar, for a text file (`TextEditing.opens`, the core's `text_editable_kind`, or a file of no known kind whose bytes read as text, `TextEditing.readsAsText`) of at most 8 MiB that this person may change (`DriveStore.mayEdit`: their own once the own workspace is known (never assumed before it loads), a family folder this phone may write, or a share through the mount covering it, never the widest role in the workspace and never a file shared on its own). Never on an earlier version.

- `TextEditorScreen` (App/Viewers/TextEditorView.swift) lists the file's folder afresh (`Vault.editTarget`, held to the file's own folder and workspace by `TextEditing.target`) and reads that row's version into memory (`Vault.editBytes`, the tool reader: never `DriveStore.fetch`'s kept copy), then opens it with the core's `text_open`: UTF-8 with or without a byte order mark or UTF-16 with one, LF or CRLF (a mixed file says which a save writes, `TextEditing.mixedNote`), not binary. Anything else opens read-only with the web's sentence (`TextEditing.words`), never transcoded.
- The screen keeps a `TextEditing.SaveState`: the format found at open, kept for the whole session, and the text and bytes last opened or saved. A save writes those bytes while the text is unchanged, otherwise the text in that format (the core's `text_encode`), built at open from what was just decoded (never decoded twice). Save and Save as a copy take the text and the state on the main actor, set saving, encode off it (`encoded`), and ask the session again before anything goes on. The format is never found again from what was saved (a save that removed every line break, or one past 8 MiB, would lose it).
- Markdown (`MarkdownDocument.handles`) gets a segmented Source/Preview `Picker`; the preview is the viewer's `MarkdownView` over the text as it was when Preview was chosen, with selection off (`selectable: false`: the system's Copy would skip `EditorTextView`'s local-only, expiring copy) and not past `MarkdownDocument.limit` in UTF-8 bytes (it stays on Source with a note, gone at the next edit; the size is asked again at the next Preview). Whether Preview is offered follows `source`, the row the text was read from, never `target`, which saves move on. Open theirs goes back to Source. The text view stays underneath, hidden, so it keeps its text and undo.
- Side by side when wide (`SideBySide.shows`, HushOSKit: regular horizontal size class and at least 600 points of the editor's own width, so the iPhone Duo's inner display either way up and a Pro Max on its side; never the screen or the device): the source and `EditorPreviewPane` (App/Viewers/EditorPreview.swift, the viewer's `MarkdownBlockView`s) in one `AnyLayout` that switches between an `HStackLayout` and a `ZStackLayout`, so a fold, an unfold or a resize keeps the same `UITextView`, its text, cursor and scroll. The preview follows typing: one parse at a time off the main actor (`MarkdownDocument.parseLined`), and one more if the text changed meanwhile, never a debounce. `EditorScroll` scrolls the two together by source line: `parseLined` gives each block its first source line (a block cut in pieces shares its lines out), `LineMap` puts a line in a block and back (a block covers the lines up to the next one's), `TextLines` maps the text view's UTF-16 offsets to lines, and a block's place in the preview is its laid-out frame (a block not yet laid out is scrolled to by its id, at its top). Only a person's scroll leads (dragging or decelerating; the preview's scroll phase), and after each rendering the preview follows the source, which keeps the cursor in view. Narrow, the Source/Preview switch keeps the line that was at the top. Tests: `SideBySideTests`.
- An unfold (or any change that turns the tabs into a sidebar, `defaultTabBarPlacement` in MainView) replaces the tabs' controllers and tears down what they presented, the viewer and the editor over it, without a close. So the open editor's work lives in the store, not the screen: `DriveStore.editorWork` (`EditorParking`, HushOSKit) holds an `EditorWork`, the `TextBox` with its text view (text, cursor, scroll and undo) and the `EditorState` (file, version it started from, baseline, save state, format, edited). The viewer presented again sees the held work (`ParkedEdit`: the file Edit was pressed on, the box, and its state) for whichever file it was (it pages there if it lists it; a rebuilt viewer starts on the file it was first opened on) and presents the editor, which takes the same text view back (`makeUIView` reuses it) and the state, with no fresh read; the keyboard comes back if it was up. Edit with work still waiting presents that work first: a new editor never opens over it. Open theirs parks a reload (`ParkedEdit.reload`): a rebuild during their read reads their version again, never the old baseline over the emptied box. Adopting parked work never starts a read: the editor's read task is keyed only on explicit read requests (the first open, Try again, Open theirs: `attempt`), never on which file the restored state names. A teardown without a close parks the work (`EditorParking.park`) and is not a close: `editorClosed` is not called, so a link held for a Discard or Keep editing question keeps waiting, and the restored editor asks again. Work is held only for the vault it was opened under and until access to the file is lost: `DriveStore.editAccess` (`EditAccess`, HushOSKit) is asked of the work's own file at the restore and at once on every family state or share listing (`checkEditorWork`), on screen or parked. A loss is the family removed (forked, refused, wiped), whatever is unsaved. The share that authorised the edit (`ParkedEdit.grant`, recorded from `editGrant` when the work is first held) gone from a listing that answered, or made a viewer's, is one only with nothing unsaved; with an edit or an unanswered draft it is `ended` or `viewOnly`: the text or the picture and its draft stay, still editable and copyable, one line says why, and Save goes to their own files (`toMine`). An inconclusive refresh (the grant listed but its folder not opened, the guard unreadable, a failed listing or family check, a family folder not writable here right now, the same verdict that offers Edit) is `uncertain`: the text stays, and Save, Save on top and Save as a copy are off, with a line and Try again (`recheckEditorAccess`), until access is confirmed again. An editor on screen whose access is lost ends (`editorAccessEnded`); parked work that is lost, at a check or at the restore, finishes its close (`parkedEditorDropped`: emptied, `editorClosed`), so held links and notification intents go on. It is released by Close, Discard, Done, a family's removal and a save-and-close, and dropped with the session (`AppModel.sessionClosed`, `DriveStore.adopt`); a dropped box is emptied (`TextBox.forget`). A save on its way when the screens are torn down is cancelled; the text stays unsaved. Over the preview's limit, the side-by-side pane says so in place of the preview (no spinner, no old blocks, no sync) and comes back once the text fits. Tests: `EditorParkingTests`.
- The editor's bar keeps Close and Save on screen while either pane scrolls: iOS 27 minimizes a navigation bar on scroll by default (`toolbarMinimizationBehavior`), and on the inner display the preview's scrolling took the bar away; the preview sets `.never` for the navigation bar (`barStaysOnScroll`).
- The system's `UITextView`, monospaced at the reader's size, no autocorrection, capitals, smart punctuation, predictions or Writing Tools; a CR typed or pasted goes in as LF (`TextEditing.lineFeeds`), and a save writes it as the file's line break. No colouring on the phone. The text is read from the view only at Save (`TextBox`), never mirrored into SwiftUI state.
- Save goes through the save path (`TextSave` over `SaveRun`): a new version from the version it opened, signed as the person's own writing. The next save starts from the version this one minted (`VersionSaved.saved(_, versionId:)`), never the reply row's current one. A run whose row can't be retired is cancelled after three tries (`TextSave.end`); the version stays. Copy and Cut go to the pasteboard local-only for two minutes (`EditorTextView`). After a save the viewer shows the new version. A stale save offers Save on top (the version current now), Save as a copy (next free name, signed as the source is: `Vault.copySources`) and Open theirs after a confirmation.
- `toMine` in both editors: once the file can't be changed any more (its share ended or only shows it, a family folder this device may only read), or the server itself says its folder isn't there for this person or is in the Trash (`editTargetIfThere`), Save reads "Save to My files" and makes a new file at the top of the person's own files (`myFiles`), as Save as a copy does beside the file; the editor goes on in it. No answer never counts, and a family that let its person go gives nothing out. It goes by `EditAccess` (`ended`, `viewOnly`), asked of the file being written: `ParkedEdit.target` and its `grant`, which a copy moves on (`moved(to:grant:)`) as it lands. The place, that check and the closing all go by it, never by the file Edit was pressed on (`FileViewer.familyGone` too), and the button pressed settles the place (`mine`). A photo's new file there is named as it would be beside the photo (a HEIC's as a JPEG, "(redacted)", "(no location)"), and nothing is asked, as nothing is written over. Save on top isn't offered then. Tests: `EditorParkingTests`. Once a new file landed there, later copies are signed as it (`TextEditing.signedAs`): the family it came from may be closed by then. A photo's name is still made from the opened one's.
- One `EditSession` per editor (HushOSKit): the vault it opened under and the opened text. Load, Save, Save as a copy and Open theirs take a token before their first wait and ask it before a run starts (`TextSave`'s `stillOn`) and before anything reaches the screen; closing, a new session or Open theirs ends earlier work.
- `TextSave` asks the session again once its run has started (room check, record) and retires the empty run if it ended; rows are checked again as the vault opened them (`TextEditing.held`: a row swapped for one moved elsewhere is absent).
- A file moved or deleted elsewhere leaves an open editor in place (Save as a copy keeps the text); a family's removal (observed on its own, `familyGone`) closes it. A link or notification asks the open editor first (Discard or Keep editing) and leaves once it has closed. Share ancestors are looked up by workspace and id (`DriveStore.known(_:in:)`). The viewer's text sniff reads at most 8 MiB + 1 byte (`readsAsText(fileAt:)`). "Still changed" after a save compares bytes (`TextEditing.same`), never `String ==`.
- Close with changes asks first; the cover can't be swiped away with changes. Leaving, a sign-out or another session (`store.vault` changing) empties the view (`TextBox.drop`). Nothing but the sealed draft is kept on the phone.
- Drafts (Editing 1c, `Drafts.swift` in HushOSKit over the core's `drafts.rs`): the unsaved text sealed under a key derived from the account key for the account and file, one record per file in `local/drafts/<workspace tag>` (`draftWorkspaceTag`, a name only the unlocked account works out, as on Android), out of backups, written with complete file protection (`Unbacked.protectAll` skips the folder, so a launch never lowers it). Every write, read, removal and wipe takes `local/drafts.lock` (FileLock, shared with the Files extension). The wipe first gives `local/drafts.generation` a new name, then deletes (under the lock, or without it when another process holds it); a writer checks it again once its record is in place and deletes that if it moved, so a write asked for before a wipe in any process keeps nothing. An editor takes its `DraftGeneration` once, as it opens and before it reads anything, and it goes with the work through a rebuild (`DraftSession`, `KeptPicture`). A folder whose family ended is taken whole, unopened (`DraftStore.removeWorkspace`): the end is noted by the folder's tag in `local/drafts.ends` first (written whole with the wipe it counts from: of another wipe, it counts for nothing, and only then does a wipe take it; damaged, it begins anew under a new generation), and a write into it asked for before that, in any process, keeps nothing, while one asked for later (invited back) is kept. Versions before 2.0.0 kept the records straight in `local/drafts`: still read, replaced by the next write, and at an end found by the ids of the files this phone lists in the folder. One of a file it never listed stays sealed until its 30 days are over. What can't be listed or read just now is no answer, never "nothing there": an end isn't done, and nothing is deleted for it (`DraftStore.missing`). A lookup answers `DraftLookup`: absent, unavailable (the lock not had, a file not readable now: `DraftSession.unread`, no writes until a lookup answers, asked again each turn) or found. The caps read the files' dates (set to each draft's time), never a record, and run only after the new record landed. A write turn (`DraftTimer`) about two seconds after the first change, and at once on backgrounding, on a park and after a save; `DraftRules.step` writes only editable, answered text and, back at the baseline, asks for a removal, which `DraftSession` (kept in `EditorState`, so it survives a rebuild) carries out only if, once the writes before it have landed, this session owns the draft (it wrote it, or the person restored it). Every write and removal goes through `DraftLane` in order; `DriveStore.dropDraft` (a confirmed loss: `editorAccessEnded`, `parkedEditorDropped`) uses it too. Looked for once, in `load`, at the first open only (never after Open theirs, never in `adopt`: held work is the same session's newer text, so a parked editor and a draft never both bring it back; an offer up when the screens went comes back in `EditorState.draft`), and the session is asked again after the read whatever it found. The offer is an alert (Restore, Discard); Restore replaces the text as one undoable edit with its selection and the session format it was typed under (`SaveState(format:)`), sets `startedFrom` to the draft's base when someone saved since and opens the stale choices, and when the draft's source version isn't the one just read, Save as a copy re-seals its content (`copySources(contentKnown:)`, `TextEditing.contentUnknown`). Removed by a close by choice (owned only, and not while the offer is unanswered), Discard, Open theirs and a save back at the baseline (owned only), a published copy (the source's, unless typed into since), and a confirmed loss of access; kept on an uncertain one and across another session. Tests: `DraftsTests`, `AccountStoreTests` (the wipe).
- A picture's changes have a draft only for the app lock (`PictureDrafts.swift` over the core's `picture_drafts.rs`): `<slot>.picture` and the picture itself, `<slot>.<object id>.object`, sealed beside the texts' and under the same lock, caps, wipe and end. `ImageEditorScreen.keepNow` writes it, `load` takes it back before the server is asked for anything, and only an editor that wrote or read one drops it (`KeptPicture`); reads take their turn after removals (`DraftLane.read`). Access confirmed lost drops it whichever way it is found (`EditorParking.lost`). What can't be read or decoded just now is a retry (`KeptEditor.take` keeps the share it was edited through); only a record or picture that doesn't open goes. Edit is offered for a file that has one whatever another device put there since (`holdsPicture`), and opens it before a text in its place (`KeptFirst.opensImage`); `Opener` looks for it before the file comes down (`KeptFirst.opensAtOnce`, a zip too, and one that may only be viewed by now whose editor comes back), so it opens offline too; the viewer then says that the file couldn't come down, with Edit and, where this phone keeps an older version, "Open older version" (`Opener.older`; an archive's own failure page has it too, `ArchiveScreen.Older`). An editor that hasn't come back yet, or whose picture is still being read, goes with a family that ended (`KeptEditor.follow`). "Your unsaved changes stay on this phone" is said only while they are there, and taken back when their family ends (`DriveStore.sayKept`).
- Only a family's end deletes unsaved changes to its files, a text's or a picture's: the server said not-member (a wipe that couldn't finish too), or the member list forked, met by a check or while joining. One place acts on it, `FamilySync.end`, whoever found it: a screen's check, a background job's, or the Files app's. It takes everything unsaved in the family's folders, those only the device record or a note of a record that went first (`areas`) names too, before anything else of the family goes, so a stop at any point leaves the family's record and the next check finishes the end. Two facts together let it delete anything: the end is known (the server's word in this run, or a note of it that was read), and the folder is proven the family's (opened or derived under it here, named by its record or a note). A member list's word proves neither, nor does it that nothing says otherwise. Reading what the phone keeps has three results: what it says, that nothing is there, and that the phone can't say. On the last the family is refused, nothing is deleted, and the next check asks again; the server is asked then too, and its not-member is an end by itself. What reads and means nothing names nothing. First of all the end is noted beside the record (`end`), whatever is known of it yet; where the phone won't write the note, the server's word is enough for that run, and what couldn't be deleted in it stays as work nothing says ended. `end` alone takes the note away: once everything found is gone and nothing that may name more was unreadable; until then the family isn't accepted, and a wipe isn't settled. Every check and join finishes it first, before it asks the server anything, and so does every further try, though the person was let in again meanwhile, and the family's record is written only with no unfinished end, asked under the records' lock with whether somebody else here found an end since the check asked (`DraftStore.stands`): then it asks again. Then the end is counted (`FamilyEnds`), over the app lock too, but never for whoever signed in since, and the count only grows: an open editor, one waiting to open again and the notice about one hold it from when they opened, and go when an end of their folder came later, though the family is accepted again by the time the screens look. A write asked for before the end keeps nothing; one asked for after it, by somebody invited back, is kept. No answer, a busy server (429, 5xx), a session that ended, a device record that can't be read and a refused member list (the core gives one error for forged, older, and a form this version can't read) are no end: what is unsaved stays sealed, an open editor stays with its saves stopped, and one that was to come back waits until the family is accepted again. An end that the Files extension's own process finds takes the drafts at once, but the app's screens follow only at the app's own next check.
- Which families the phone may still hold something of is one question with one answer, `StillHere`: their records and notes, kept copies, and the app's queue, which another process doesn't see. A family among them that the server's list leaves out is asked about. Anything new that is kept for a family joins it there.
- Both editors ask whether the file may be saved as a save starts, before its upload begins, once its room is reserved and before the version is made (`goes`, `SaveRun.hold(to:)`), and Replace and delete before each deletion too: a family without an accepted check, no answer included, and a share that isn't open stop it. For a family that is the sync's own last check (`FamilySync.lastCheckAccepted`), never what a screen shows: a check a save asked for itself, as it waited out a key change, is shown by none. A folder that waits for its new keys doesn't stop a save that began before (`EditAccess.familyWhileSaving`). A stopped save keeps the changes, and `AccessUnsureNote` says why with Try again, but only once a check has failed or the first one has taken five seconds, and where it moves nothing that is being read or touched (under the text, over the picture's edge, and never while a crop is open).
- The system's camera and scanner hold the only copy of what they show: `AppLock.holds()` keeps the lock at covered, with the keys, until they are gone.
- Tables (docs/editing-design.md, "As built: tables"): a CSV or TSV (`TableEditing.open`, the core's `table_open`) gets a segmented Table/Text `Picker`; Table is `TableGridView` (App/Viewers/TableGridView.swift) over the core's `TableDocument`, read from the text view's text (again whenever it changed outside the table). The dialect and first grid are found off the main actor (`TableEditing.opening`); whether the text still fits (`TableEditing.fits`, the core's `table_fits`, nothing indexed) is asked again after every table edit, a draft restored, and when Table is chosen after typing, and Table goes past a limit. A tap edits a cell in a sheet over the editor's own protected text view (`EditorTextView.protected`, `CellTextView`: no autocorrection, predictions or Writing Tools, local-only expiring Copy), a tap on a row number or column letter opens its menu (UIKit's, from a button laid over it and asked for it: `HeaderMenu`), one held and dragged moves its row or column (`TableReorder`, a `UILongPressGestureRecognizer` on the scroll view that begins only over them; where it drops is `TableEditing.boundary` and `dropPlace`), a cell held has both menus as submenus, and a + past the last row and column adds one; each edit is the core's one `TableChange` made to the text view (`TextBox.apply`, UTF-16 ranges), so drafts, saves and the stale choices are the text editor's. A table's saves go through `SaveState.bytes(for:table:)` (the core's `table_encode`, each row's and cell's line break kept). The dialect and the tab are kept across a rebuild (`EditorState.table`, `showingTable`), and a draft carries its dialect (`Draft.table`), restored with it. Rows are lazy, columns are not: past 256 columns (`TableEditing.columnsDrawn`) or the core's 100,000 rows or 8 MiB, Text only. The grid is laid out left to right whatever the phone's language; the header menu's state is which one it is, never its items (their closures would keep the grid, and the decrypted table, after the editor closed); a drag drops where the finger lifted, and its line follows the scroll geometry once a scroll has landed, never the offset asked for. Tests: `TableEditingTests` (the shared fixture, each change made to an `NSTextStorage`).
- Tests: `TextEditingTests` (the shared fixture's byte and edit cases, byte-for-byte through `NSTextStorage`), `TextSaveTests` (a stand-in server keeping versions).

### Image editor

Editing milestone 3 (docs/editing-design.md section 2, "Images"; the core's `image_edit.rs`, held to `e2e/fixtures/images/edit/edit.json`): Edit in the viewer's bar for a JPEG, PNG, WebP or HEIC by its bytes (`ImageEditing.kind(fileAt:)` on the file the viewer fetched), at most 64 MiB, the current version, under the text editor's `mayEdit` rule.

- `ImageEditorScreen` (App/Viewers/ImageEditorView.swift) reads the version into memory as the text editor does (`editTarget`, `editBytes`), opens it with `ImageEditing.open` (refused past `ImageConvert.limits.maxPixels` by the header: "This image is too large to edit here."), and records every gesture as an `ImageEditOp` at full resolution on the image as it is then. The screen's copy is drawn by the same renderer off the main actor. Gestures are read in the stage's named coordinate space, where the image's frame is measured (a gesture's own space already carries the image's offset). A draft only for the app lock (above). A rebuild of the screens (an unfold, a resize) keeps the work as the text editor's parking does: `DriveStore.imageWork` (`EditorParking` of `ImageEditorWork`) holds the source bytes in memory, the marks and switch (`ImageMarking.Saved`: the operations with Undo, the selection, a text being typed; the details' switch),`ImageSaveState`, session and target; the viewer presents it again (`presentHeldImageEditor`), and Close, Discard, Done, a loss of access (`EditAccess`, as for text), another session and sign-out let it go. A save on its way when the screens go is cancelled.
- `ImageEditing` (HushOSKit, Editor/ImageEditing.swift) draws with Accelerate (crop, quarter turns, flips, Lanczos resize) and Core Graphics (annotations, y down), redactions written into the pixels (alpha 255), in the source's own RGB space, and encodes JPEG at 92, PNG, or WebP through the core (lossless for a VP8L source); a HEIC saves as JPEG. `bare` strips the EXIF APP1 that ImageIO writes into a JPEG even when given no metadata, then the photo's details go in as the core rebuilds them (`image_edit_exif`, `image_add_exif`), never as ImageIO copies them: its copy brings the thumbnail and the maker note, pictures of the photo before the edit. **Remove location and camera details** (`ImageEditList.removeDetails`, a Toggle in the More menu last in the tool bar (`ImageMore`: a fourth button in the top bar leaves the name no room), off each time the editor opens) keeps the colour profile alone; it is part of the edit a save renders (`ImageEdit`), a change of its own, and never Undo's.
- Marks stay objects (docs/editing-design.md, "As built: marks that stay objects"): `ImageMarking` (HushOSKit, `@Observable`) holds the list with Undo, the selected mark, the text being typed and what a finger does, over the core's `image_marks.rs`; a drag changes `live` alone until the finger lifts. `ImageMarks` draws a mark (the save's, the screen copy's and the moving one by the same code), measures text and makes the two layers round the selected mark. `App/Viewers/ImageStage.swift` is the picture with its outline, handles, gestures and VoiceOver elements; a mark whose change the picture doesn't show yet is drawn between the layers, and never over the finished picture, where it would show what a redaction above it hides (`ImageMarking.drawn`). VoiceOver's elements stand on `outlines`, one call to the core for a list (each call hands the whole list over). `ImageTextField` is the editors' protected `EditorTextView` with clear letters laid over the text by its transform (Return a line break, Done over the keyboard); `ImageMarkBar` takes the tools' place in the bottom bar. The way from a mark's image to the picture is asked of the core once a list and mark (`ImageMarking.map(of:)`, `size`), not at every frame. A gesture the system takes away never ends: `held` and `rotating` (`@GestureState`) say so, and the mark goes back.
- Saving (`ImageSave`): rendered in a `ToolRuns` run and charged to the budget (`RenderedEdit`), then `ImageSaveState.plan` (the web's `saveQuestion`): a plain version in the text editor's `SaveSession`; a new file beside a HEIC or a motion photo while the editor still writes to it (`ImageSaveState.apart`, from `Source.savedApart` on the bytes opened; never asked, the menu's line is `heicLine` or `motionLine`); a save that hides anything a version it would leave behind shows (`ImageSaveState.behind`: every version the server lists, each against the edit by the core's `image_edit_hides_more`; one this session doesn't know is `.unread`, however old) asks first (Save as a new file, or Replace and delete the original after "Delete the original for good?", `ImageSave.replace`: asked, then saved, then every earlier version deleted only while the listing's current version is the save's), and a shared photo's location asks only of a save that removes it while one of those still shows it (`ImageShown.location`). A new file that landed but can't be found where it was saved isn't counted as saved, so the next save asks again.
- A crop being chosen (docs/editing-design.md, "As built: a crop's shape"): `ImageCropping` (HushOSKit) holds it over the core's `image_crop.rs`; `App/Viewers/ImageCropView.swift` draws the box and its row. Shift is heard by `ShiftKeys`, a first responder (`pressesBegan`, `pressesEnded`): GameController's keyboard never reported it in the simulator. The number keyboard goes away when a drag ends, never when it starts, and only a number's: with Free picked the first responder is `ShiftKeys`, and letting go of it would lose a Shift still held. Tests: `ImageCroppingTests` over crop.json.
- Edit is offered by the place's edit tools (`ImageEditing.offersEdit` over `capabilities(of:).editTools`, off during a key change). An animated image (ImageIO's frame count, a WebP's VP8X animation flag or ANMF frames, a PNG's acTL) opens to "This image is animated, so HushOS can’t edit it without losing its frames." and is never saved. A WebP is lossless when its first image chunk is VP8L, walked through the whole file by declared lengths. The header shows the read row's name and mark (`ImageEditing.marked`: moved only to a row listing the version a save published), with the family verdict held as the text editor holds it. Preview renders are detached tasks cancelled when superseded or closed, checked between operations.
- Who can open (`Vault.sharingNow(of:)`, asked of the server for each save about the file it writes, a copy made since included: the folders above it and what is shared, both fresh, never this phone's rows): private only when both answered and the folders lead to the top with none shared; anything else, someone else's place and family folders are possibly shared ("People who can open this folder"). The location question asks the core only (`ImageEditing.hasLocation`, `image_has_location`: EXIF GPS, XMP, IPTC, PNG and WebP metadata), never ImageIO's GPS dictionary.
- Replace and delete's purge is one request for all of a file's earlier versions, or none (`VersionHistory.purge`, `Vault.discardHistory`): held to the version the save made, and to the file's changes as they were when its question opened (`ImageDecisions.Question.changes`, `ImageClean.asks`), the save being the only one since. The count is the first answer's. Without one a cleaned photo replaces nothing: the question says "Couldn’t check its earlier versions." with Try again, which is another question. The editor's save goes on, and says that earlier versions are still there. No answer: the history is read again and says what is there, and nothing is sent twice. A server without the request gets `HistoryPurge.unsupported`, never a delete of each by itself. Save on top after a stale Replace and delete is Replace and delete again: asked again, then saved on top and purged.
- The sharing index counts only for the vault it was loaded under (`SharingReadiness`): `DriveStore.adopt` resets it, and a load that lands after another vault was adopted is dropped.
- The operations live in an `ImageEditList`: a save freezes the list it is about (`ask`) when it starts or its question opens, and until it is answered (the save's question, the deletion's confirmation, the stale choices) or the save ends, nothing changes it (the bar's Undo and Redo, the tools and the gestures are off, and `change`/`undo`/`redo` refuse); the save renders that frozen list. Hardware-keyboard Undo doesn't reach it (nothing is registered with the system's undo manager).
- A Replace and delete whose version landed but whose purge left an earlier version counts as saved, and owes the person `ImageEditing.saved(_:)`'s words in an alert with OK (`ImageSaveState.owesPurgeNotice`, kept across a rebuild); a close asks it first (`ImageSaveState.close`).
- Follow-ups (not done): the resize sheet keeps the dimension last typed only as the other side is worked out; after a save as a new file the header keeps naming the original's row (`marked`) while saves go to the new file.
- `ImageDecisions` (Editor/ImageDecisions.swift) holds the list and the saves' state, and is the only way from an edit to a save or its question, Save on top's included: while the server is asked who can open the file and which versions it has (`Vault.asked(of:)`, `asking`; a 401 is thrown, and the screen ends the session) the list is frozen; `close()`, the screen going and another session let go of it, and a late answer does nothing.
- Tests: `ImageDecisionsTests` (over FakeDrive: a folder moved elsewhere, a close while the server is asked, Save on top asking again), `ImageEditingTests` (every pixel case, the details kept and removed against `details/details.json`, orientation, formats), `ImageSaveTests` (against `TextBench`), `ImageReviewTests`, `ImageFinishTests` and `FamilyWriteTests.replaceAndDeletePurgesThroughTheFamilyGuard`.

### Keep downloaded

- Keep downloaded is the app's own feature (`Offline.swift`, app group container, one folder per version, the Offline section on Home).
- `KeptStore` keeps files sealed (`kept/`, docs/phone-lock-design.md section 3). Changes run under `Offline.changing`.
    - Every question has three answers: there, none, can't tell. Only "none" lets a key or a list be begun, and "can't tell" deletes nothing.
    - What is to go is written into `kept/going` (ids, in clear) before its first file is deleted, and `finish` runs before every other change. Never delete a pair any other way. A pair the list doesn't name is adopted at the next start, never deleted.
    - What clears up after a keep given up (`Offline.dropUnfinished`) takes that keep's own file, in its own drive, and no part something is writing now. It never puts the last whole copy of a kept file into `going`: a change of the list that failed may have sent the version the list names, and then the newer pair is what brings the file back.
    - What the last account's kept files left behind stands under a mark (`KeptOwed`, `local/kept-owed`), on the disk before the first of them is deleted and gone after the last. It holds up nobody's sign-in. While it stands nothing kept is listed, found, opened or begun; every way in asks `isOwed`, and whatever puts something there asks under `Offline.changing`. It is tried again at each sign-in, start, look at what is kept and keep, and only `KeptOwed.clear` takes it away. A disk that won't take the mark deletes nothing kept and lets nobody sign in (`AccountStore.claim`).
    - What a start's check (`KeptLists.found`) finds that can't be opened here stays until the person removes it (`Offline.unopened`): on On this phone, a file the list names says so in its own row, and the others are one row with how many they are. Remove needs neither a key nor a list, and takes only those versions. A kept key that doesn't open is replaced once the last kept file is gone.
    - What an earlier HushOS kept readable (`offline/`, `KeptReadable`) is opened only by `Offline.readable`, for an entry of the list, never by where a file lies. `sealReadable` seals it one file at a time, compares what the disk gives back, has the list say so, and only then deletes the file; the folder goes once nothing in the list is marked. Nothing is written into it any more.
    - A field added to `KeptList` raises its version.
    - What is on its way in (`KeptLists.whileComing`) keeps its part, whatever else comes down or is sealed meanwhile. Only the app keeps files, so what its process knows is all there is; an extension that kept one would need a mark on the disk.
    - The kept version is the one the list names (`Offline.isUpToDate`), not one whose pair is only here.
    - Its paths are ids alone (`KeptPlace`). The iPhone's and Android's are twins, with the same tests: change both.
- iOS Files never offers "Keep Downloaded" to third-party providers, even with `NSExtensionFileProviderSupportsPinning` and `allowsEvicting`. `contentPolicy`'s keep-downloaded case is macOS-only.
- Files' "Download Now" does work, through `fetchContents`.
- iOS ends a Files extension that passes 20 MB (Apple's engineers in its developer forums, threads 739839 and 741225; no documentation page says it, and the simulator has no limit). So nothing in it may hold an 8 MB chunk:
    - A download's chunk goes through `SealedChunk`: its sealed bytes to a file without a name as they come, proven whole by the core's `ChunkOpener`, then opened in pieces of 256 KiB into the `.part`. `chunkDecrypt` in one go took four chunks of memory. Every write is behind the copy's gate.
    - An upload's part is sealed by the core's `ChunkSealer` in the same pieces, into a file of its own (`Vault.sealPart`), and sent from it. A part the network drops is that file again: never sealed a second time from its source, which may have changed, for two plaintexts would share a nonce.
    - Small pictures are fetched in `Turns`, two at a time across the locations; their addresses are asked for before, together.
    - `LargeDownloadTests` and `LargeSaveTests` measure the footprint of a whole download and a whole save, each in a process of its own (Mac only).
    - The small picture of a file being saved goes through `PreviewsAtSave`: one at a time, however many Files saves at once, at most 30 seconds, and only what there is room for. A save never waits for one longer, nor fails over one.
        - `PictureTurn` is the one guard for whoever has a room, Files and the share sheet: an answer by the deadline, whatever is under way (the wait, the mark, the drawing), and a turn that is over only when the drawing is. While one is overdue the next files go without.
        - `PictureHeader` tells what a file is from its own structure, a few bytes at a time and with a bound on every length and count, before ImageIO sees it: ImageIO loads all that lies beside a picture only to say how large it is, and 64 KB of packed words are 64 MB. It knows JPEG, PNG, HEIF, GIF (its first picture alone) and WebP. Any other kind (AVIF, TIFF, BMP, a raw), a moving PNG or WebP, a file put together another way and one with more than 1 MB beside its picture get none in an extension.
        - `PreviewPlan` counts a picture as decoded whole unless it was measured to go piece by piece: a JPEG that isn't progressive, a PNG of 8 or 16 bits without a palette or passes, a HEIC in tiles of 8 bits. Of a progressive JPEG it keeps an eighth. A HEIC in tiles is counted by its largest tile and by how many it has, not by its pixels: on GitHub's Macs each tile leaves 21 KB of graphics memory behind each time the picture is drawn (up to three times, until it fits 64 KB), which neither a Mac with a scaler nor the simulator does. A kind added starts as whole, with its figure measured. A HEIC of more than 8 bits takes over 80 MB at any size. The room is what iOS says is left (`os_proc_available_memory`), less 3 MB for the save; in the simulator, which says nothing, 8 MB, for the extension takes 8 to 10 MB doing nothing. What needs more goes up without a picture, and every list shows its kind; a HEIC gives the small one its camera put in, if there is room for that.
        - Of a HEIC with several pictures the one its index names is drawn, in the app too. In an extension only if ImageIO counts them as `PictureHeader` does: otherwise it could draw one nobody planned.
        - A video is opened only with 8 MB of room. It is counted as decoded by the hardware only if the hardware takes this very track (the Mac it was tried on has a decoder for H.264, and refuses it one of 8K). Hardware that is busy at that moment is accepted: the process may end over it, and the mark makes the next try go without a picture.
        - A mark in `local/previews-begun` (a digest of the item's id, out of backups, gone at sign-out) stands while one is made. Where it still stands at the next try, the process was ended over it: that save goes without. Without it the system would ask for the same save again and again.
        - Not `QLThumbnailGenerator`, which draws outside the process in 2 MB: it keeps each picture, not encrypted, in a cache of the system's that a sign-out can't empty (`com.apple.QuickLook.thumbnailcache/thumbnails.data`; both `generateBestRepresentation` and `saveBestRepresentation`, looked for pixel by pixel in the simulator, iOS 27).
        - A picture can't be added to a version later: it is the end of the stored object. It would take a new version of the file.
    - The share sheet (about 120 MB, 33 MB of them taken before it saves anything) makes its pictures by the same plan, with 60 MB of room. The app has no limit, and `room` stays nil there, as on a Mac.
    - `PreviewMemoryTests` holds each kind, and files made to take much (`MadePictures`), to its plan, twenty saves at once, and a folder of 300 pictures being shown. It asks the kernel for the highest footprint (`Footprint.Peak`): a thread that looked every 200 microseconds missed up to 2 MB, now and then.
- The Files extension opens the current version from the copy kept here (`Vault+FilesKept.swift`, `KeptObject`), and only reads it: it keeps nothing.
    - Only the object's bytes come from the phone. Everything else is asked of the server as for a download, the version's address included, and an answer decides. So nothing refused is opened because it is kept. The address comes with the file as it is by then, and that counts (`Vault.address`): in the trash it isn't opened, moved or replaced it is looked up once more. A folder that is gone by then, or an answer that can't be read, says nothing of the file: Files asks again, and neither takes the file away nor gets the kept copy.
    - Nobody answered (`Offline.unanswered`: no connection, a timeout, 408, 429, 5xx but 501, a page without HushOS's own words such as a Wi-Fi sign-in; a refusal by a code this version doesn't know is an answer): the copy opens by the phone's own rule (`Vault.keptHere`), the app's for a kept file offline. The session stored is this one and wasn't said to be out, the mirror has the whole drive, the item and every folder above it are there and not in the trash, and the item's version is the kept one. Any doubt is no copy.
    - With a copy that passes that rule, the server is waited for ten seconds, else as long as a request takes. What it says of the file after that is used for nothing. A no about an item that came in time decides for the file it was asked for, however long what is made of it takes (`DriveAPI.noes`).
    - A no to what all files of a drive wait for (this version of the app, the own drive, its feed, a family) stands until HushOS gives a good answer to the same question, asked later, which its reader took (`StandingNoes`, one for each session, whichever vault heard it). It is looked at when nobody answered, and is what Files is told then, and last of all right before a kept copy is handed out without the server, so one that comes after the ten seconds counts too (`DriveAPI.standingNo`). A 426 stands before it is looked into; if the server still serves this version, each heard by then goes. A 401 is in `SessionVerdicts` as soon as its status is here (`Hears401`), whether the body comes or anybody still waits, and any process may lift it; one the disk didn't take stands in `StandingNoes`, until this process lifts it or a good answer comes. Where the folder of verdicts is there and can't be read, a copy stays closed as for a session that is out. In doubt a copy stays closed a little longer. A read that all files of a drive wait for belongs in `StandingNoes.Question`, and its reader says when an answer was good. That is in memory. What outlasts the process: a session that is over (`SessionVerdicts`), the own drive said to be gone, by `/workspace` or its feed (its rows go), and a family this account isn't in any more or whose member list isn't accepted. Not a drive refused by another code, a refused list of families, or a version too old, with which kept files open in the app too. Nor a page of the feed that the app was given and couldn't write: until its next one lands, Files goes by the rows as they were.
    - What the server says of items is noted in the mirror where it is newer than the rows there (`Mirror.noteShown`): started afresh offline, the extension would otherwise hand over the kept version as the current one, and Files would never ask again.
        - It is heard in one place, `DriveAPI.ear`, before whoever asked gets the answer: any row, change or refusal, of any route and status, read from the answer as it came (`ItemsSaid`). Never note it where a view is used.
        - Which item a refusal is of goes by the server's code (`ItemsSaid.Named`). A 403 counts only for a read: to a write it may say that this person can't change the item, and may still open it. A write that names its item or folder in a new place in its body is read there.
        - A list that doesn't have an item says so only to whoever looks for it: pass it to `openListing(for:)`, or say it (`Vault.missing`).
        - What can't be noted isn't given to Files, which asks again (`Vault.note`). A phone that keeps nothing goes on without.
        - Photo backup, in the app, notes what it hears of files it sent. Where that can't be written it goes on, and their photos are due for the month's question, in their rows at once and as those are written again (`Mirror.photosDue`, `PhotoFinder.unnoted`).
        - A newer row or a deletion shuts the item, and all in it, until the app's sync is past it. A refusal names no change: it shuts the item it is of, or the row that has the refused version, until the app has read the feed to its end since (`Mirror.settle`). No answer to Files ends one: a row says nothing of the folders above it, and the server gives the address of a file in the trash too.
    - Each chunk is read twice from one open file: proven, then opened with the tag checked again before its last bytes are written. An object is never written in place (`KeptStore.place` renames one written beside it), so it can't change under the reader.
    - Neither lock is held while the file is read. A removal ends it at the next chunk: the rest comes from the server, or, without one, what was written goes.
    - Everything is asked once more after the last byte, with nothing waited for before the hand-over: the session, the location, App lock, and offline the whole rule.
- Family folders: see [Kept files of a family](docs/families.md#kept-files-of-a-family).
- Kept things are found, replaced and removed by family, workspace and node (`Offline.KeptID`), never by node id alone.
    - What is still readable of this account's own and a share's shares one layout, `offline/<node>`, by node id; a place two entries claim has no file.
- An id goes into a path only as a UUID (`Offline.component`, `Offline.file`), a name only as one leaf (`Offline.leaf`).
- Every change of the lists goes through `Offline.changing` (a file lock: the app and the Files extension both make them). It may be taken under the copies' lock, never the other way round.
    - Without the lock it returns nil and nothing is read or changed. Signing out alone goes ahead.
    - It waits on a file and may delete many, so a screen's change goes through `Offline.apart`, never on the main thread.
- A copy's bytes are deleted before its record, so plaintext always has a record that names it.
- A copy goes only on the server's answer about its own file: a trashed row, its tombstone, or the server’s own 404 for it by itself (`Vault.isGone`, `keptFolderGone`). A row that stopped opening, or that the catalogue doesn't have, is no answer.
    - In a kept folder, a file the walk of the folder doesn't find has left it, unless it doesn't open. When a folder inside couldn't be read it may be in there, wherever it was before: it goes only on that answer, or once it is listed outside the folder (`Vault.leftKept`).
    - The server’s own is one with its `not-found` (`certain` in `DriveAPI`): a proxy’s or a hotel’s page is no answer. It answers 404 for everything in a drive, share or family folder it refuses as a whole, so what the item is in is asked for, then the item once more (`goneByItself`, `settledStanding`). A share it no longer lists has ended, and its copies go; a drive answered as another than the one opened here is no share that ended.
    - Only its own drive answers for it. An entry from before the drive was recorded (`workspaceId` nil) is asked about nowhere until a row or a tombstone says which it is: this drive's 404 is a share's file's too.
    - Why: a damaged row left the catalogue, and the next refresh deleted the only good copy of the file.
- A kept folder that can't be opened just now (a family or share not checked since a cold, offline start) has its files listed one by one in On this phone.

## Mirror and catalogue

- The crate's feed (`crates/hushos-client`, through `HushOSClient.Feed`) decides what to ask the server, what to keep and what to open, as on the Mac, which shares `HushOSKit`. `Vault+Catalogue.swift` only answers its steps; the rules are in the crate and `docs/client-design.md`, and live there, not here.
- `Mirror.swift` is the crate's store in SQLite (raw SQLite3, no dependency) in the app group.

    | Table         | Holds                                                                                                                      |
    | ------------- | -------------------------------------------------------------------------------------------------------------------------- |
    | `feed_rows`   | each row's shape (parent, kind, change, trashed, key epoch), its body, and the server's plain `updatedAt` (Recent's order) |
    | `feed_states` | per workspace: generation, cursor, whether it is whole, where a refill began                                               |
    | `documents`   | sealed workspace documents                                                                                                 |
    - The small pictures are in a file of their own beside it, `mirror-thumbnails.sqlite` (`ThumbnailStore`): sealed trailers by version id, with whose workspace each is and when it was last seen, by a count. Past 500 MB those not seen for longest go, a tenth at once. Both stores are an `AccountDatabase`, which holds the generation a wipe moves.
        - SQLite saying the file is damaged, whenever it does, throws it away (`broken`, `Mirror.thumbnails`), one process at a time and never a file another began again since (`moved`); a file that only didn't answer is left as it is, and one that didn't open is opened again at its next use. What a family's end couldn't delete just then stays owed (`Vault.rowsGone`).
        - The mirror held them until this store came. That table goes behind the first screen, a few at a time (`Mirror.dropOldPictures`), never as a mirror opens; a sign-out, a family's end and a refused drive take what is left.
        - Their addresses are asked for up to 100 at once (`ThumbnailAddresses`). A cancelled row hears so at once, and what nobody waits for isn't asked for. What the app holds of them decrypted has a limit (`LastAsked`), well over what one screen shows: what lands is held only while it is still among those asked for last, and all but the last hundred goes when the system asks for memory. What is drawn asks again (`DriveStore.thumbnailAsk`).
    - Opening a mirror from before the crate drops `nodes`, `cursors` and `purged`: the next build fetches the whole feed once.
    - `commit` compares the generation and cursor the crate expects inside one `BEGIN IMMEDIATE` and answers `moved` when another writer got there first, so the crate reads the state again. The Files extension writes the same database.

- Nothing fetched is written once the account, or the family it is of, went from the phone. Each write runs under the copies' lock (`TemporaryCopies.forgetLock`), which a sign-out, another account's sign-in and a let-go move under:
    - a document or a thumbnail through the gate taken before it was asked for (`Vault.copyGate`; `Mirror.putDocument` and `ThumbnailStore.keep` take one);
    - the feed's batches, the parents index and what is kept on the phone while the vault's session stands (`CopySession.whileOpen`). The app records a kept folder or a failed keep through the vault (`rememberFolder`, `recordKeepFailure`), never through `Offline`.
    - A thumbnail says whose workspace it is, so `forgetWorkspaces` drops a family's, an earlier run's included.
- The tree is the crate's alone: what is inside what, what is live, trashed or gone, and what is opened. The vault keeps what only it can make, by id: opened rows (`opened`) and rows that didn't open (`catalogueClosed`). Folder lists, Recent, search, the Trash and Info's standing for the own drive ask the crate (`children`, `all`, `place`). Never keep a copy of the tree here: the first move kept one, and every one of the 19 review findings it drew was in keeping the two in step (`docs/client-design.md`, "When to stop").
- This device's writes tell the crate at once, so lists move before the feed brings the change:
    - `adopt` notes the row a write got back (`noteWrite`, the crate's `note`). An older row of it the feed brings meanwhile doesn't replace it. A late answer for something the feed has deleted since is refused, and the vault lets go of it too. A write owes its item and folders to the next sync, since the feed bringing the same change later says nothing new.
    - `remove` hides the row: `trashed` for a trash (in the Trash with what is under it; a file trashed by itself inside stays restorable there), otherwise deleted for good or moved to another drive (gone, with what is under it). The feed's next change of it, or its deletion, ends that.
    - A restore of a row that doesn't open takes the trash back (`unhideWrite`); every other restore notes the row it got back.
- The feed lives as long as the vault. A build over a tree already built (after a key change dropped rows from `opened`) asks the crate to open those rows again (`reopen`), and owes them to the next sync (`catalogueOwed`).
- The device first (docs/fast-open-design.md, rules 1, 2 and 8; 2026-12-15):
    - Two reads of the workspace. `loadWorkspace` is the server's (out of reach, the copy kept in the mirror answers for reading, but stays unconfirmed and is asked again at the next read): writes, tags and other documents, Files and Finder's `changes`, rotations, shares and offline checks take it. `displayWorkspace` may answer with the copy kept here (`savedWorkspace`, its key apart), with no round trip, and asks the server behind it (`confirmWorkspace`). Only the catalogue's open and the store's first draw (`displayRootId`, `displayWorkspaceId`, `contents`' own-drive check) take it. Never under a suspended session.
    - When the server answers with another key than the copy's (`confirmed`), what didn't open under the old one is reopened and owed to the next sync's lists; a batch already chosen under the old key has its failures tried again (`workspaceKeyChanges`). Another drive altogether drops the copy's tree. A grant that doesn't open, or an answer for a session that ended or was suspended, is never taken in or kept.
    - Before each batch of rows opens, the session is checked (signed out here, suspended by a 401 anywhere): nothing more opens, and the session ends.
    - A build reads the tree from the mirror before it asks the server (the crate's first session), opens what the screens want first (`wantFirst`: the top folder, the folders shown since; Recent's rows, picked in the same read as the tree), then the rest in batches, and is `ready` then, unless a 401 elsewhere suspended the session meanwhile. Its pull follows in the same build task; a `sync` begun meanwhile waits for it and answers with its changes, or its failure (`catalogueBuildError`). One given up while it waits (or while its own pull runs) leaves the changes owed to the next.
    - The pull after the copy treats a session that ended, an account refused and a server too old as a build that asked first would: the copy stops answering (`failed`), and a server too old is said once (`catalogueBlocked`, `tellBlocked`). A refusal or a session's end, wherever it is heard (the workspace's read, the launch pull, a sync, a write's catch-up, a check between batches or before a report is taken in), goes through one helper, `withdrawCatalogue(because:)`; never decide it anywhere else. The screens say a refused drive in their list’s place, with Try again (`DriveStore.unloaded`, `UnloadedView`); what the person did says in an alert what didn’t happen (`report(_:otherwise:)`). The catalogue's reads (`catalogueChildren`, `catalogueAll`, `catalogueRecents`, `catalogueTrash`, and the device-first `contentsFromDevice`, `recentsFromDevice`, `wantedRecents`) go through `catalogueStands`: once the session is ended, removed or suspended in any process, or signed out here, they answer nothing and the first of them withdraws. Whenever the catalogue stops after it may have been drawn, the vault raises `takeCatalogueWithdrawn` once, and the store, which asks after every sync and at each step of the launch, drops the own drive's listings, Recent and search's pool (family listings stay). The next build that is ready again (a 401 the session route lifted) owes every live row to the next sync's answer (`catalogueRedrawOwed`), so what the screens dropped is drawn again though nothing changed on the server, and the store lists the folders it dropped again at the next pull that answers, changed or not (`owedListings`, `OwedListings`, `FolderRelist`), with any whose first listing the session's going out or a refused drive stopped (nothing of it on screen, so no withdrawal owed it). Each stays owed until a listing of it is shown; one found gone or trashed then (the server's answer, or the folder's standing: the catalogue's tree lists what a trashed folder holds, so only a live one is put back) is marked failed (`folderProblems`), closing its listing's number, so an older listing still out shows nothing, and the Move picker leaves it for the folder above (`MoveRecovery`). A withdrawal is told once until the catalogue builds again (`catalogueWithdrawalTold`): a read that withdrew it, then the build under way hearing the same end, clears the screens once. A read is refused, never asked of the server, while the session is out (`refuseEndedSession`: before `contents` resolves the workspace, before each page of `openListing` and the Trash, before Recent's feed read): a vault whose session ended here is unknown to the server's gate, which reads only the recorded verdicts. It runs again after each response, before anything of it is opened or indexed. Ended here (superseded: another session adopted, a sign-out) it throws `CancellationError`, whatever is also recorded of the session, so a store still on the old vault during an adoption says nothing; out only by a recorded verdict it throws the session's end. `AppModel.sessionEnded(refused:)` never suspends a session other than the one refused. A vault superseded here starts no build and no sync (withdrawing what was drawn first, so the store lets go of it; a sync waiting on its build hears a cancellation, never the session's end), its feed asks for and commits no page, and Recent's fallback ends on the session's end while it resolves rows. The mirror's writes (a feed batch, clearing another workspace, the saved workspace) run under the copies' lock while the session stands (`copySession.whileOpen`), so an account's end and the wipe after it come before or after them, never between. A session that ended between two batches is thrown as that (`runFeed` throws what stopped it), so the store's session-ended check runs.
    - The server's own refusal of the drive also takes the copy off the disk, before the memory (`Vault.letGoOfRefused`, `Mirror.forgetDrive`). No answer, a 5xx, a 401, a 403 or a 426 takes nothing from the disk. Each refusal is counted in the mirror in that transaction (`Mirror.driveRefusals`), so no process writes a workspace or a page it asked for before one, and a delete the disk refused is tried again before anything of the drive is asked for or read (`refusedCopyGone`), by the process that heard it, unless another took the copy since. The tags kept of the drive go in the same transaction, and its small pictures just before it, inside it (`ThumbnailStore.letGo`): when their file doesn't let go, nothing goes and the copy stays owed whole. One on its way then is neither kept nor shown (`Mirror.thumbnailsGone`). An open app compares the count before the catalogue answers (`refusedElsewhere`), so it lets go of a drive Finder's or Files' extension heard refused, and a sync compares it before it reads the rows. Rows opened before a refusal stay in memory for an open viewer or editor; a write after it brings them to the head first (`rowsOutlivedTree`). Kept files go by `Offline`'s rules.
    - Caught up (`catalogueCaughtUp`) means the last feed session got to the end: one cancelled (a 401 between batches, a mirror that didn't read) or ended short clears it, so the next write pulls first. A write refused while catching up (`CatchingUp`) was never sent and is transient: `Resumable.retryable`, the families' `unanswered`, the save runs' clean-ups and Files' errors (`serverUnreachable`) all take it for one to try again, so a queued upload keeps its sealed parts. A pull the server refused (signed out, refused, too old) is said as that.
    - The Trash answers from the catalogue only once a pull reached the end of the feed since the build (`catalogueCaughtUp`), and not while a session's rows are still opening (`catalogueOpening`), nor after an emptying until a pull begun after it is in (`emptyings`); before that it is the server's listing, which offline fails. A copy may lack what another device trashed.
    - Rows from the device are for display only until this session's pull reached the server's head (`rowsAheadOfServer`). A row may carry a key another device replaced meanwhile; a move that wraps it under the new folder is refused by the epoch it names, and a server from before that check would write it and the folder could never be opened again. Writes and feed sessions take one turn (`withFeedTurn`; a write's from preparing to its answer, nested writes inside it), so no write takes a key while a session's rows are half opened. A write lets it go while bytes move and no catalogue key is read (`outsideWriteTurn`): an upload's parts, sealing a background upload's parts to disk, and a copy's download. Its begin and completion hold it, so a sync or the launch's build waits at most one of those. A family upload waiting for a key change (up to half an hour) waits, and has the family checked, outside it too. Back from a foreground upload's parts, the rows are brought up to date again before the completion, as patiently as a part is sent. A build counts the rows as behind only once it holds the turn, so one asked for during a write doesn't refuse it; and a write pulls whatever became of the last build. Every write enters through `inWriteTurn` (`writing`, Trash and Restore of many, own tags, own links and shares), which first reads the server's workspace and brings the rows to the head (`catchUpBeforeWriting`, leaving what it changed owed to the screens), and refuses the write before anything is prepared when it can't (`CatchingUp`). The final gate refuses an own-drive write that would still go out on such rows, or on the saved copy's workspace, with the same error: never one that may have landed, so ending a share or link puts its grant back in the ledger. The Files and Finder extensions build no catalogue, so they never hold such rows.
    - Moves and restores to the top folder name the epoch of the key they wrap (`DriveAPI.Rewrapped`), which the server checks against the item's (`docs/fast-open-design.md`, rule 9). `Vault.rewrap` wraps a key only after it opened its own row's name record (`NodeView.opens(under:)`; the ledger does as much in a family folder), and `adopt` never files a write's answer under a key that doesn't open it. A `stale` move is listed again and wrapped once more; a restore is said, and the Trash read again. Tests: `MoveTests`. They name the row's change number too ([Kept keys and names](#kept-keys-and-names)).
    - `Mirror.bodies` reads a batch by the key up to 4,096 rows and scans the table only past that: a scan per 2,000-row batch read the whole drive each time.
    - `openCatalogue` returns once the tree from the device is ready; `buildCatalogue` once the pull is done too (the tests' way). `Build catalogue` ends at ready, before the pull, which has its own `Pull feed` marks.
    - A family folder has marks of its own (`FamilyMarks`): `Family rows`, from its screen to its rows; `Build family index`, its feed read from the start and opened; `Check family`, one check. They never name a family or a folder.
    - While the build opens, `catalogueChildren` answers a folder as soon as it and what it holds are open (`listingFeed`: built, whole, ready or building). Search, Recent's whole list, the Trash and Empty Trash still wait for `ready` and a whole tree.
    - `contentsFromDevice` and `recentsFromDevice` wait for those rows, batch by batch (`whileOpening`), and never ask the server. The store draws a folder from them before it syncs (`refresh(folder:)`, which also tells the feed the folder is on screen), and Home draws Recent before its top folder and the server.
    - Recent's early rows are the mirror's newest by `updated_at`, four times its 60 with every tie, picked before anything opens. They answer only if the live ones fill Recent on their own; otherwise Recent waits for the whole catalogue. Same order, size and folder collapse.
    - A built report lets go of every own row the tree doesn't show that the mirror has passed, not only a listing's from before the tree: a session cancelled between batches opened rows no report told of.
- Rows open in batches through the core's `openBatch` (`Vault+Batch.swift`; docs/fast-open-design.md, rules 4 and 6), as `open` would one at a time: the batch only opens; which rows, at which change, the stale and unread ones, the envelope suite, family ids and the keys each row opens under are decided on the actor, and the results filed there in one pass. A batch the screens asked for since the last one (`openWanted`: `want`, the build's first, Recent's pick) opens on the actor on the performance cores. Every other batch of 64 rows or more is decoded and opened away from the actor at utility QoS on two threads, then planned again: opened again on the actor if what the vault holds changed meanwhile (a key, or a newer row of one of them, which is kept), never filed under keys since replaced. A batch the core refuses whole opens row by row. A rotation (`Vault.rotate`) takes the feed's turn, as every write does, so no batch is away while it stages or commits keys. Tests: `CatalogueFeedTests` (`aBatchOpenedAwayIsNotFiledUnderAKeyReplacedMeanwhile`, `aNewerRowListedWhileABatchOpensAwayIsKept`, `aRotationAskedForWhileABatchOpensAwayKeepsItsKey`, through `openAwayFrom` and `whileOpeningAway`).
- The driver (`runFeed`) answers the steps inside `withFeedTurn`: read the state, ask a page, commit, read the rows, open the rows it names (batch by batch, with a turn for the actor's other callers between them), and the report.
    - It asks the server for at most `feedPage` rows, never more than the crate asks for. A test sets a small page.
    - A thrown error cancels the feed and answers it with a `Failure` (`Vault.failure`): not signed in is `signedOut`, not found or forbidden is `refused` (a 401, 403 or 404 by status too), a reply that doesn't decode is `malformed`, anything else `unreachable`.
    - A batch with a body that doesn't decode as a `NodeView` is refused before it is kept (`malformed`), as a whole page was before the crate: kept, it would stand under the cursor with nothing to open, and never come again.
    - A row is opened only at the change the crate named, every body read in one pass (`Mirror.bodies`). One the mirror now holds at another change is answered as failed, and an older copy of it stops answering for it. One this vault holds at a later change (its own write) is kept.
    - The mirror's reads are whole or nil: a read that stops early is a storage failure, never a tree missing rows under a whole cursor. A number past SQLite's signed range fails the commit.
- `settle` lets go of what a report says no longer stands where it can be shown (deleted, under a folder deleted for good, waiting for its folder), and returns what the screens should list again.
- A partial tree (opened from a mirror cut off mid-refill) answers Recent and search, but no folder listing (`catalogueWhole`): a kept folder's walk would take what it lacks for gone and delete its copies. The server lists folders until a sync makes the tree whole.
- A build fails only where nothing can be shown: no tree (the disk refused it), signed out, refused, a server too old for the crate (said as that), or no cursor yet. One cut off past its first pages keeps what it has and goes on at the next sync.
- Offline copies ask the server whether a file is gone (`isGone`): a row the tree no longer holds may only have been left out by a refill. `feedDeleted` only says an old copy's id was this drive's.
- The Trash answers only from a whole tree.
- Empty Trash in My files asks by the server's figures, read as the question opens (`askToEmptyTrash`), never by the list: its words and `trashUpTo` of that one reading are the `TrashShown` every batch takes (`emptyOwnTrash`), on the Trash screen and in Not enough room alike. A number is said only with the mark that goes with it; what came into the Trash or changed since stays, and nobody is asked for it by itself. After it, or after a part of it that went or may have (`TrashRuns.Drained.touched`), the Trash is shown only once it is read again (`TrashRead.stale`); figures that find nothing there take the listed rows off the screen and have the server asked (`Vault.trashFoundEmpty`). Figures read once more say whether anything stayed (`TrashWords.emptied`).
- `children(of:)`, `recents()`, `trash()` and thumbnails answer from the catalogue first. Shared folders (other workspaces) still go to the network.
- The store opens the catalogue after `loadRoot()` (which no longer waits for the identity), draws every list from it, ends `Open drive`, then joins the build's pull (`catchUpCatalogue`). A refresh draws from the catalogue, then calls `sync()`, then draws again. `catalogueVersion` bumps when lists change.
- The family folders' index (`Vault+FamilyIndex`) has a crate feed for each folder and keeps its sealed rows here beside the own drive's, so a later launch asks only for what changed.
    - Nothing from that copy is opened, found or drawn before the server's feed was read to its head in this run: a kept row may be renamed, moved or deleted since, or under a key replaced. Sessions take turns (`takeAreaTurn`): a poll and a kept copy's look pull the same feed.
    - `Mirror.confirm` marks the copy for the draw at launch (docs/family-fast-open-design.md 3.2, not built): only when the family's latest check was accepted before the pull and still is (`familyChecked`), and its top folder opened. Every page read takes the mark away.
    - A count per folder (`let-goes:` in `documents`) moves whenever a family is let go of, in any process; what was asked for before that is never kept (`letGo`). A refusal (`forgetWorkspaces(rows: false)`) moves the count and keeps the sealed rows; a removal, a folder the family no longer has and an unreadable record delete them.
        - A check says the counts it began with (`familyChecking`). A count that moved since says another process heard the family refused: the index is dropped, and nothing opens or is marked before a later check of this process is accepted (`AcceptedCheck`, which one without an answer leaves as it was). Asked at a pull's start and at the feed's head, since a feed with nothing new writes nothing.
        - A refusal the disk wouldn't take is owed (`refusalsOwed`) and tried again by the next check and before a pull.
    - Whoever has that count is a family's folder (`Mirror.isFamily`): the own drive's build clears every other workspace but those.
        - Like every write it goes by the mirror's generation: one opened before a wipe takes nothing of the next account's.
        - Rows the disk wouldn't delete are owed (`rowsOwed`): the record that names their folder stays until `rowsGone` says none is left, so the next check tries again. A mirror that didn't open at the start isn't an empty one: it is opened for the cleanup (`mirrorOnDisk`), and the rows stay owed while it can't be.
    - What changed and what was deleted is judged only once the feed was read to its head (`settle`), as the crate has it then (`Feed.place`): kept copies are deleted on that word. A deletion counts only if the feed went on from the page that named it; one heard halfway is remembered for the pull that ends.
    - A row the feed has newer than the one held (`waits`) answers nothing until it opens: not in search or Recent, not to a link (`unplaced`), and a kept file is `.unknown`. Where it is now is `Feed.place`'s to say, for what is inside it too. It is handed again with every pull, whether it didn't open, the mirror had moved on, its bodies couldn't be read or a key change made here dropped it (`dropRows`).
    - The first reading reports no changes, so every row a listing held already is judged by it (`settle`), and a row the index didn't open itself is always compared with `Feed.place`.
    - A refill leaves out a row that changed after where the feed stands: it is kept, and judged again at each pull's end until the feed is past it (`ahead`).
    - A row whose folder is missing or gone is never handed out: `areasRead` and `keptStanding` ask `Feed.place`, so it is not known, never not there.
    - With no mirror on its disk the phone keeps the families' rows in memory for the run (`areaMemory`).
    - Tests: `FamilyIndexTests`, `FamilyMirrorTests` (the store, two mirrors of one file as the app and the extension).
- The Files extension never reads the mirror's feed. It reads the server's from its own anchor (`changes(since:)`), where `resync` on any page is right: it answers `syncAnchorExpired`, and the anchor after re-enumerating is the head. Whether it moves to the crate is still to be decided.
- Tests: `CatalogueFeedTests` (the device-first ones use `setAfterOpenBatch`, which runs between two batches, and `pickRecent`). The family stub's sequence mode (`feedBySequence`) serves pages the crate accepts; its default mode, which pages by row index, does not.

## The photos' index

- `PhotoKeeper` (HushOSKit, `Photos/`) keeps this account's photos in step with the tree for Photos to draw from: the core's `PhotoIndex`, one for a space (docs/photos-design.md 4.2). Android's twin is `data/photos/PhotoKeeper.kt`, the web's `packages/drive/src/photos.ts`. What a photo is, its order and its sections are the core's; never decide them here.
- `PhotosStore` (App/Photos) starts it with a session and stops it with it, and only where the server has Photos switched on (`/capabilities`, remembered in the mirror's documents for a start without a network). Switched off, nothing of it is kept.
- The tree tells it what changed (`PhotoNews`, by the vault's table of opened rows and the feed's report), and it asks a few hundred rows at a time (`Vault+Photos.swift`). A folder that moved, was trashed or went is news of the whole tree, since no row below it changes; a folder read anew where it was is none. Its row may come with a listing before the tree has it there: the feed's report of the move says it once more.
- A walk of the whole tree ends (`walkEnds`, which drops what it didn't name) only if the tree was whole and could answer all through it (`photoFeed`, which asks the feed itself: `catalogueWhole` says only after a sync that a refill began in it) and no row waited to be opened (`away`). Otherwise it is walked again after a while, later each time.
- It is kept sealed in the mirror's database (`photo_index`, in parts of 1 MB), at most every ten seconds and as the app leaves the screen: what was read before a walk ended counts too, since every start walks the whole tree again. One that can't be read just now is tried again, never replaced: only a missing one begins an empty index.
- It goes with the rest of the drive's copy, and the folders it goes by (`photo-folders:`) with it: a sign-out, a refused drive (`forgetDrive`) and Photos switched off (`putPhotos`) delete them in the transaction that says so, and `keepPhotoIndex` and `keepPhotoFolders` write only while the drive wasn't refused since it was opened, by any process, and Photos is on. Never keep any of it in a file beside: everything the mirror does would have to be done a second time.
- Its look at the backup record (`foldersBackedUpTo`) notes nothing: that another device started the record again is said once, to whoever checks it.
- Nothing is done with a photo on the index's word: an action asks the vault for the row (`Vault.photo`, by its id and the version drawn). It answers only while the drive stands (`catalogueStands`), asked anew each time, those beside it (`Vault.photos`) too. A photo that has another version by the tap is left alone: the page draws the newest in a moment. One that lands between the tap and the opening opens as the newest.

### The page

- `PhotosView` (App/Photos) has its tab only where Photos is switched on (`PhotosStore.on`, remembered in the defaults with its server's address, past a sign-out); Settings moves behind the picture on Home then, so there are never six tabs. It draws `PhotosNow`, a whole timeline at once, one drawing at a time: one under way is finished, then the newest is drawn. "No photos yet" waits until nothing is left to be read, except what can't be read just now. What comes in while a finger is down, the page moves or a photo is open over it waits (`PhotoGridView.take`).
- How many photos stand in a row is `PhotoSize`; two fingers go from one to the next (`PhotoPlaces(…pinchedTo:)`, `grip`, `hold`, tested) and `letGo` puts the page at a size's own places. Below 64 points nothing is written on a tile, and while tiles that small fly by, or fingers hold them, only pictures already on this phone are drawn (`PhotoAsks.fetching`).
- `PhotoGrid` is a `UICollectionView` with a layout of its own: every height comes from the months alone (`PhotoPlaces` in HushOSKit, tested), so a jump of ten years lays out one screen. Put the page back by the photos that were looked at, never by its offset: photos come in above them.
- `PhotoAsks` (HushOSKit, tested) decides which picture is fetched, how many at once and when one that failed is due again. `PhotoPictures` holds them decoded, about three screens of them, and never lets go of one on the screen or right beside it (`PhotosHeld`).
- `DateHandle` stands in for the scroll bar from two screens on. VoiceOver has it as an adjustable control that goes a year. It answers to VoiceOver faded too (`point(inside:)`): otherwise the cursor falls on what is behind it after a step.

### Which photos still have to go up

`HushOSKit/Photos/PhotoFinder.swift` decides it with the core's rules (docs/photos-design.md 3.5; Android's `PhotoFinder.kt` is its twin). Nothing calls it yet. Its list of what this phone sent is in the mirror's `photos_*` tables, over a connection of its own (`Vault.photoStore`), so the reading of a large photo never holds up the vault; every write to them goes through the session's gate (`Vault.copyGate`). Fingerprints are kept there only under a random key made on this phone, in its Keychain. That key names its account and is made only while the account is signed in, under the wipe's own lock. What a file holds is kept by its version (`photos_read`), when it is read, sent or found: never taken from the photo's own row, which goes on to other bytes. Files read to compare them go through `Vault.readThrough` and are never written to disk, a few in one look and only while the finder's `mayRead` says so: it is the rule for uploads (the core's `backupHeld`), asked before each piece. A photo whose file wasn't read is `PhotoFound.compares`: never count it as backed up or as waiting to go up. `Vault.photoTree` is the one place that says what a folder has: nil unless it was brought up to date now and is whole by this vault's own keys. Rows that didn't open, or wait for a folder that never came, are in its `shut`, and a photo of about their length isn't sent (`PhotoFound.mayBeThere`): never leave such a row out in silence.

- What may be there already is in `photos_asked` with its keyed fingerprint, until the person says "Back up anyway" (`PhotoList.anyway`). The yes is for the very `AskedPhoto`s the screen was given and stays until the photo lands: hand a screen's own list back, never one read anew.
- `Photos/BackupSeen.swift` keeps what a run found for the screens. `BackupWatch` follows the run: `listed`, `told`, `ended`. It is kept by library (`PhotoLibrary.source`), as are the questions and the photos held back: nothing one library's run finds, or tidies up, speaks for another that goes to the same folder. “It’s still on this phone” is said only of what the library has under the mark it was read at last. `BackupFound.says()` is the one place that turns it into what is said (Android's twin is `BackupSeen.kt`).
- `Photos/BackupDesk.swift` is all the backup screens ask for and change: what turning on takes, where photos would go, who can open it, the choice, the older photos, off. `pass` sends. The screens (`App/Photos/BackupPages.swift` over `BackupViews.swift`) only draw it. `PhotoBackup.open` is false: nothing in the app leads there.
- `Photos/BackupPasses.swift` says when a pass begins, and has the tests (`BackupPassesTests`): what happens comes in (`use`, `look`, `changed`, `ask`, `phone(is:charging:)`, `photosChanged`, `sent`), passes come out, one at a time. `PhotoBackup` in the app (`App/Photos/BackupPages.swift`) only hands on what iOS says, so decide nothing there: the app target has no tests.
    - What happens during a pass sets `again`, and the end of the pass looks at it. New photos are heard of by the run that goes on (`BackupTurn.newer`).
    - A turn waits in one place, `BackupTurn.rest`, in the middle of a run as before its next try, and its rules stand there. Everything that happens goes through `BackupPasses.wake`, which ends that wait, or makes the next one none where the turn is at work. Never let a pass wait by a sleep of its own: nothing would wake it.
    - Only a change for the better of network or battery starts one (`phone(is:charging:)`). A pass that had to stop for either returns false and nothing waits: never make its return depend on a count of tries. The charger starts one only where the last pass left something for it (`BackupTurn.needsPower`): say so wherever something is left undone for want of `phone.charging`.
    - `BackupTurn.mayWork` is the one word for whether a pass may work now: it wasn't stopped, the app isn't locked, and this version is served. `DriveAPI` and `Auth.request` ask it before every request made in a pass (`BackupTurn.current`), so a new request needs no look of its own. Whoever is about to read or seal asks it: at each piece that comes from the library (`OpenLibrary`), before each part that is read and again before it is sealed, and after each wait: iOS may have stopped the app there and woken it hours later, with nobody told that the lock's time is over. What is marked `left` then stays for the next pass. Ask once more between the last part that is sealed and `PhotoCarrier`: only what iOS has goes on. A stop is kept on the turn for good, since a task that a pass begins takes `BackupTurn.current` along and isn't cancelled with it: never begin one to finish a pass's work. A task that others may wait for too, or that outlives the pass (the vault's read of the workspace, the opening of the account's keys, the catalogue's build, a family's turn in `FamilySync.exclusive`), begins in `BackupTurn.apart`, or the screens fail with a pass that was stopped.
    - `sent` (iOS woke the app) and `left` (it left the screen) end when the run comes to rest, which is where it waits for iOS alone. Off the screen a pass works only from one rest to the next, holding iOS off itself (`BackupTurn.goesOn`, after every wait; `BackupTime`): something else may keep the app running, and iOS stops it without asking the pass. That time is one value on the turn (`gives`, `BackupTurn.goes`): what gives it back, and until when. A rest ends it in the same step, so what goes on next asks anew; never count on time from before a rest. After a wake no time is asked for past that wake's end (`woken`), however much iOS names, until the next one or until the app was on the screen: with less than `least` of it left nothing is begun. Time that iOS gave before is good until its own end, also where a shorter wake comes meanwhile: iOS is held off for it by itself. Out of time off the screen, or once iOS takes the time back, the pass is cancelled: iOS ends an app it stops while it holds a file of the app group.
- **Older photos** (`photos_older`, `PhotoList.older`): where the account backed up before, or another folder is chosen, those on the phone at Turn on wait for the person's answer. "Only new ones" and Today keep them on the list, switched off. They go by the photo's id and not by its date: an old photo saved to the phone tomorrow is a new one. One whose files Photos hasn't named yet can't be listed, and is put there by every name it may have (`PhotoLibrary.unlisted`).
- What is chosen before Turn on (`BackupDraft`) is gone once backup is off. A record that can't be used (`BackupSaved.wantsNewRecord`) is begun anew from the setup too, asked first.
- `Photos/PhoneLibrary.swift` is the phone's own Photos library, the only file that reads it. An edited photo is two to backup, and one taken as RAW with JPEG too: ids with ` original` and ` raw`. The plain id is the photo as Photos shows it. Which file that is, `Its` says, and only that has tests: no test has a library.

### Sending photos in batches

`Vault+BackupUploads.swift` begins up to 50 at once (one request each call, so the caller has them on its list before the next), seals each one's bytes to disk for the system to send, and finishes up to 50 at once (docs/photos-design.md 3.3 and 3.9; Android's twin is `BackupUploads.kt`). Nothing calls it yet. Only through `uploads/begin-batch` and `complete-batch`: they alone hold an upload to who the person agreed may open the folder. A server without them gets no photo, and the single routes are never tried instead. What the server says of a file is read by the core (`backupNotBegun`, `backupNotLanded`): an upload it kept is finished later as it is and never let go of, and an answer that didn't come gives up no byte. Only `begun` and `completed` count, about the very file that was asked for; anything else is no answer; a file made just now has to be there at the version that was sent. One that is let go of stays on the caller's list until the server said so (`dropBackup`). A drive that isn't the person's own has to be proven a family's first. `BackupUpload` is what a list on disk may hold: the photo's own key and name are in it only sealed for this account (`waitingPhotoSeal`). One held because its folder's keys changed is given new ones from that (`attach-batch`), as a new file of the same version and bytes; `keep` puts the new file's id on the list before the server is asked.

`Photos/BackupRun.swift` is one run to one folder (docs/photos-design.md 3; Android's twin is `BackupRun.kt`). A Live Photo is one `PickedPhoto` with two files (`PhotoRef.video` is the video's role), one name and one number (`PhotoHalf`). Neither half goes up without the other: rows of a pair name each other (`WaitingBackup.other`), a row whose other one is gone is let go of, and the picture becomes a file before the video is asked for. No video becomes a file without the server's word that its picture is there (`withoutTheirPictures`, asked by `finishBackup` right before every request that makes files, repeats too). A video whose picture has one already, as after an edit of only the video, goes with a new number, and asks all the same. Only a half whose other one HushOS has already (`PhotoFinder.kept`: the server has to say "there", in the Trash or thrown away; any other word goes through the core's rules for losses), or whose video Photos doesn't hold, goes by itself. A pair whose video may tell a place its picture doesn't is remembered in `photos_held` with its marks and keyed fingerprints; `backUpAnyway` lets those very bytes go: it takes what the run handed out with the photo (`BackupStands.held`), and nothing where other files are held back by now. iOS sends, not the run: photos are sealed ahead, up to 200 and 500 MB, and handed to a `BackupCarrier`, which knows over starts of the app what it was given (the app's own, on its background `URLSession`, comes with the switch). A video over 64 MB (`backupIsLarge`) is never copied (docs/photos-design.md 3.8): it goes after every photo of a round, and isn't even read before (`PhotoFinder.find`'s `later`). Each has a turn of its own, those partly there first and then those of the month's reading, which moves on after each: read, begun, and sent a wave of parts after another (`sendLarge`, `backupWave`), each read straight from the library (`PhotoParts`) and sealed only if it has the hash the first reading gave it (`LargeBackup`). Its row's `large` says how far it is, for as long as parts are missing, and which library it is from: another picked folder can't say that it is gone. Only `UploadOver`, the server's own word, gives up its parts. `PhotoLibrary.file(of:)` gives the file a wave is read from; where there is none, the wave is cut from the stream. Every photo begun is a row of the mirror's `photos_waiting` until it is a file or is let go of, for nothing else knows of its upload. A run looks at those rows first: what iOS has sent is finished, what it still sends is left alone, and a row it knows nothing of is let go of and its photo found again. A row says `left` before the server is asked to let go of its upload: from then on nothing finishes it, and the next run only asks again. `finishBackup` asks whether the folder is still chosen, and who may open it, before every request that makes files, also a repeated one. What this phone chose is read from the disk each time (`backupKept`), never from what one vault remembers, and `chooseBackup` writes it in the same turn as the record (`backupTurns`), marking in the same write what waits for a folder that was taken out as `left` (`Mirror.putBackup`, which throws when the disk refuses, before the server is asked). Each time a folder is taken out counts (`Mirror.photosChoice`): a run and its rows carry the number they began with, so nothing of theirs becomes a file once the folder is chosen again, also a row written only then. So a run may be cancelled anywhere, and never drops what is on its way as it goes.

`Photos/PhotoCarrier.swift` hands the sealed parts to iOS, on a background session of its own (`com.hushos.app.photos`), and `Photos/ThisPhone.swift` says what the phone's network, battery and free space are.

- Beside the parts of each upload (`local/photos-out/<upload>/`) lies `carried.json`: the addresses, which parts are there, the session they were sealed in. Closing the app from the app switcher takes every task from iOS, so each question what became of them (`carried`) gives iOS again whatever it hasn't got. Of what an earlier process gave, not in the first five seconds (thirty where iOS started the app for it), nor before iOS said that it is through (`quietUntil`): parts that got through meanwhile are told of only then, and would go twice. What had to wait goes by itself then (`goOn`): behind the app's lock no pass asks for it. It is the turn that counts: the next parts of a large video go as the same upload, and at once.
- A task is named after its upload, a turn and its part. The turn changes when an upload is given anew or the mobile data setting changes, and an answer from an earlier one counts for nothing.
- What can't be read is no answer: `carried` is nil where the folder can't be listed, an upload whose list can't be read is `going` and never `lost`, and `Vault.backupKept` throws. The word on mobile data lies apart (`local/photos-out/mobile-data`, there while it is allowed), for a start nobody has told yet.
- The addresses of one upload run out together: that is one miss, and one question for all of them. After 30 misses an upload is `lost`.
- `cancelAll` ends it with every other transfer. A tag that was ended is never taken again, and nothing goes out for a session that isn't the one in use now.
    - A session that is refused or replaced stops what iOS still has at once (`stopOthers`), and what is there of each upload is kept until that session is good again.
- New addresses are asked for one upload after another, beside what iOS says of the parts. A question nobody answered is asked again after 15 seconds, then after twice as long each time, a quarter of an hour at most. While this version isn't served any more (`AppUpdate.owed`) nobody is asked.
- iOS is told that the app is through (`woke`) only after `whenHeard`, where the next wave is to be made. All of it has one end, 25 seconds after iOS woke the app (`limit`), or after the first time where it woke it again before that. While the app still runs iOS doesn't wake it for the last part: then the carrier says so itself (`lastSent`).
- Not seen on a device yet: the tests use an ordinary session with answers of their own (`PhotoCarrierTests`).

## Sync, sharing state and Info

### Signalling Files

- The app signals Files after every live sync that changed something, so changes from other devices reach the Files location without a local write.
- A queued upload signals its folder as it lands (`BackgroundTransfers.land`).
- Every folder signal goes through `FilesDomain.signalFor` (the app's `DriveStore.signalFiles`). It picks a family folder's family location over the drive's, since a background launch may finish it before any screen and its sync exist.
- Nothing signals while the app isn't running. A change made elsewhere reaches an open Files location only once the app syncs.

### Who can open what

- `DriveStore.sharing` comes from `/shares/mine` and is asked again through `SharingRefresh` (HushOSKit):
    - at once after every restore (one row, many, a trash's Undo);
    - on reconnecting;
    - after a sync that applied a change in the own drive, at most once per 10 s, with one load at the interval's end.
- Why restores always load: the server leaves trashed items out, and a change can't say it was a restore.
- `sharing` is replaced only when the marks changed.
- `sharingVersion` moves when what the server lists changed (`SharingRefresh.listing`: share ids with roles, link ids). The marks miss a link replaced by another.
- By me is one row an item (`Outgoing` in HushOSKit, the web's sentence). A tap opens the item, as in With me; who can open it is in the row's menu.
- Shared reloads By me on `sharingVersion` through one `.task(id:)`, only while its tab is on screen.
- Tests: `SharingRefreshTests`.
    - A restore loads even when the sync brought nothing.
    - One load per sync with changes, none without.
    - At most one per interval, with one at its end.
    - A restore is never held and answers a change waiting for the interval.
    - Requests during a load get one load begun after them.
    - By me follows the listing, not the marks.

### Info beside the list

- Info (`DriveStore.infoBeside`, HushOSKit's `InfoFollow`) follows the vault's rows, never the lists' caches.
- Photo details (HushOSKit's `PhotoDetails`, `Vault.photoInfo`; `PhotoDetailsView`), one row in Info: read by the core by range only once opened, cancelled when the screen goes, held in the screen's state alone and under a `PhotoHold` taken before the read: its folder let go of or proven a family's stops the read, and `ArchiveSessions.familyClosed` (by the hold's `identity`) drops what is shown. A kept copy is opened with the hold, a family's with what was kept as that family's (`ArchiveSessions.keptCopy`, its `Offline.Hold` in the scope), as a kept zip is.
- `Vault.standing(of:)` walks the item's folders in its own workspace and says one of:
    - live;
    - held: trashed, or a trashed folder above it;
    - removed: it or a folder above confirmed gone;
    - absent.
- Removal is `Vault.remove`: exactly one workspace's ref, used for trash, purge and feed tombstones, marked in `removedRows`. `forget` only drops a row to be read again.
- `InfoLookup.decide` is Android's `infoLookup`: close on a confirmed removal or a share no longer listed; show a live row; close a held one; keep the last row while it is only absent.
- The store looks again after each trash returns (`followInfo`), since the lists drop rows before the vault marks them gone.
- Nothing that only closes Info may change what the vault holds: no evictions, no re-opens. The children route leaves trashed rows out, so a listing is no verdict on what it doesn't name.
- A received share has no feed here. Its item missing from its own folder, listed afresh, closes Info on the lists alone (`InfoFollow.missing`, main's behaviour), and the vault keeps the row.

## Sign-in, sign-up and recovery

- Change password and delete account run through OPAQUE in the core.
- Every password typed for an account that exists goes through `TypedPassword`: sign-in, Change password, Rotate account key, Delete account, Devices and two-step.
    - The web cut passwords at 128 UTF-16 units until December 2026, so a longer one that is wrong as typed is tried once more, cut the same way (`passwordAsBoxHeld`, in the core).
    - Only a wrong password gets the second try: a limit, a lost connection or a second step says nothing about the password.
    - Use `Opened.password` for the rest of the step, never what was typed.
- A password change or key rotation ends every session on the server, so the sheets sign in again with the new password themselves.
- `Account.swift` rotates the master key and reads the recovery key.

### Two-step sign-in

`docs/two-step-design.md` 3 to 6 and 12. `TwoStep.swift` in HushOSKit holds the requests and the rules; `App/Account/TwoStepPages.swift` what Settings shows, `App/Account/TwoStep.swift` the sheets that change it and the step's fields. Passkeys and security keys: `Passkeys.swift` in HushOSKit, `App/Account/PasskeySheet.swift`, and their own list below.

- `Auth.startSignIn` sends `twoStep: 1` (`Auth.finishBody`) and returns `.signedIn` or `.step(PendingSignIn)`. What the password opened waits in `PendingSignIn`, in memory, for `Auth.answerStep`.
    - It is dropped six minutes after it arrived (`PendingSignIn.dropIn`, `AppModel.awaitStep`), counted on `ContinuousClock`, never against the step's `expiresAt`: a phone with a wrong date must still be able to sign in.
    - `Auth.signIn` is for callers with no step screen (the Files sheet, a new account): a step there is "This account asks for a second step. Open HushOS and sign in there."
- The core reads every reply (`signInReplyRead`, `stepChangeReplyRead`). A reply that is not the server's answer is `StepError.lost`, never a sign-in; so is the session's body without its cookie.
- `StepOutcome.after` says what the step screen does with a failure: ask again, narrow the methods, go back to the password, or offer the same answer again. `StepUp` is the same for a step inside a form. Change these with their tests (`TwoStepTests`).
- The step screen (`SignInStepView`) is pushed on sign-in's own stack while `AppModel.pendingStep` is set. Back is "Start again".
    - Signed in already (after this phone's own password change or rotation), `AppModel.awaitStep` goes to sign-in first, keeping what the phone holds.
- The code field is `.oneTimeCode`. Codes, the key and backup codes are monospaced, copied to this phone only for two minutes, and hidden while the screen is recorded.
- The phrase is signed in the core (`twoStepPhraseSign`); only the signature is sent. It is typed in `PhraseEntry`, as in recovery, wherever a step asks for it.
- Change password, Rotate account key and Delete account hold a `StepUpModel` and show `StepUpSections`. No `keepSession` is sent.
- A rotation and a phrase reset end the same way (`Reset`; `Auth.rotateKeysKit`, `Auth.recover`): what the last request answered, what the sign-in with the new password showed, and what to show.
    - Once the last request has gone out, nothing that fails may cost the new phrase. Keep it that way.
    - That sign-in (`Auth.proved`, tried twice) answers its second step with the phrase just made, so nobody is sent to a step they need unseen words for.
    - The new words are withheld only when the server answered a refusal (a 4xx in its own words): then, and only then, `notReset` or `notRotated` is said after the server's reason (`Reset.refusal`). Once the request has left without one they are always shown (`Reset.settle`): a look that found the account as it was is not proof, the commit can land a second later.
    - Whether they are shown as the account's or with "keep both" (`certain` false) is judged by the salt this change generated, never by whether the sign-in worked and never by version numbers: the session envelope's `wrappingSalt`, or the step's `phrase.wrappingSalt`, is this change's only if it was made. Another salt ends the probe's session unstored and leaves the step unanswered.
    - A rotation's look can sign in on the account as it was (the password is the same): that session is kept (`Reset.Proved.unconfirmed`), the person stays in the app, and the words are shown with "keep both". A reset's is ended.
    - Nothing after the last request may throw but an answered refusal; what the phone remembers is written best effort (`Auth.rotated`), and only while that account is still the one signed in (`AccountWipe.ifHere`).
- Rotate account key shows the new words before a sign-in only when no session came of the rotation's own (`RotatedKeys.user` nil). `CheckWordsView(records: false)` checks them without a session, and `AppModel.signIn(holding:)` answers a step that names them. Stopping the app while they are held loses them.
    - Words shown with no session (after a rotation or a reset) say what the web's panel does (`apps/web/src/components/account/new-phrase.tsx`), from `StepWords.newPhrase…`. Change the wording there and on the web together.
- `OwnChange` (`AppModel.ownChange`) is what mutes "You’ve been signed out" for this phone's own rotation: raised before the request (`begin`), dropped on failure, held while the words are up and the sign-in after is out. `signedIn` clears it.
    - `CheckedWords` (account, server, the phrase's own `recoveryVersion`) is what a check made without a session records at the next sign-in, and only for a matching one: judged by the session it is recorded under, never by whom the sign-in answered for, since Files can store another meanwhile.
- After a reset that gave no session, the words are shown all the same and sign-in follows (`AppModel.recoveredSignedOut`): the app leaves the session it showed (another account's is signed out) and opens sign-in with the recovered address filled. A reset nothing could confirm says `resetUncertain`, and then `signInAfterUncertainReset`.
    - From the reset's request until its words are saved, a sign-up or reset link waits (`AppModel.resetHolds`), as one does while an account is being made.
- Backup codes are shared through `CodesShare`, whose sheet has no Copy: Copy on the page (`copyBriefly`) is the only way they reach the clipboard.
- `TwoStep.confirmAuthenticator` takes only the server's two answers (`TwoStep.confirmed`): `{ backupCodes }` turned the step on, `{ replaced: true }` replaced the app, or added it beside a key (`AuthenticatorSheet.Mode.add`, said as "Authenticator app added."). Anything else with a 200, `{}` included, is a lost reply: the sheet says it can't tell whether the app was added, and the settings are read again.
- A lost change says what is unknown, in the web's sentence (`StepWords.lost(whether:)`).
- The other replies are read the same way, by the web's readers: `Auth.done` (`{ success: true }`), `TwoStep.enrolment`, `TwoStep.removed`, `TwoStep.codes`. Turning the step on without codes in the reply is lost too.
- "Remove my 2 other devices" (`OthersOffer`) is offered, ticked, with the password whenever the step is turned on. The list of devices only words it: no number when it could not be read, and no box when it shows none, when the removal is asked for all the same. The device that approves is never counted; never when the app is replaced. The codes show first; the removal runs behind them (an unstructured task), Done closes the codes meanwhile, and a failure is a notice.
- A copied key or set of codes leaves the clipboard after two minutes, as the recovery phrase does (the pasteboard's expiry, this phone only). The key is not selectable text: Copy key is the only way it reaches the clipboard.
- What a refusal withdraws is `StepOutcome.left`: a paused app, the app; a spent budget (`step-limited`), both kinds of code together (a passkey or security key, another device and the phrase stay, in the order offered: none is counted in that budget); `step-unavailable`, only the method that was tried.
- Password re-checks go one at a time (`PasswordTurn` (HushOSKit)): the removal of other devices behind the backup codes, and whatever password action the person starts meanwhile, never overlap. `PasswordTurn.take` gives the turn back and throws when its task was cancelled while waiting, and gives up after a minute's wait (`StepWords.tookTooLong`).
- Settings › Sign-in and security › Two-step sign-in (`TwoStepView`) is, off, the ways to turn it on, and, on, a row for each way with what it is now (`TwoStepStatus.value`) and a page behind it (`TwoStepWayView`), the backup codes and the recent activity. Its sheets are on Settings' own stack (`twoStepSheets`), so a page that goes away while one is open doesn't take it along. A page shows `TwoStepSettings.current`, never `status`: that is nothing after a change until the settings were read again (`PageRead`: `finish` asks with `changed`). The backup codes carry the kit's mark (`RecoveryKit.mark`), so Save to HushOS isn't offered for them, and count as kept only by `RecoveryKit.kept(by:app:)`, as the kit does. It shows nothing on a server that has two-step off (`TwoStep.status()` is nil for 501).
- "Open in authenticator app" opens only an `otpauth://totp/` address (`TotpEnrolment.link`).

#### Passkeys, security keys and the default

`docs/two-step-design.md` 3, 6 and 12 ("What was built"). The web is the reference for behaviour and wording.

- Native only for the host the build is associated with: `passkeysUsable(serverOrigin:linkHost:)` is https and host equal to `Passkeys.linkHost`, no other port.
    - The link host is `HushOSLinkHost` in the app's Info.plist, from `HUSHOS_LINK_HOST` (the build setting the `webcredentials:` entitlement uses). The extensions carry none and name no key.
    - On any other server (self-hosted, localhost) the app names no key, so the server never lists one. Settings still list keys, with their name, Remove and Ask first, no Add, and `StepWords.keysInBrowser`. The browser path for self-hosted servers is not built.
- `twoStepMethods` (`StepMethodsField`) goes with `login/finish` and `two-step/challenge`, beside `twoStep: 1`, which never changes.
    - Sent only to a server whose `login/start` advertised it (the core's `stepMethodsAdvertised`). Refused with 400 or 422, the same request goes once more without it.
    - The advert is kept per server origin in `state/step-methods.json` (`StepAdverts`), written once the session is stored, wiped with the account. Never seen (a session from before this build): sent once, and a refusal remembered, unless the request is refused without the field too. A remembered "does not read it" is believed for a day (`StepAdverts.noFor`), then the server counts as never seen again: it may have been updated since.
- A step's methods are the server's order, never reordered (`StepOffer.methods`). At a sign-in each way is a page whose title says what to do (`StepMethod.title`), and Use another way is a page of rows (`WayRow`, `needs`). Back from a way picked there is the rows again (`SignInStep.picked`), and asks nothing; in a form that changes the account the same rows open in place.
    - The app's code is typed in six cells (`CodeCells`, the sign-up code's too). At a sign-in the sixth digit sends it (`SignInStep.typed(code:)`), a refused one empties them, and Try again appears only for one that got no verdict. A change to the account is always sent by its own button.
    - A key is offered only with its `keyRequest`, on a phone that can use one for this server.
    - The line above the fields is `StepOffer.note`: update, or usual way, never both.
- At a sign-in the step starts its default by itself, once (`SignInStepView.start`): the key's sheet (a closed one says nothing) or the request to another device. Elsewhere the system's sheet opens only from a press. `SignInStep.press` and `StepUp.prove` return a `StepSending` and ask nothing; `StepSending.answer(key:)` asks the key, and is called by `AppModel.answerStep` and `StepUpModel.answer` inside the button's task.
    - A closed sheet, or no key, is `KeyUnused`: nothing is sent, and the step or setup stays. Keep it that way with its tests.
    - A lost reply keeps the key's answer and sends the same one again (`SignInStep.lost`).
- `PasskeySheet`: one `ASAuthorizationController` with a platform request and a security-key request, for an assertion and for a registration.
    - Both are held to the session they were asked under (`KeySession.held`, by the session's tag): signed out, or signed in as someone else, while the sheet was open, the key's answer is `KeyUnused` and nothing is sent. The web does the same with its lock count.
    - `KeyAsk` and `KeyMake` (HushOSKit) turn the core's base64url into the `Data` the providers take; `KeyAssertion` and `KeyRegistration` are built from the raw bytes handed back.
    - The security-key request names only keys that reported `usb`, `nfc` or `ble`, or nothing. It is left out when there are none: a request that named no key would take any.
    - Registration asks ES256 only, no attestation, no resident key, no user verification.
- Settings rules are `TwoStepStatus` (`choosing`, `asksFirst`, `canAskFirst`, `value`, `deviceNote`, `canAddKey`, `keyNotes`). A kind is `Asked first` when the server names it or it is the only one; the `Ask first` switch is there only while there is a choice, and can't be turned off, only turned on for another. `keyNotes` only says why Add another is not there (ten keys, or a server this iPhone can't make a key for). The cautions are on hushos.com/security. `GET two-step` always carries `?methods=` (`TwoStep.statusPath`).
- Adding a key (`KeySheet`): `TwoStep.startKey`, the sheet on the press of Add, `TwoStep.addKey`. A server refusal (`KeyRefused`) or a lost reply goes back to the password; a closed sheet keeps the setup.
- Not checked on a device: the system's sheet itself, for a passkey or a security key over NFC or USB. A simulator cannot run it against localhost. What a real iPhone signed in to hushos.com must show: both ceremonies complete, the server takes the answer, and a closed sheet leaves the step.

#### Approve on another device

`docs/two-step-design.md` 12 ("What was built (item 2)"). `DeviceApproval.swift` in HushOSKit holds the order of the requests and every check, and what holds the answer sheet (`ApprovalAnswer`); `App/Account/DeviceApproval.swift` the panel, the list and the sheet. The cryptography and every reply's reading are the core's.

- Asking (`DeviceAsk`): the commitment goes first; the key and nonce are revealed only on `opened`, once; the step is answered only with an approved request (`answered`). `step-pending` keeps waiting and is never an error or a wrong answer.
    - A reveal refused with 409 came too late: the request had moved on since the look. One more look says where it stands (denied, replaced, or an earlier reveal had landed); the refusal is said only while the request is still open.
    - At a sign-in whose default is another device, it is asked as the step opens. Otherwise only from a press: the step's button (Use another device) or choosing it under Use another way. Opening a form never sends a prompt. The form's own button then sends the change with the approved request (`StepDraft.approved`, good for its own token only).
    - The key: `StepDeviceKey`. A sign-in that sent its device proof asks with that key; one that sent none makes a key before it has a session and registers with it (`Auth.registerDevice(made:)`). A change asks with the stored key (`DeviceApprovals.ownKey`), and names `device` only when there is one.
    - `twoStepMethods` always names `device` at sign-in (`Auth.namedAtSignIn`).
    - Once approved, the approval is the step's until the step refuses it (the web's `afterRefusal`; `StepOutcome.keepsApproval`). An answer the step never judged keeps it: no reply, a lost one (a 5xx without the step's code), the address's own 429, `step-pending`. A refusal the step gave drops it.
        - At sign-in: `SignInStep.approved` as the answer goes out, `deviceApproved`, and `sendsAgain`. The button reads Try again and sends the same request id; the panel says Approved. `SignInStepView` asks the other device only while `sendsAgain` is false: each request is one of the day's five.
        - In a form: those failures are not the step's (`StepUp.failed` is `.notStep`), `draft.approved` stays and the form's own button sends the same change. A refusal of what the change carried (`step-wrong` included) clears it, and `StepUpModel.failed` lets the request go.
- Answering (`ApprovalAnswering`): holds the request as first listed, before this phone opened it. A reveal that is not that commitment, or a scanned code for another request or commitment, ends it (`mismatch`) with nothing signed. Only the exact typed code is signed; anything else ends it (`wrong-code`). The account id signed over is the phone's own, never the list reply's.
    - Nothing typed is enough in two cases only, decided in `ApprovalAnswering.check`: after a scan of this very request, and for a request that turns the method on (below). Keep it there, with `noOtherRequestIsApprovedWithNothingTypedAndNothingScanned`.
    - The sheet's own order is `ApprovalAnswer` (HushOSKit): its phases, and what holds it. Waiting for the other device's reveal is not `sending` and holds nothing: Cancel, a swipe, Deny and This wasn’t me work through it. Only an approval or an ending that is out holds the sheet.
        - Cancel or a swipe only closes the sheet, in every phase: nothing is sent and the request stays in the list, as on Android and the web. Only Deny and This wasn’t me end a request; one nobody answered runs out and is counted then.
    - The 32 bytes it opens a request with are its own: made here after it saw the commitment, and kept in `ApprovalMemory` (in memory, with the request as it stood) before they are posted. Never fill them from a reply or from the list.
        - The reply to `open` must echo them: another value ends the request (`ApprovalProblem.changed`).
        - A request listed as already opened (`approverKey`) that this run holds no value for (the app was restarted) is ended without an `open` (`ApprovalProblem.restarted`).
        - Opening again in the same run sends the same value and keeps the commitment seen before the first open.
        - Once ended for any of these, the same `ApprovalAnswering` opens, looks for and signs nothing more.
    - What is asked is `ApprovalPrompt.asks()` (HushOSKit), for the sheet's title and Devices' rows: the core's `approvalAsks` with the prompt's `selfNamed` and the day from `deviceAddedAt`, worded by `DayWords.day` ("14 Nov", the year when it is another one), nil when there is none or it is no instant. The core decides whether the day is said.
        - A device the account does not know reads "a new device calling itself “…”"; a device of an account with no step yet reads "a device calling itself “…”, added 14 Nov".
        - `chosenLine` is shown under the sheet's title when the asking device named this phone.
    - `ApprovalInbox` (HushOSKit) waits for a registration of this phone still out, whose key it needs, and reads the list when the app comes to the front, every five seconds while Settings is on screen, and when a push is shown in the foreground. Home's first row and Devices' rows open `ApprovalSheet` (MainView's sheet).
        - It asks only the approvals routes, on any server. It never follows `TwoStep.status()`'s nil (501): an account that has the step is still asked for it where setup is off.
        - Everything it holds is one session's (prompts, the request being answered, each request as first listed, `ApprovalMemory`). `load()` and `answer()` drop it all the moment the keychain's session is another one, before the in-flight guard, and a reply is used only for the session it was asked under.
    - `PromptLimit`: ten prompts a day for each class of sign-in and five for step-ups, counted by the core, kept in `state/approval-prompts.json` (wiped with the account). Counted only after the reply is known to be the current session's.
- Settings: `TwoStepStatus.showsDevice`, `deviceNote`, `canTurnOnDevice` (needs a device in `approvers`); Turn off is `RemoveMethodSheet`.
- Removing a method says what it does first. While it says the step stays on it sends `stepStays`; a `last-method` refusal (the other methods went elsewhere) removes nothing, and the sheet then says that it turns the step off and waits for another press.
- Turning it on is `DeviceMethodSheet` over HushOSKit's `DeviceSetup`, which decides what is sent and when the sheet may close.
    - The person chooses the approving device from `TwoStepStatus.approvers`. None is ever chosen for them, even when there is one: a device's name and kind are its own words. Nothing is sent with none chosen: not the pending method, not a request. Every request, Ask again included, carries it (`DeviceAsk.Request.approver`, `approverDeviceId`).
    - 409 `device-busy` from the start (`POST two-step/device`: another session is turning it on) is `DeviceSetup.Busy`, the form's own error in the server's words, on the first step. Never the step's refusal: an account with no step yet has no step fields to show it under (`TwoStep.deviceStarted`).
    - For this one request (`approvalTurnsOn`, never the string compared here) the code runs the other way, and it is another code: one the approving phone draws. Never the code both devices derive: the asking device holds everything that one is made of, and someone with only the password may be who asked.
        - The phone that asks shows no code and no QR code at any state, and works none out (`DeviceAsk.qr` and `derived` are nil, `poll` says `opened`, never `code`; the panel says which device to pick up).
        - The approval alone sends nothing (`DeviceSetup.approved(by:)`). The sheet then asks for "Code on <device>"; `DeviceSetup.confirm(typed:)` sends whatever reads as a code (`approvalCodeNormalize`) with the confirmation (`deviceConfirmJson`'s `code`).
        - Nothing typed is checked on the asking phone: it has nothing to check a code by, and must never be given something. The server compares with the digest the approval carried, once.
        - 409 `device-code` (`StepRefusal.deviceCode`, the server's words) drops that request and nothing else: the pending method, its token and the chosen device stand, and Ask again asks the same device for a new code. Not a lost confirmation, and not a reason to go back to the password. Any other refusal ends the setup.
        - The phone that answers offers no scan and no field: the sheet opens the request as it comes up, and the reveal is checked against the commitment as for any request. On the press of Approve it draws the code (`approvalCodeDraw`), signs the code's digest into the approval (`turnOnCodeDigest`, `deviceTurnOnSign`) and posts the signature and the digest (`approvalTurnOnJson`). The code itself is never sent; it is shown under "Code for your other device" until Done. `open(scanned:)` refuses such a request without opening it.
        - One code for a request, ever: kept in `ApprovalMemory` beside the value the request was opened with, so Approve pressed again after a lost reply sends the same approval. It goes with the request (`finished`, a mismatch), when the request leaves the list with nobody answering it, and with the session.
        - An approval that went out and was not answered (no reply, something in the way, a 5xx) is `StepError.lost` from `ApprovalAnswering.approve`, and `ApprovalAnswer.unsure`: the server may have taken it, and then lists the request no more. The sheet stays on it, says `StepWords.lostChange`, and Approve reads Try again, which sends the same approval without asking the list for anything. Only the server's own answer settles it: its refusal closes the sheet in its words, its yes shows the code. The inbox keeps the request being answered (`answering`) whatever the list says; Cancel still closes the sheet, and the request and its code then go at the next look, as on the web.
    - The confirmation: `confirming` is set before it is sent, the request is not cancelled with the screen's task, and the backup codes are kept in `DeviceSetup.codes` until Done. Cancel and swipe are off while `mayClose` is false. A setup that was closed confirms nothing.
    - A lost confirmation is `StepWords.lostDeviceOn`, and the settings behind are read again. `step-pending` changes nothing and is confirmed again.
    - "Remove my other devices" is offered, ticked, when this turns the step on. It runs behind the codes as the authenticator app's does, with `keep` naming the chosen device (`Devices.removeOthers(password:keep:)`).
- The Files sign-in sheet still has no step screen.
- Tests: `DeviceApprovalTests` (an in-memory server that can be made to lie; the web's fixture `web-device-approval.json`, its `turnOn` digest and statement included).
- Not checked against a live server or on a device: the sign-in step screen, the settings row and the turn-on sheet's device list and code field in place (`CodeEntry`'s keyboard included), the answer sheet's code and Done, the camera scan (the simulator has no camera), and the push.

### Sign-up

- "Create an account" on the sign-in screen opens `SignupView` (`App/Account/SignupView.swift`, a full-screen cover like `RecoveryView`). Steps:
    1. Email. Continuing agrees to the terms, named under the button.
    2. The emailed code, or the emailed link (`AppLink.register`, `/register/complete#verify=`, in the web's apple-app-site-association).
    3. Name and password (HushOSKit `SignupRules`: lengths in UTF-16 units as the web counts them, not Swift's `count`).
    4. `AppModel.createAccount`: `Auth.register` (OPAQUE and `accountCreate` in the core; the account key never crosses the FFI), then a normal sign-in.
    5. The recovery kit (`FirstKitView`), before the drive.
- The steps' rules are HushOSKit's `SignupFlow`, Android's twin; the views only draw it. Change both with their tests, `SignupFlowTests`.
    - One request at a time. An answer counts only for the visit that asked (`visit`): the person may have gone on to another address.
    - Digits typed while a new code is on its way wait for it and then go by themselves. A refused new code leaves the old one good.
    - The name and password start again when a link confirms another address (`SignupFlow.form`), and stay for the same one: a password typed for one address never makes the account of another.
    - The code's handle is in memory only. It is gone once the code is used or given up on, and when sign-up is left. If the app is stopped before the code is typed, the emailed link still finishes the sign-up.
    - A link that arrives during a request waits for it. One that fails never takes away the code page or the name and password.
- No plans, prices or invite codes anywhere on the way.
- A sign-up link opened while signed in is not used: a notice says to sign out first.
- An older TestFlight build that predates sign-up would catch `/register/complete` links and refuse them as web-only.

### Forgot your password

- `RecoveryView` (App/Account): email, the emailed link, the kit (scanned, its file, or its words typed), a new password typed once with Show, the new words.
- The words are read by the core (`recoveryPhraseRead`: the list and the phrase's checksum) through `TypedPhrase` (HushOSKit), which has the sentences too, the same as Android's. The second step's phrase box counts and names words with it too, and what it sends is read the same way: the text goes to the core as typed.
    - A sentence that names a typed word is hidden wherever its box is: blurred while the screen is captured (`StepNote`), by place only beside the Mac's hidden box (`SignInStep.hiddenFieldError`).
    - A word that isn't on the list is named and underlined, but not while the cursor is in it and a longer word starts with it.
    - The count is of recovery words, and green only when all 24 can be a phrase. A phrase the checksum refuses is refused here: the core would refuse it after the request.
    - Capitals, accents, spacing, commas and the kit's numbers are forgiven, in the reading and in the core's use of the phrase alike.
- A kit whose words can't be a phrase opens in the word box with them filled in, so the wrong one can be put right.
    - A kit file is known by its own marks (`Recovery.line(fromKit:)`), not by its words: one with a damaged word is still a kit. Another file is refused.
- Reset password always answers: the reason is beside its box, scrolled to and announced.
- Once the link is used up, at the kit step, leaving asks first ("Leave the reset?"). Before that it doesn't. From the press of Reset password nothing leaves (`AppModel.resetHolds`): the new words come back to that screen.

### Words waiting

- `WordsWaiting` (HushOSKit, `local/words-waiting.json`) marks a new account's words, and a recovery's, as waiting.
    - It is not in `state/`, which signing in to the new account wipes.
- `RootView` shows `FirstKitView` instead of the drive while the signed-in account is the one marked.
- It asks for the phone's check only while the words wait (`model.wordsWaiting`) and no reset is over it: a reset's Finish uncovers it for a moment on its way out.
- That lasts until the phrase is recorded as saved, or the server says it was elsewhere. Two things record it: Continue after the share sheet's activity took the kit (`KitShare.present`'s `taken`; Copy and HushOS's own extension are not in that sheet), and the check of three words (`CheckWordsView`).
    - No page to print goes beside the file. iOS's print panel passes that on as a PDF, onto the clipboard and into HushOS too, and that counts as taken with nothing printed. So neither phone's page says to print.
    - iOS ignores `excludedActivityTypes` for app extensions. The kit bears the type `RecoveryKit.mark`, and the share extension's activation rule (a predicate, `project.yml`) refuses it. `RecoveryKit.kept(by:app:)` doesn't count our own extension either: Cancel in it reports the same as Save.

## Keys, trust and integrity

### Protocol and content suite

- The client speaks Drive protocol 3.
- `DriveAPI.clientHeader` sends the app's product version (`ios/1.0.0` form, from `MARKETING_VERSION`), which the server compares with its minimum.
- Uploads write content suite 3. `chunkEncrypt` pads; `chunkDecrypt` returns only the file's bytes.
- Every chunk (padding included) is fetched on a full read. Ranges and layouts take the version's suite (`OpenedVersion.layout`/`range`).
- Progress counts the file's own bytes (`FileProgress`), never chunks of padding.
- Copies reseal the version envelope in the core (`version_reseal`); the server keeps the object.

### Settings document

- The settings document is kept as JSON (`Settings` in `Settings.swift`), so fields other clients write survive every save.
- Edit it only through `updateSettings`, which retries a 409.
- It holds the pins and the sharing ledger:
    - `sharing.shares`: node to grantees;
    - `sharing.links`: link to node.
- A share or link joins the ledger after the server takes it and leaves before it is stopped. Rotation re-seals only what the ledger holds.
- Settings are sealed as version 2 under the settings key (made and stored on first save). Documents are written as version 2 (`Settings.json`), read as 1 or 2.
- `GET /api/auth/settings` always reports the stored sequence (`settingsVersion`, 0 for no row), with `settings` null for no row or a version 1 row.
    - The mark is checked against that sequence.
    - A version 1 row reads as empty.
    - Every save names the sequence and is sealed one above it (the sequence is bound into the seal).
- Master-key rotation rewraps the identity history and the settings key.
- Removals (`removedContacts`, `Settings.removeContact`) are forgotten oldest first for room (`fit`).
- A pin that doesn't fit is "Your contacts are full. Remove someone you no longer share with."
- `firstSeen` and every field another client wrote are kept.

### One read for the readers that only look

- `loadSettings` always reads now; `settingsToLook` (`Settings.swift`) hands back the last fresh read for up to `settingsReuse` (10 s), as the web's `lib/trust/contacts.ts` does.
    - Look-only readers use it: a family sync's acceptance and settle (`familyPin(_:look: true)`), `familyChecked`, `familyCheckWith`, the contacts list, the sharing ledger, the upgrade pass when nothing is owed.
    - Everything else reads now: every family act before it sends (`familyPin` without `look`), every read in the guard's turn, `updateSettings`'s base, rotation, a push's names, and the upgrade pass when a key replacement's re-seal (`ResealPending`) or a followed pin's (`ResealTo`) is owed, since it clears or acknowledges them.
    - The copy is dropped by any save or guard write from the vault (`forgetSettingsCopy`, from `updateSettings` and `commitGuard`), a sign-out (`GuardGeneration`), a failed read, and the window; a copy older than the marks another process raised is read again.
    - Look-only readers therefore see another device's change, a server rollback included, up to 10 s late; a fresh read refuses a rollback at once.
    - Tests: `SettingsReuseTests`.
- A family pass (`Families.refreshFamilies`) asks route 25 once: `FamilySync.inPass` holds the answer in a task-local.
    - Plain `Task { }`s inherit task-locals, so the listing is ended when `inPass` returns (cancelled or not); a task that outlives the pass then asks for itself.
    - A task created under a pass for work of its own (a walk in `startWalks`, a release adopted in `applyReleases`) is made by `FamilySync.taskOutsidePass`, so it never reads the pass's listing even while the pass still runs.
    - A chain call that lands (`sendKept`'s `drop(.landed)`) or a walk that ends moves `FamilySync.landings`; a listing asked for before it is asked for again.
    - Each session has its own vault, so the workspace read and the `/shares/mine` join never cross a sign-out.
    - Tests: `SettingsReuseTests` (one listing per pass, none for a detached sync, a task outside the pass or one that syncs after it) and `FamilyManageTests` (asked again after a call lands).
- Requests made together share one answer:
    - `loadWorkspace` (`loadingWorkspace`): the first list and the live sync at launch.
    - `sharedByMeAnswer(join:)`: the upgrade pass joins the sharing listing's `/shares/mine` when nothing is owed; the listing always asks afresh.
    - `identityKeys` (`openingIdentity`): `loadRoot` opens it beside the workspace; a version 1 upgrade happens once.

### Rollback marks

- `RollbackMarks.swift`, `RollbackMarkStore`: the highest settings sequence, identity key version and identity version this phone has seen.
- One record per account in `local/marks/<slot>.json`.
- Sealed by the core under a key from the settings key (`rollback_marks_update`, the web's format), with the settings key's envelope beside it.
    - `Vault.marksKey`: kept envelope, then the vault's key, then the server's. Made only to keep a first mark.
- Checks are `SettingsMarks.check`/`IdentityMarks.check` over what `read` returns, and again over what the write found.
    - `SettingsMarks.check` with `document`: once a version 2 document was opened or saved, none or a version 1 row is refused at any sequence.
- `IdentityMarks` keeps the key version and the identity version. Once version 2 is opened, a version 1 identity for the account is refused at any key version. This is stricter than the web's same-key-version rule; every identity made since the release is version 2.
- Every Auth request a vault makes passes `as: session`, so it never goes out under another stored session.
- A record that does not open is `MarksWords.unreadable`; a mark that can't be kept is `MarksWords.unsaved`. The step it guards fails: an identity or settings are never taken without their mark.
    - A catch that turns any error into a refusal with words (these, the guards', `CatchingUp`) asks `refuseEndedSession` first (`keepingMarks`, `notCaughtUp`): once the session has ended, nothing is said.
- Deleted on every wipe with the rest of the account (`AccountStore.accountFiles`).
    - So are the plaintext files earlier versions kept across sign-outs (`local/settings-marks.json`, `local/identity-marks.json`). The first read folds them in and removes them.
- The app and its extensions share the marks, so every write is one open-raise-seal under `flock` on `local/marks.lock` (`FileLock`):
    - made only while the vault's own session is still stored and no sign-out came since it began;
    - `AccountStore` deletes the marks under the same lock, so a raise that waited through a sign-out writes nothing back;
    - the lock file itself is never deleted;
    - held only inside a `ProcessInfo.performExpiringActivity` assertion: a process suspended holding a lock in the group container is killed with 0xdead10cc;
    - never waited on without end (`LOCK_NB`, about a second of retries; one try when the system grants no time).
- A raise counts in this process at once (`MarkFloor`, forgotten at sign-out). So one the system gave no time to write still refuses a rollback here and goes into the next write.

### Contacts and pins

Contacts without comparing words: see `docs/optional-verification.md` 2, 6.2 to 6.7.

- Add someone is an email and Add (`Vault.addContact`): a first-seen pin (`fingerprint: ""`, `pin_of_served`) of the served keys, when their keys statement holds.
- Check it's Maya (They match, `Vault.theyMatch`) makes it verified.
- Continue (`Vault.continueWith`) takes keys that changed with no signed chain as first-seen, keeps the old signing key as previous and queues a re-seal (`ResealTo`, `resealShares`).
- Every pin rule is the core's: `pin_trust`, `key_commitment`, `compare_pin`, `pin_first_seen_of_legacy`, `guard_agrees`, `guard_entry_next`.
- `Vault+Trust.swift` (`stand`, the web's lib/trust/contacts.ts) only orders reads and writes.
- A legacy pin becomes first-seen on the person's next act over the same classical keys under a holding statement.
- Pins are version 3: `mlDsaPublicKeyHash` + `kemPublicKeyHash` hex, v3 fingerprint, written by `ContactPin.of`.
- `verified` is the core's `pin_verified`.
- `ContactPin.compare` is the core's `compare_pin`. Outcomes:
    - same;
    - recheck: a legacy pin over the same classical keys, upgraded to first-seen on the next act;
    - succession: followed on the person's act from a verified or first-seen pin, which stays first-seen;
    - changed.
- Pins carry `keyVersion`, `previousSigningKeys` (oldest first), `keysReplacedAt` and, once a succession was followed, `resealShares: true`.
    - Agreed with web and Android. `resealShares` is written only when set, never cleared from here.
    - `onlyVersion2`: the keys of a pin that never signed in version 1, so a version 1 signature by one is refused. Noted by the core, only ever added to; a note that can't be saved fails nothing.
- `ContactPin.follow` is the core's `contact_follow`. Previous keys and `replacedKeys` come only from the chain it verified.
- A contact's own upgrade to larger keys comes as a link beside their keys (`ServedUpgrade`) and is followed on sight (`Vault.along`), with no notice. The pin notes it as `keysUpgradedAt`, never `keysReplacedAt`.
    - With contacts full it is used unsaved. The save isn't tried again until the settings change (`upgradesWithoutRoom`).
- A pin follows any other succession only when the person taps "Check again". The chain is always fetched whole (`Vault.succession(of:)`, `from=1`).
- Followed grantees are queued (`ResealTo`) for the next `Vault.upgradeShares`, which also finishes a re-seal a succession left unfinished (`ResealPending`).
- The People notice is dismissed per device (`ReplacedKeysSeen`, in `state/`).
- `Contacts.swift` keeps the pins in the account settings document with compare-and-set and seals shares to a pinned contact.

### Contact guard

- `ContactGuard.swift` (`docs/optional-verification.md` 2.8): per account (`AccountOwner`) in `local/guard/<slot>.json`. The slot is the core's `contact_guard_slot`, found without a key.
- Sealed by the core (`contact_guard_seal`/`_open`): device-store envelope, HKDF of the settings key with the web's `hushos/contact-guard/v1`, associated data binding account, slot and kind.
- Uses the settings key the rollback marks use (`MarksKey`, its envelope kept beside the record).
- Out of backups. Deleted with the account on every wipe, under `local/guard.lock`.
- Every write is one read-change-write under that `flock`. A commit lands only over the revision it read (`GuardError.raced`).
- Acts that change trust write a pending record before the save, then the entry. The pending record holds the target commitment, the revision and the settings sequence each save attempt lands over.
- The next read settles a pending act (`guardFor`). A pending act settled silently that carries `resealShares` queues the re-seal (`ResealTo`) there too.
- A record that doesn't read or open (no account key, another settings key, damaged or swapped) is `GuardError.unreadable` ("HushOS couldn’t check this right now."), never first use.
- A write that fails is `unsaved`.
- Only a confirmed missing file (`GuardFile.missing`) reads as no guard. Any other read error, a folder that can't be searched included, is `unreadable`.
- Acts and judging reads take the vault's guard turn (`withGuardTurn`), one at a time per process.
- Verdicts read effective pins (`effectivePins`). A pin that disagrees with the guard vouches for nothing, and the guard's keys stand in, never verified.

### Opening received shares

- A received share opens under a pin, verified or first-seen, whose keys are the served ones and agree with this phone's contact guard (`Vault.trustGranter`).
- From someone never pinned, it pins the keys the share came with (first-seen, `firstSeen: "shared-with-me"`) and opens.
- These wait for the row's Open (`Vault.openWaiting`):
    - someone removed (`removedContacts`);
    - someone whose pin is gone while the guard holds them;
    - an unfollowed signed succession.
- A change with no chain is "<name>’s account changed. Review to open this."
- Shares open in suites 4 and 5 (the core picks: `shareOpenWithAny`), with the granter's current keys or the ones their proven upgrade replaced (`ShareOpener`). One signed with a key they replaced says "Ask <name> to share it again".

### Post-quantum identities

See `docs/identity-pq-design.md`.

- `Vault.identityKeys` opens the identity once (a `Task`, so concurrent callers never upgrade twice).
- It upgrades a version 1 identity before anything signs: `identity_complete` (made seeds, the same on every device), `POST /api/auth/identity/upgrade`, then open what the server stored.
    - A 409 means another device won: re-read and open that.
- `DriveStore.loadRoot` calls `prepareIdentity()` first; every signed write goes through `identityKeys` anyway.
- Own words are `identity_fingerprint_of_keys` over the four public keys the core re-derived when it opened the identity.
- A contact's words come from a lookup only when `identity_verify_keys` holds (`Contact.upgraded`). Otherwise Check it's Maya says they need to sign in once more, and They match is off.
- Generations:
    - `forgetIdentity` raises `identityGeneration`; `forgetSigners` raises `signersGeneration`.
    - `identityKeys`, `allIdentities` and `signers` keep what they read only if the generation they began under is still current; otherwise they read again.
    - Any cache built from the identity across an `await` needs the same check.
    - So does what didn't open (`unopenedIdentities`): it is forgotten with its identity.
- Once a replacement landed, `Vault.replaceSharingKeys` doesn't fail over what comes after it: `RotationOutcome.unfinished`, and `ResealPending` finishes it.
- Report operators and rotation grantees use the served-identity shape (`ServedIdentity`, `ReportOperator.keys`). The core decides which operator KEM key counts.

### Signing writes

- Every write that sets a metadata or content-key envelope is signed (`Vault.signMetadata`/`signVersion`, Vault+Identity).
    - Root, folders, upload begin, the replacement's metadata, rename (over `metadataVersion + 1`), copy, rotation.
- The signing identity is re-checked against the served one at most every five minutes, so a succession on another device does not leave writes failing.
- Rotation, copy, rename and a replacement's new metadata check each record first and sign by its verdict:
    - `Signing.after` over the core's `*_reseal_sign` in place; `Signing.copy` over `*_copy_sign` for copies;
    - ordinary only when it verified;
    - saved when it verified as saved from a link;
    - re-sealed otherwise.
- Without the trust set a rotation waits (`RotationError.untrusted`, run again once it loads) and the others refuse.
- Stopping a share or a link writes the key change it owes down before its request goes (`RotationsOwed`, `state/rotations-owed.json`: ids alone); `Vault.changeKeys` crosses it off when done. One that couldn't be made (out of reach, no trust set, the app ended) is made after a later sync that reached the server (`OwedKeyChanges.finish`, one run at a time, each item at `OwedRetry`'s pace: what doesn't open here, or is blocked, waits for the next launch), and the person hears `KeysStillToChange`, never that stopping failed. What is said of access or keys (`WholeSentence`) stays until its OK, shown whole, under any later notice (`NoticeStack`), and goes with the account, or once the change of keys it waits for is made (`TrueUntil`, `OwedKeyChanges.settled`), with a short word of what is true then. A share or link being ended shows so wherever it is listed (`OwedKeyChanges.ending`), and can't be ended twice. A file that can't be read or written is never written over: the change is then owed from memory, and the person is told it ends with the app.
    - The server runs one key change at a time in a drive. Another item's that a device left unfinished is walked to its end first, one never seen here or in the Trash included; when it can't be, this one is `blocked`.
    - A walk lets the write's turn go between two batches when someone waits for it, and goes on from where the server is.
    - A change answers only for the stops in effect when this device sealed its top (`RotationsOwed.answer`, by target epoch, kept on disk): one already past its top handed the new key to whoever was stopped since, so another change goes round for them, after an app's end too.
    - A change can end on another device meanwhile: a batch or a look then answers 404, or nothing. The drive is asked again (`GET /workspace`, its `rotation`). Still running, or no answer: it stays owed. Only the server’s own `rotation: null`, about this drive, says over (`RunningRotation`); an answer without it, or one that names no change, is no answer. Over: the stops whose top was sealed here are crossed off, and those owed when this device started the change, if it had seen none of that item’s running just before (`Vault.startedAfresh`, in memory alone). One that ran already, or a look nobody answered, crosses off nothing: whoever began it may have read the share stopped, so another change follows. The item and every row held under it are read again (`dropRows`), and what the batches it took came to is kept. Never loosen that: a stop wrongly crossed off leaves the person stopped with keys that open the folder. Tests: `OwedWritesTests`.
- An upload into the own drive the server refuses for a key change (409 `rotating`) waits, as a family’s does (`KeyChangeWait`), for half an hour from the first refusal, and is sealed afresh at each look. The queue’s look at one file is `Vault.sealQueued`: it never pauses, it answers `waits(since:)` at once with the plaintext copy untouched, so the rest of the queue goes on; `BackgroundTransfers.seal` saves `keyChangeSince` at once and looks again at a later pass (30 s). A replacement goes over one version alone, for as long as its record lives (`Record.replacingVersionId`, families too): the one the person chose, or the one its first look found, which `goesOver` saves before anything is sent (it throws when it can’t, and nothing goes). A file this process holds no row of is looked up once (`servedNow`), and that answer’s version is the one: never `resolve` and then another look. A newer one refuses it (`KeyChangeWait.versionMoved`), also when `begin` looks the file up again (`expected == nil`: a caller that names its version has the server compare). Only `keyChangeSince` starts afresh on a Retry. After a wait the file is read again by its node, in the folder it is in now (`servedNow`), never from the row held: one that doesn’t open as it is served (`RowShut`) waits on. Tests: `KeyChangeElsewhereTests`.
- Shares a pass couldn't seal again for want of an answer are sealed by a later one (`Vault.finishReseals`, asked at the same time).

### Reading and marks

- `TrustedSigners` (Integrity.swift) holds, per account:
    - the current signing key, which alone verifies;
    - the keys it replaced, which yield only `retiredKey`;
    - for the account's own identities and every verified pin's.
- Writers are named from pins only (`Writer`: "you", the pin's name, "someone you haven't checked"). The server sends `{ id }`.
- `DriveStore.trust` is a `TrustState`: pending (no marks), loaded, or failed. Failed marks every record "Couldn't check" with Try again, never no mark.
- `VerdictCache` keys verdicts on everything they depend on, both envelopes included.
- Earlier versions carry their own marks in the versions list and the viewer.
    - Whether any version of a file may say anything is decided in one place, `VersionsOnScreen` (`Vault/Versions.swift`), from the row they were read under and the newest row of the file the phone has seen, each whole. Where they aren't the same row (a later key, one with no new epoch after a move, another name) or the server speaks of a later key, nothing read before counts: "Checking" while they are read again, "Couldn't check" where that failed. The list and the viewer both ask `DriveStore.said(of:in:)`; never keep a copy of a version elsewhere.
    - Under a key that ended, a version counts only where that key's list names it (`Vault.shownVersions` says so in `confirmed`; a family's in its verdict, by the ledger's `versionRead`). Otherwise it says "Couldn't check", whoever signed it.
    - One that doesn't open is looked for once more, with the file (`Vault.renewed`), before it is read or sent, and what is then said of it is said of the version read.

### Scoped ids

- Every id the app chooses comes from `Vault.mint(kind, in: workspace)` over the core's `new_id`.
    - Root, folders, uploads in the app, the queue, Save to HushOS and Files, copies, links, reports.
- The workspace is the one the item lands in: the parent's, which is the granter's inside a share. A report's is the reported item's.
- Each create sends the seed beside the id: `idSeed`, `versionIdSeed`, `objectIdSeed`, `linkIdSeed`, `reportIdSeed`.
- The server refuses any other id with 400 "This id was not made for this workspace".
- A copy within a drive mints a node and a version only: the object stays the source's.
- Nothing persists an id before its create succeeds. The queue keeps `SealedUpload`, made after the begin, so a resumed transfer only completes and never re-sends a create.

### Saved copies

- Saved copies are signed by where they came from.
    - "Save a copy" from a link (its files and the folders it makes) uses `Signing.savedFromLink`, the saved statements.
    - A copy out of someone's share or across drives uses `Signing.copy` with the original's verdict. A checked contact's verified file stays clean; anything else stays re-sealed.
- `SavedFromLink` shows no mark on rows or in the versions list.
- Info and the viewer show `SavedCopy.line` in muted ink, never in a warning's colour, and only when nothing about the item carries a mark.
    - "Saved from a link by you. HushOS can’t confirm who made the original."
    - "by <pin name>" for a checked contact.

## Sharing, links, reports and rotation

| File                           | Role                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `HushOSKit/Drive/Shares.swift` | Mounts what others shared (identity opened once, `shareOpen`, the previous envelope during a rotation) |
| `Links.swift`                  | The owner's link routes, `PublicAPI` (no cookie) and `LinkVault` for a visitor                         |
| `Reports.swift`                | Seals the node key to every operator                                                                   |
| `Contacts.swift`               | Pins in the settings document; seals shares to a pinned contact                                        |
| `Account.swift`                | Rotates the master key, reads the recovery key                                                         |

- Shares are suite 4 (4565 bytes) between version 2 identities and suite 5 once either is version 3; the core picks the form (`shareSealTo`, crates/hushos-core/AGENTS.md). `ShareOpener` opens with `HybridPublicKey`: pinned Ed25519, served ML-DSA only if its digest is the pin's.
- Shares are sealed only hybrid, to a verified or first-seen pin that agrees with the guard, with the KEM key whose digest the pin holds (`Vault.trustGrantee`).
    - Used by the share sheet, rotation and the upgrade pass.
    - Rotation leaves out anyone who fails that and says who (`RotationOutcome.skipped`), only once the server took that node from this phone (`ok`): one another device sealed first, or a refused batch, says nothing of them.
- The upgrade pass re-seals any ledger share not in suite 4 once the grantee has a version 3 pin. It runs again right after a words check.
- Link visitor routes send the token in `x-link-token`, never the path (`PublicAPI`).
- A share or link names the item's change number (`changeSeq`) as the sheet showed it, and the server refuses another (409 `stale`). `Vault.asShown` then lists the item again (a family checked first, `listedNow`) and sends again, up to three times, only while it opens from that listing, never from the row held before or one read anew since, with its name and contents still the ones shown; otherwise it is said. A share refused though nothing about the item moved looks the person up again and goes once more if their keys did, as one of those three tries (`unexplained`), never over an item that isn't as it was shown, or that the family no longer lets this account share. After Review a share goes on with the account Review was about: by its pin, or with nobody pinned yet by the address only while it is still that account's (`addContact(account:)`), and with an original it had already replaced as it is now, never replaced again (`ImageClean.Replaced`). The answer gives the number the grant left, which the next from the same sheet names (`OwnGrants`). Tests: `GrantSeenTests`.
- Writes land in the parent folder's workspace (a shared folder is the granter's).
- The server copies within one workspace only. So the paste bar refuses a cross-drive paste, and pasting into another drive re-uploads (`copyAcross`).

### Links that let people add files

Design: `docs/editable-links-design.md`; what the phones do otherwise is in section 15, A5.

| File                                                       | Role                                                             |
| ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `HushOSKit/Drive/AddLinks.swift`, `AddLinkWords.swift`     | The routes and their answers; every sentence about such a link   |
| `HushOSKit/Vault/Vault+AddLinks.swift`                     | Making, changing, ending and undoing one; who may                |
| `HushOSKit/Drive/LinksSeen.swift`                          | The highest version read of each family folder's list of links   |
| `HushOSKit/Drive/TakingIn.swift`                           | The rounds. Tests: `TakingInTests`                               |
| `HushOSKit/Vault/Vault+TakingIn.swift`                     | What waits, opened; the proof of its sizes; the files made of it |
| `App/Sharing/AddLinks.swift`, `App/Sharing/Arrivals.swift` | The screens                                                      |

- Nothing shows, and nothing is asked, while the server doesn't offer them (`addLinks` in `GET /drive/capabilities`). The share sheet waits for that answer: a new link would otherwise be one to view, to somebody who wants to be sent files.
- `TakingIn` decides what goes in and what is set aside, over `TakingInParts`, so its tests need no drive. What the person chose or agreed to lives as long as the app runs unlocked.
- Whether the drive may be changed, and whether each file is still meant for that folder, is asked again as the request leaves. Keep that check last. It is `SendPermit`, past the wait for a family guard (`Vault.finalGate`). "Add here" means the folder a group is shown for, and takes back another one chosen before.
- A name its sender typed proves nothing. Show it only through `SentBy.words`, which says "by link", and where room is short through `SentLine`: the name is cut, those words never are.
- Before a deletion that takes waiting files with it, the count is read as the question opens (`WaitingLoss`), and the button waits for it. What is deleted is what was counted (`DeletionAsk`). That list goes with the request (each of them, and one kept and sent again later), and a refusal for more files asks again with the new number: nothing sends again by itself, and links are turned off only by an answer to the second question.
- A file leaves the app through `DriveStore.handOver` only, with a `Leaving`: its name, its version and how it came, as they are at that moment. A kept copy's `byLink` was written down as it was kept; nil means that isn't known, and then a name that can run is asked about. `LeavingTests` counts the ways out.
- A second go after an answer that was lost sends the same request, unless another folder was chosen since. The drive is read to its head first, so what the lost one made is found.

### Rotation

- Revoking a share rotates the subtree (`Vault+Rotation.swift`, the web's protocol).
- Work in depth order, parents first.
- Never a node beside its parent in one batch (`deferChildren`).
    - Why: the server judges each node on its own. Another device can win the parent while this one wins the child, sealed under a key nobody kept.
- A batch goes in parts of at most 4 MiB, each node whole (`rotationParts`). Each part is settled as it lands, so a later part that stops undoes only its own nodes.
    - Test: `RotationPartsTests`.
- A parent another device re-keyed is read from the server (`adoptServedKey`) before its children are wrapped under it.
    - Test: `RotationTests.aFolderAnotherDeviceReKeysFirstNeverLeavesWhatItHoldsUnderAKeyNobodyKept`.
- A child that doesn't open under its folder's key at the label it names is tried with the folder's present key at that label: what an Android phone up to 1.15.1 wrote while its own key change had the folder's batch out. Counted only when its name and every version open, and wrapped again under its true label; nothing else gets that try.
    - Test: `RotationTests.aFileLeftUnderItsFoldersNewKeyWithTheOldLabelComesBack`, and `aFileWhoseVersionDoesntOpenIsNotRecovered`.
    - When 1.15.1's batch for the folder was refused, the key such a file was sealed under was dropped: it is lost for good, and a key change sets it aside.
- The ledger is read again when a node lists a share or link it doesn't hold (made between two batches): left out, the server would end it. Still not in it (another device saves its ledger after the grant; this one saves it inside the write turn), the node is left for a later page, and past the walk's rounds the change waits. Not for ever: nothing records a grant whose maker stopped before the ledger's save, so ten minutes after this device first met it (`unknownGrants`, in memory) the node goes without it and the server ends it, as before.
    - Tests: `ContactTrustTests.aShareMadeBetweenBatchesIsSealedAgainAndOpensForItsGrantee`, `aShareTheLedgerDoesntHoldYetKeepsItsNodeUnsent`.
- Previous keys are kept for children wrapped under them.
- It opens the item and the folders above it (`openFolderChain`), and nothing beside it: an editor's damaged row in the same folder once kept a file from getting new keys after its share ended.
- Below it, a node that doesn't open is left out of the batch (`OpenedWork`) and the rest go on. The work lists it first for good, so a page nothing of which was applied is passed (`WorkCursor`), and the change ends as `RotationError.stuck` once only such are left. Family walks share the cursor.
- Nothing is called broken before every key it and its folder have had was tried (`KeptSpares`, the core's `KeptKeys`). What the server kept is read once for a change, when the first thing in it doesn't open, between two of its turns, never inside one.
    - An item's own page (asked for it alone) is judged with ten times the tries, so its keys are tried whenever it was read, on the item and on its links. The drive's pages stand for all there is only if each was read and judged to its end.
    - At most 40 items are read by themselves between two batches, and a 429 is rested out (`Vault.keptRest`): the server answers 120 such questions a minute.
- A row in a later format (`envelopeSuite`) waits too, in both kinds of walk, though its bytes may decode.
- A change the app's end stopped goes on at the next start: the key before comes from the row (`prevKeyEnvelope`, `keepPreviousKey`), in this account's drive as in a share.
- Shares are re-sealed only to keys the pins vouch for.
- Password links without a kept password key are reported unsealable.

### Kept keys and names

What someone else's move or rename replaced, which the server keeps for the owner's device, or a family manager's (`Vault+Kept.swift`; docs/drive-design.md, "Envelopes kept after a move or a rename"). What to make of a page is the core's (`judge_kept`), by `crates/hushos-core/fixtures/kept-cases.md`.

- The feed's `kept` says there is something (`keptSaid`). `DriveStore.finishOwed` looks after each sync that reached the server, last of all. The Files extension, Finder's and the Mac's window don't.
- A page is read and judged with no turn held, away from the vault's actor. The server's bytes go to the core as they came: it refuses a page whose ids aren't lower-case, and `uuidString` is upper-case.
- A pass reads at most 12 pages, puts 20 items right and reads 100 by themselves, those read alone counted with the rest (`KeptBudget`). Past any of those it stops, and the next goes on from the page it was at (`keptWalks`), after a 429 too.
- An item is confirmed at the number on its page. Refused as `stale`, it is read again by itself, three times, then left for the next pass.
- An item that is `alone` on a page the server left nothing out of is judged from that page (`keptItemPage`), with nothing more asked for.
- **An error on one item is that item's** (`setAside`): it is left and the pass goes on. Only what every other item would meet too ends a pass (no answer, the session over, a 429, a folder that may not be written now), and the item is set aside for ten minutes even then, so no pass ends at the same one twice.
- A confirm that gets no answer that says anything (no answer, a 408, a 429, a 5xx, not this device's to ask) ends the pass, and neither the drive nor an item read by itself is taken for dealt with. Any other refusal of a confirm looks again after the rest.
- The judge's own refusal of a page (`keptPageRefusal`, a page no honest server sends) isn't asked for again until the drive changes. Anything else refused while judging, such as a family's keys changing, passes: asked for again after the rest (`KeptPassing`).
- A repair is one write turn: the right key back by a move (its epoch, its row's number, never `sameKey`), then the name by a rename, signed by what its record was. Then new keys by the ordinary change, owed (`RotationsOwed`, `quiet`) from before the move goes: nobody is told of those.
- Where no name opens, the lost key goes back and the ordinary change takes the name along (below). An item in a folder that is set aside is left as it is: the folder's own change takes it along.
- An item set aside that opens after all gets its change begun as one (`frozen: true`, `RotationsOwed` `thaws`). **An ordinary change of such an item is taken by the server and ends at once with nothing done**, so it is never begun without.
- Cut off anywhere, the server's rows say the same to the next pass, here or on another device. A key change left running is finished first (`RekeyRoot.running`).
- An item out of a folder that never opens goes to the top folder, never to one it was in before: that may be shared with other people by now.
- `KeptLooks` (`state/kept-looks.json`) keeps a busy drive from being read at every sync, since an item nothing opens keeps `kept` true for good:
    - after a look that changed something, the next one is half a minute later at the earliest; after one that didn't, a quarter of an hour, and only once the drive's change number has moved;
    - an item the server refused as it stands, or that the verdict says nothing can be done for, is kept by id and the newest change number of it and its folders (so a folder put right frees it at once), and not tried again as it was for six hours;
    - an item read by itself that waits on its folder, on a key change, or whose own page the core refuses in passing is kept the same way for ten minutes: each such read counts to the pass's 100, and items under a folder nothing can put right would otherwise take them all at every pass;
    - what passes by itself (`rotating`, or a refusal of the core's or the vault's own) is not remembered, and neither is the drive's number: the rest is the only brake.
- **Every move, restore to the top folder and rename names the change number of the row its key came from** (`Vault.seen`), only when that row's own envelope opens to the key held. A swapped key has the epoch of the one it replaced, so a number read beside a key opened earlier could have the server drop the only copy of the right one. Not sure, it names none, and what it replaces is kept.
    - A new version's name goes only under the key its file's row has when the completion is answered (`resignLanded`): after a lost answer that can be another one than the upload began with. The upload has landed then, and the name is sealed again under the row's key (`repairLanded`).
- The person sees one thing: "Restored after Carol’s change" on the item's row and in Info (`RestoredMarks`, `state/restored.json`: ids and times), until the row that says so is opened or the Info that does is closed, for 30 days. A folder reached another way keeps it (`rowsOnScreen`). Not for new keys alone, nor inside a folder that says it. With no key put back, it is said once the key change has made the item whole. A family folder this phone no longer has takes its marks with it.
- Tests: `KeptTests`, `KeptFamilyTests`, against `KeptShelf`, which keeps by the server's rules.

### What a key change's batch replaced

What a batch from somebody who doesn't manage the family replaced in a family folder, which the server keeps until a manager's device has compared it (`Vault+Replaced.swift`; docs/drive-design.md, "What a member's batch replaced"). The comparison is the core's (`AreaLedger.judgeReplaced`), by `crates/hushos-core/fixtures/replaced-cases.md`.

- The feed's `replaced` says there is something. The pass runs after the one over what moves and renames left (`settleKept`), from the same places, and never in the Files extension.
- The same is confirmed. What isn't goes back in an ordinary key change started with `repair`, and is compared once more: that second look confirms it, not the change.
- Each pass: 10 pages, 25 key changes, 256 MB of stored files, one file at a time and the smallest item first. **Files are read on Wi-Fi only**, and not in Low Data Mode (`filesCost`). An item that needs none is settled on any network.
- One item is put right three times here, then left. A time nobody answered, another key change ran, or this phone's own guard held it back (`GuardError`), isn't one of them.
- What it could do nothing about is in `state/replaced-looks.json` (`KeptLooks`) at its change number, and not asked about again until that, or what this phone can open (`replacedReach`), has changed.
- In a manager's own key change, `compareFirst` tries this before a look, reading no file. It goes on without where the server says 403 `forbidden`, 404 `not-found` or 501 `unsupported`, or where this phone can't compare a page. Any other answer, a proxy's page included, stops the walk, which is tried again, and so does `GuardError` (the family's guard still being stored). Every page of what is kept or replaced, and every look, goes by the same three (`NotServed`).
- The person sees "Restored after Carol’s change", as above. For what was the same, nothing.
- Tests: `ReplacedFamilyTests`, against `ReplacedShelf`, which keeps by the server's rules.

### What doesn't open in a key change

A change doesn't wait for good for something nothing opens (`Vault+Looks.swift`; docs/drive-design.md, "Items that don't open in a key change"). What to ask, and what follows, is the core's (`WalkLooks`), for both phones and both kinds of walk.

- What a walk couldn't open is looked at (`takeLooks`) once every key kept in the drive was tried, in no write turn. Then the work is read again from its top.
- A name or version nothing opens goes along as it is, marked. An earlier name that opens goes back in its place. An item whose key nothing opens is set aside, and the change closes around it.
- In a family folder, a folder given a key that opens for nobody gets another, at an epoch past the change's (`WalkLook.extra`), before anything in it, and before the work is asked for again: with none left, the server ends the change and drops the keys before.
- Where a folder above the change's own item is why nothing goes on, that item is set aside while it still has its old key (`setOwnItemAside`).
- Only the owner, or a family's manager, is served a look. Anyone else's walk goes past such items, and the change waits for theirs.
- The row says "Doesn't open", with Try again. **Delete forever is there only once a look on this phone found, for certain, that nothing opens the item as it is now** (`shutHere`, by change number, in memory). The server's word is never enough. `deleteForever` puts it in the Trash, looks at it again there, and asks for it only as that look found it (`purgeFrozen`). One that opens by then goes back where it was, unless someone else put it in the Trash.
- A walk needs its folders' keys, not their names: `openWalkChain`. A version is sealed again whatever its key holds, as the look says that it opens (`version_rekey`).
- Tests: `LooksTests`, `KeptTests`, `KeptFamilyTests`, `FamilyWalkTests`.

## Transfers

- Uploads and downloads run a Live Activity (`Widgets/`, Dynamic Island and Lock Screen).
- Transfers hold a UIKit background task, so a lock or Home press does not suspend them at once.
- Uploads into a family folder: see [Family uploads](docs/families.md#family-uploads).
- A queued upload's file (`QueuedFile`, `transfers/<id>/content`) stays beside its sealed parts until the upload lands: the queue moved it out of the picker, so it is often the only copy. It goes when the upload lands or is cancelled, when a failed row is removed, and on sign-out.
- What a refusal means is `UploadSetback` (HushOSKit): wait, start again, or fail with the file kept for Retry.
    - The server closes an upload a day after its addresses were last asked for, seven days after it began at the latest (409 `expired`), and its hourly sweep lets go of it: a new file's is then a 404, a replacement's a plain 409. Both mean closed only past the upload's own `expiresAt`, which each answer with addresses moves (`Vault.readdressed`); before it, someone cancelled it.
    - The record notes that the server was asked to finish an upload before it is (`asked`; unwritten, it isn't asked). A 404 after that may be a file that landed and was deleted for good since, so it never begins again by itself (`unsure`): Retry is the person's.
    - Before anything begins again, or fails on a 409, the server is told to let go of the upload and its answer decides (`Vault.setback`, `abortUploadFate`): one that landed is taken as landed, and while nobody can say, nothing is sealed anew.
    - What an attempt left goes only once the queue's record is on disk (`QueuedFile.dropAttempt(once:)`): the share sheet's note may be all that names the file.
    - A part the store answers 404 to asks the server once for all of them (`QueuePause.part`), before the tries run out.
    - A closed one is aborted, sealed again from the file and sent, three times at most, then it fails. A replacement whose file got a newer version meanwhile fails instead of replacing it.

### Save to HushOS

- Files: `HushOSKit/Transfers/SaveTargets.swift`, `Share/SaveModel.swift`/`SaveView.swift` (Android's SaveTargets).
- Nothing is saved while a shared file is still being read: the button and `save()` both ask `StagedSave.ready` (Android's `SaveViewModel.canSave`). A file that couldn't be read is said, and stands first among the rows. So is one picked for an upload that didn't come along (`Uploads.swift`, `sayMissing`), until it is read.
- The picker lists Files' own folders, then each family this account is an accepted member of, under its name, with the folders this phone may write in.
- Every family call goes through the session's own `FamilySync.shared(for:)` (none once the session ended). Only while the sheet's session is still the keychain's (`SaveTargets.stands`, `SessionEnded`).
- Before sealing into a family folder, the family is checked again (`SaveTargets.open`).
- The file is then sealed as the queue's family upload (`SaveTargets.sealFamily` over `FamilyUploads.seal`).
- Any shared file is kept beside the parts, to be sealed again after a key change or once the server closed its upload (`StagedSave.seal`):
    - the sheet's copy is hard-linked in, never moved, so a refused seal that removes the folder leaves the sheet the file to save elsewhere;
    - it sits under the queue folder's protection (`Unbacked.protectFile`), so a re-seal while locked can read it.
- The note carries the family (`ShareHandoff.family`). The app adopts it as a family record (`record.family`) that `FamilyUploads` finishes or seals again.
- Every share task and landed-part file names the server's upload (`ShareHandoff.taskDescription`, `etag-<upload>-<n>`).
    - The extension, the app's `finished` and `takeLanded`/`landedParts` take only the record's own upload's.
    - So a late part of an upload since sealed again never lands on the new one.
- The sheet finishes a family upload only when it lands (`SaveTargets.finishFamily`: the family opened, then the completion). Anything else changes nothing, and the released note goes to the app whole.
- The last folder keeps its family (`Places.Folder`, both or neither) and is checked again before it is offered.
- The quick actions keep to your own drive.
- Tests: `SaveTargetsTests`.

### Staging and sweeps

- Save to HushOS's plaintext is swept by owner, not by age alone.
- A staging folder, and a `transfers/<id>` folder before the file goes in to be sealed (`StagedSave`), names the extension process that made it (`ShareHandoff.claim`, a marker, never a lock).
- It stays while that process may run: only ESRCH counts as gone. A sheet suspended mid-seal, whose folder holds the only copy, is never swept for being quiet.
- A queue folder with no note (`handoff.json`, `shared.json`) and no transfer goes when its claimant is gone, or after a day (`sweepOrphans`, run by the app's queue).
- With App lock on the sheet can seal nothing: it leaves the files in `share-waiting` (`ShareWaiting`), readable, under complete protection, and `DriveStore.takeShared` queues them after the unlock. Each keeps its id as the upload's, and the queue drops what it has as it reads its records, before anything is sent.
- Adopting a note writes the queue's records first, and only then removes the note and the part files it read (`ShareHandoff.adopt`).

### File tools harness

- `HushOSKit/Transfers/ToolRuns.swift`: what file tools run on (docs/file-tools-design.md, section 6). One PDF is its first user (below).
- `ToolRuns.run` takes one run at a time (a second waits, told `waiting(behind:)`), runs the work on a `Thread` of its own with an 8 MiB stack under the core's `RunControl`, polls the watchdog each second and cancels the control when the calling task is cancelled.
- A thread can't be killed: cancel and the watchdog end the run for the caller at once, a request in flight is cancelled (`StoreSource` waits in slices), and the work stops at its next core call (read, produce, progress, check). The next run starts only when that thread has returned.
- Padding a cancelled run still owed comes back through `StoreSource`'s `drainLater` and is fetched in the background by `PaddingDrains.shared`: one drain at a time, at most 4 waiting, each giving up after 1 GiB (64 MiB on a metered network) or 10 minutes, the deadline cutting a request in flight; ciphertext only, no key. The run's slot is free at the cancel. `AccountStore.wipe` calls its `cancelAll()` (`ToolWork.end`). A reader takes `PaddingDrains.generation` when it is made and passes it to `enqueue`: padding handed over after a sign-out moved it is dropped.
- When a run's thread returns, `ToolRuns` calls `control.finish()`: every `VersionReader` made under it drops its chunks and its key at once, whoever still holds it. A finished run is not `isCancelled()`: read the state before `finish()`.
- `ToolReaders.reader` asks for the first address under `whileRunning(control, ...)`, so a run that ends while it waits stops waiting; renewals run inside a range's fetch, which the run's end, a drain's deadline and a sign-out cancel already.
- `DriveAPI.range` streams through `RangeLoad`, which keeps an ending that came before `start()` waited (a caller already cancelled, a task that completed first) for `start()` to take: never drop one, or the caller waits forever.
- `DriveAPI.range` streams the body (`RangeLoad`) and refuses a store that sends more than the range, by its length or as it arrives.
- `ToolRuns.budget` is the process's one `ToolBudget`: tools produce into it with their run's control, which answers the budget's generation; whoever takes a result releases it with that generation when uploaded or dropped. A release from before a sign-out's `clear()` takes nothing from the next account.
- `AccountStore.wipe` calls `ToolWork.end()` (`ToolRuns.cancelAll()`, the budget's `clear()`, `PaddingDrains.cancelAll()`): nothing runs past a sign-out, and the budget starts empty. The app's store holds `ToolWork.process`; a test's has its own, so its sign-out never ends the runs of a suite beside it. A run holds one cancellation from before it is announced until its thread ends, so a sign-out reaches it waiting, being let in or running. It marks every run ended under the list's lock before it ends any (`LiveRuns`), and a run looks at the mark when it is let in and on its thread before the work: ending them one by one lets a waiting one in meanwhile.
- The watchdog's clock is injectable (`clock:`); tests use one that moves a second per read.
- `Vault.toolReader` (`ToolReaders.reader`) gives the core's `VersionReader` over a version, fetching each chunk's range through `StoreSource` (blocking the run's thread, never a cooperative one) with the downloads' retries and address renewal.
- Tests: `ToolRunsTests`.

### One PDF (images to PDF)

- Convert, then One PDF: `NodeMenu` (a `Convert` submenu on an image, for anyone but a viewer) and the selection bar's More (`Convert` submenu, enabled only when every item is an image a PDF takes). Both set `NodeAction.onePdf`, which opens `App/Viewers/ImagesPdfSheet.swift`. Offered only where `store.mayEdit` allows (never on an image shared on its own); the sheet pins the destination folder when it opens, from the selection, and refuses images from more than one folder (`ImagesPdf.mixedFolders`).
- The sheet: a `Form` whose Order section is always in edit mode (drag handles), each row with VoiceOver actions Move earlier and Move later; Page size and Margins pickers; the name (the first image's with `.pdf` until typed); "Location, camera and other photo details are left out." Making it keeps the sheet up with its progress and Stop (asks first); the sheet can't be swiped away while it runs.
- `HushOSKit/Transfers/ImagesPdf.swift`: `ImagesPdf.make` starts a `SaveRun` (room first), reads each image in a `ToolRuns` run (the reader's address is awaited on the run's own thread, `blocking`; each image read in 8 MiB pieces by `readWhole`, since the core refuses one read past 64 MiB; a 401 under a read is thrown as itself through `SessionRefusals` and reaches `store.report`), builds the PDF with the core's `ImagesPdfWriter`, charges it to `ToolRuns.budget` as a `Lease` given back however the run ends, and saves it as a new file. Any failure or Stop cancels the save run, which removes what it made. `ToolRuns` turns a work's errors into `ToolFailed`, so a refusal is kept beside it (`Refusal`) and thrown as `ImagesPdfRefused` with the image's name.
- Decoding (`ImagesPdfImages`): a JPEG is never decoded (the core cuts its metadata); anything else through ImageIO, upright (`kCGImageSourceCreateThumbnailWithTransform`), refused past `ImagesPdf.maxPixels` (the core's `imagesPdfMaxPixels(physical memory)`) from its header. A PNG or an image with a transparent pixel goes in as premultiplied RGBA; the rest as JPEG at 0.92. HEIC reads here.
- Not yet: a row in the transfers list, and the interrupted-run prompt (`SaveRuns.interrupted` has no screen).
- Tests: `ImagesPdfTests` (PDFKit reads the PDF back; an ImageIO-made HEIC with orientation 6; the shared fixtures in `e2e/fixtures/images`).

### Image conversion

- Convert, then Format or size: the same `Convert` submenus as One PDF (`NodeAction.convert`), opening `App/Viewers/ConvertImagesSheet.swift`: Format (JPEG, PNG, WebP), Longest side (Original, 1024, 2048, 4096 px, Custom), Remove location and camera details (off). Progress and Stop (asks first) in the sheet.
- `HushOSKit/Transfers/ImageConvert.swift`: one `ToolRuns` run an image (read whole, `convert`, charged to the budget as a `Lease`), saved beside its source through `SaveRun.file` under the core's `imageConvertedName`, sized by `imageConvertSize`. ImageIO decodes upright at the size asked (HEIC included) and writes JPEG and PNG with the source's properties (orientation 1), or none but the colour space when stripping. ImageIO can't write WebP: the core's `imageWebpEncode` (libwebp through `crates/hushos-webp`) does, tagged with the profile of the space the pixels were drawn in (`unpremultipliedRGBA` returns it: sRGB for a grey or CMYK source, never that source's own), its EXIF taken from what ImageIO writes into a tiny JPEG with the 8 x 8 that ImageIO wrote over by the picture's size (`imageExifResize`).
- A failed run goes through `ImageConvert.stopped`: a cancel throws the clean-up's `SaveRunStopped`; a refusal stays itself, with the clean-up's words added when something saved before it may remain (`.left`), as `PdfPages.stopped` does. A lost session (`endsSession`) stays itself whatever the clean-up did, so `ConvertImagesSheet` reports it.
- The core's iOS static library links libwebp's C, which needs `___chkstk_darwin` from compiler-rt: Xcode links it into the app; `crates/hushos-webp/build.rs` names it for the core's own dylib only.
- Tests: `ImageConvertTests` (the shared fixtures in `e2e/fixtures/images/convert`).
- Remove location and camera details (docs/editing-design.md, "As built: cleaned share copies"): Who can open this? (`ShareItemSheet`) offers it for what `ImageClean.plan` takes (JPEG, PNG, WebP; HEIC as JPEG, never replaced). A share or New link with it on runs `ImageClean.make` (`HushOSKit/Transfers/ImageClean.swift`) first: Convert's own `ImageConvert.produce` with `ImageClean.cleaned` (`strip`, own size, own format), then a new file "<name> (cleaned).<ext>" through `SaveRun.file` (kept with `keep()` once shared, deleted with `drop()` when the share fails), or, after the alert, a new version through `SaveRun.version` and all earlier versions deleted in one request (`VersionHistory.purge`). Closing the sheet cancels the task, which cancels the run. Tests: `ImageCleanTests` (the real conversion over the real save path and `FakeWriter`).

### Archives

- A zip (by name, or `application/zip` / `application/x-zip-compressed`) opens in the viewer as its list (`App/Viewers/ArchiveView.swift`, `ArchiveScreen`), never fetched whole: `Opener.open` skips the download for it and `FileViewer` shows `ArchiveScreen` in QuickLook's place. An earlier version of a zip still goes to QuickLook.
- `HushOSKit/Transfers/ArchiveSessions.swift`: `OpenArchive` over the core's `ZipArchiveSession` (crates/hushos-core/src/tools/archive.rs), which lists from the central directory and decodes only the entries asked for, by range, from its own listing.
    - A zip kept on this phone (`Offline.localCopy`) opens from that copy (`ZipArchiveSession.openLocal` over `KeptCopy`, read by range into memory): it opens offline, and no other copy of its plaintext is made. Anything else reads the store.
    - On this phone: a kept zip whose row the session knows opens through `Opener` as any zip does (and then from its copy); one with only its offline record (kept from a share this session hasn't opened) opens in `KeptArchiveViewer` (`RecentsView.swift`, `ArchiveScreen(kept:name:)`, `OpenArchive.openKept`), never QuickLook.
    - A family's zip opens as it is now (`OpenArchive.currentRow`): its folder listed again first (no change feed), then the vault's row of that workspace unless it is older than the one tapped; that row names the version read and the crumb's name (`OpenArchive.row`). That row, not the one tapped, chooses zip or tar and the large-file card (`OpenArchive.reader`, which throws `ArchiveListConfirm` for a tar past 512 MiB until `allowLarge`; the viewer asks, Extract opens with `allowLarge` since choosing it is the decision to read all of it, as on the web and Android); a kept copy is the version tapped, so the tapped row chooses for it. `ArchiveScreen(kept:)` takes the offline record's `mime`, so a kept tar named only by its type opens as one.
    - Browsing is a viewer: no ToolRuns slot. Each call (open, unlock, preview, download) takes its turn first (`ArchiveTurns`, so waiting never counts against a watchdog), then runs on a thread of its own under a fresh `RunControl`, watchdog polled each second, cancelled with its task, `finish()`ed when the thread returns. The turn goes back when that thread ends (`threadEnded`), not when the caller hears: a cancel or a watchdog answers at once while the core may still hold its session's lock, and the next call's watchdog must not run while it waits for it (`aCancelledCallKeepsItsTurnUntilItsThreadEnds`).
    - `ArchiveSource` fetches each range under the calling thread's control (kept in the thread's dictionary), padding owed to `PaddingDrains`. A 401 it meets is kept in the thread's dictionary too (the core carries only a reason), and the call throws it as itself, its session's tag kept; the screen hands it to `DriveStore.report`, which ends the session only if it is the one in use (`aStoreRefusalOfTheSessionIsSaidAsItselfWithItsSession`).
    - The password lives in the core's session only. `close()` (leaving the viewer) cancels the archive's own calls in flight first, then closes the core's session on `ArchiveSessions.closeQueue` (concurrent: a core close may wait for a sibling's piece still being written, and holds up no other; a test's flush is a barrier), never the main thread; `ArchiveSessions.closeAll()` does the same for every archive, from `AccountStore.wipe` and from `AppModel.sessionClosed` (every path that ends a session, a 401 that keeps the account's files included). After a close every call fails ("The archive was closed.").
    - `ArchiveCalls` and `ArchiveSiblings` close with the archive: a call or a download that starts during or after `close()` is refused as it is added (no thread, no read), and a sibling made meanwhile is closed at once. Without it a download started as the viewer closed got a sibling nothing closed.
    - Leaving while the archive opens: the tree is built off the main thread, and if the screen's task was cancelled meanwhile the archive is closed there, since nothing else holds it yet.
    - A download runs on a sibling of the session (`ZipArchiveSession.sibling()`: the same listing and the password held, a reader of its own), outside the archive's turns, so previews never wait behind it. The sibling is closed when the download ends, when the archive closes and on sign-out, off the main thread.
    - An entry whose own password isn't the one held is refused `wrong-password`: the pane asks again and `unlock(_:entry:)` tries that entry first.
    - A download refused `wrong-password` (or started on a locked entry) opens the entry's pane on its password card (`passwordFor`); once that entry opens, the download goes on. An archive inside the archive that is locked keeps its preview refusal, and its Download asks for the password first.
- `ArchiveTree` is the core's `ArchiveFolders` (each folder's parent as a little-endian u32, names joined by `/`), taken once with `OpenArchive.takeFolders()` (the core keeps none after) and held as two arrays and the names' bytes: a folder costs a few bytes, never an object. Each entry carries its `folder` and `name`; the path in the screen is folder numbers. A folder's rows are made the first time they are shown, off the main actor (shown only for the folder still open; `made(in:)` hands back kept ones without waiting on a sort), and kept. The core refuses a listing past 2,000,000 folders (`LIST_FOLDERS_MAX`, `directory-too-large`).
- The registry's one lock is the copies' lock (`TemporaryCopies.forgetLock`), which forgets, proofs, `endAccount` and every gated write take. An archive's `ArchiveSessions.Scope` (its `FamilyCopyGate`, workspace, node, and whether it opened through the family's ledger) is checked in the same step as each operation: `admit` (from `OpenArchive.mark`), `whileStanding` (each downloaded piece checked under the lock, then written under the download's own lock (its `ArchiveSink.writing`), never the registry's or another download's: a slow provider holds up no forget, sign-out, screen or other download; an invalidation takes the archive out of the registry first, so a piece not yet checked is refused, and the download's cleanup waits out one already writing off the main thread, `ArchiveSink.settled`, before it removes the file), `refusal` (`stands`), `proveFamilies` and `closeFamily`. The last two are bound to the vault's `copySession`: an ended session's late proof or let-go closes nothing and fills nothing. `AccountStore.wipe` ends the session before `closeAll`, which clears the sets. Nothing in the registry takes the lock again (NSLock doesn't nest): `FamilyCopyGate.checkLocked` is the gate's check for a holder. Tested by `aLetGoOrProofOfAnEndedSessionClosesAndFillsNothing` and `aPurgeByNodeClosesOnlyAZipKnownByThatNodeAlone`.
- A family file's archive is marked with its workspace (`ArchiveSessions.admit`, from `OpenArchive.mark`); `TemporaryCopies.forgetFamily` closes those archives at once, idle ones included (the allowlist `sweepFamily` cleans copies only: every revocation closes zips through `forgetFamily` first), and posts `ArchiveSessions.familyClosed`, on which the screen drops its list and says the family's words.
- Any other archive (a share's, the account's own) is marked with its workspace (`OpenArchive.mark(_:node:family: false)`). Route 25's proof (`Vault.noteFamilyWorkspaces`) calls `ArchiveSessions.proveFamilies`, which closes those archives at once, idle or downloading, and posts `familyClosed`: from then the workspace serves only through the family's ledger, and the share's content key is gone. A mark after the proof is refused; every call and each download piece asks again (`stands`). Tested by `aZipAShareOpenedClosesWhenItsWorkspaceIsProvenAFamilys`.
- A kept zip opened by its offline record alone (`KeptArchiveViewer`, `OpenArchive.openKept(_:workspace:node:)`) is marked with the record's workspace and node; a proof closes it by either (`proveFamilies(_:nodes:)`, the nodes the purge forgot), its `KeptCopy` handle with it (`aKeptZipClosesWhenItsWorkspaceIsProvenAFamilysOrItsCopyIsPurged`).
- `ArchiveSessions` remembers, for the session (cleared by the app's sign-out): `proven` (workspaces route 25 proved family folders), `letGo` (family folders a refusal, fork or removal let go of: `closeFamily`, from `Vault.forgetWorkspaces`) and `purged` (the nodes either forgot, kept copies among them). An archive of any of them closes at once, by workspace, or by node only when it has no workspace (another workspace's colliding id closes nothing), and a mark that comes later (a zip still reading its directory when the proof or let-go came) is refused; `stands` asks `proven` and `letGo` before every call and each download piece (`aShareOrKeptZipOfAFamilyFolderLetGoOfClosesWithIt`).
- A download's file is created exclusively (`ArchiveSaveName.reserve`: `O_CREAT | O_EXCL`, the next number on each collision) through `ArchiveSaveTarget`, whose whole life (made, closed, removed) runs off the main actor. On failure it is removed only while the path still names that file (its device and inode, recorded from the descriptor, which stays open until then), under an `NSFileCoordinator` delete: a file Files or a provider moved, and another document put under its name, are both left alone (`aFailedDownloadRemovesOnlyTheFileItMadeEvenIfAnotherNowHasItsName`).
- The viewer gives each zip its own `ArchiveScreen` (`.id(current.id)`): paging from one zip to another never carries a failure, a listing or download rows over.
- What crosses the FFI from a read or a write is HushOS's words (`ErrorWords.say`, `ArchiveWords.unreadable`, `keptUnreadable`, `notSaved`), never an error's description; a 401 is kept apart on the thread, as above.
- A sign-out closes the archives of its account (`ArchiveSessions.account`, a task-local; "" for the app), and the app's clears `proven`, `letGo` and `purged`. Tests that register archives run under an account of their own, and a test's `AccountStore` wipes one of its own (`AccountStore.archives`), so another suite's sign-out never closes them or clears those sets mid-test.
- The screen builds the tree off the main thread with the archive as `pending`, so a `familyClosed` meanwhile reaches it, and asks `OpenArchive.serves` before it shows anything (`aZipWhoseFamilyGoesWhileItsTreeBuildsIsNeverShown`).
- `OpenArchive` is held to a `FamilyCopyGate` taken before the open begins (`gate`): every call, and each piece a download writes, asks it first, and a family's removal or fork, or the session's end, closes the archive and says the family's words. Tested by `aFamilyLetGoOfClosesItsArchiveAndWritesNothingMore`.
- An archive opened across a sign-out is never registered: `ArchiveSessions.closeAll()` moves a generation an open takes before it starts, and `track(archive:born:)` refuses it (the init throws, deinit closes it) The generation is taken before anything of the archive is opened, a kept copy's file included (`openKept`, `open(local:born:)`).
- A family's file whose current version is newer than the row tapped opens that version, and the viewer adopts the row (`ArchiveScreen(item:adopted:)`, as `DriveStore.fetch(adopted:)`), so its header and Send a copy judge what is shown.
- The breadcrumb shows only inside a folder or an open entry; at the top the header names the archive.
- The archive screen and the viewer's page draw their ground under the keyboard too (`.background(Alpine.ground.ignoresSafeArea())`): with the password field's keyboard up the page is shorter, and the space the keyboard leaves showed the cover's white (the band under the password card).
- Rows offer Download as drive rows offer their actions: a long-press menu, and a swipe from the leading edge.
- The entry pane says first what can't be read at all (an unsupported method or encryption, an archive inside), then asks for a password, then the large-file card.
- Entries preview from memory only: QuickLook reads only files, so it is not used for them.
    - Images through ImageIO's `CGImageSourceCreateThumbnailAtIndex`, at most 4,096 pixels a side, turned upright (`ArchiveImages`): no full-size bitmap of a 100 MB picture.
    - PDFs through PDFKit's `PDFDocument(data:)`, Markdown through `MarkdownView(data:)`.
    - Other text in pieces of at most 200 lines and 16 KB (`ArchiveText`), laid out as they scroll in.
    - Pictures are decoded and text cut in a `.task`, off the view's body (which runs on every redraw).
    - Everything else (video, audio, Office, and unknown kinds at any size) says it has no preview and offers Download.
- The large-file card per entry: `ArchiveEntries.limits` asks the core (`zipEntryPreviewLimits`, halved at 4 GB of memory or less); past the threshold Open anyway and Download, past the ceiling Download only. A stored entry is previewed under the same limits (the web reads stored entries by range at any size; this doesn't).
- Download streams the entry into a folder the person picks (`fileImporter` for a folder, under the core's `saveName`, the next free name there), a MiB at a time, and deletes what it wrote if it fails or is stopped. No temp file. The picker's flag (`picking`) is kept apart from the entry waiting for it (`saving`): SwiftUI clears the flag before the importer's completion runs. Each running download has a row of its own; leaving the viewer cancels them. An entry over 4 GiB at more than 200:1 asks first (`zipEntryAsksFirst`).
- Words are the web's (`ArchiveWords`, apps/web/src/lib/archives/words.ts; Android's data/transfers/ArchiveWords.kt). An entry's own refusal uses the entry scope ("damaged" says the item is).
- Tests: `ArchiveSessionsTests` (the password kept only until close or sign-out, every call failing after close, a download started while the archive closes getting no sibling and reading nothing, a kept file opening through `openKept` with nothing written beside it, close cancelling a call in flight at once, a kept copy opening through `openLocal`, an entry's own password tried first, the bomb and a bad stored CRC refused, a download byte for byte, a stalled call released by its cancel, the tree and a 256-part path, text pieces, the words in both scopes, the card's stages, entry dates).

## Files app (File Provider)

- `FileProviderExtension` is replicated (`NSFileProviderReplicatedExtension`).
    - Writes: folders, renames, moves, trash, uploads with thumbnails (`PreviewsAtSave` over `Thumbnails`: a picture, or a video's frame a second in, at most 30 seconds). Made before anything is looked up, through `FilesGate.open(making:)`, which keeps the request with its account.
    - Thumbnails, and the change feed as sync anchor.
- `FileProviderUIController` shows the OPAQUE sign-in inside Files when the session is gone.
- Nothing tells Files that a file is kept: `isDownloaded` isn't read of a replicated location, whose copies are the system's own. It opens without being fetched all the same.
- `documentStorageURL` asserts in a replicated extension. Decrypt into the temp directory and let Files move the file.
- A save from Files goes by the version it started from, as one from Finder does (`DiskSaves.swift`, `Vault+Disk.swift`; `apps/macos/AGENTS.md`, Saving from Finder): over someone else's it goes beside it.
- Items advertise write capabilities even for read-only paths. The simulator's volume refuses the read-only flags.

### The domain and its owner

- One domain identifier (`com.hushos.app.drive`) serves every account, so the domain has an owner.
- The owner is the account (user id and origin, `AccountOwner`) it was added for. It is recorded in `local/files-domain-owner.json` (`FilesDomainOwner`) when `FilesDomain.register(for:)` adds it.
- At every sign-in and signed-in launch (and after a sign-in from the Files sheet):
    - the same owner keeps the domain and what Files cached (removing it dropped Files' cache);
    - another owner, or none on record, gets it removed with `.removeAll` (pending folders and edits included: they are the other account's) and a fresh one added;
    - the new owner is recorded only after the old domain is gone.
- Never `reimportItems` for another account.
    - Files scans what it cached and calls `createItem` with `mayAlreadyExist`, and the extension created the last account's folders in the new account's drive.
    - Seen on the simulator after an expired session, and after a reinstall: uninstalling the app keeps the domain but drops the app group.
- The extension goes through `FilesGate` on every call (items, contents, writes, thumbnails, each enumerator pass). The session must match the recorded owner, else `NSFileProviderError(.notAuthenticated)`, and nothing reaches the server.
- Sign-out removes the domain with `.removeAll` and then the record.
- A new domain on iOS starts disabled until the person turns it on in Files (Browse, the ... menu, Edit, the HushOS switch).

### Signed out in Files

- A replicated location lists from what Files cached, so an ended session only showed a dead-end "You need to authenticate" alert.
- The extension's first `.notAuthenticated` signals the working set (`SignInPrompt`). Its failure puts the location in its signed-out state, where Files offers the sign-in sheet.
- After a sign-in, `FilesDomain.register` calls `signalErrorResolved`. Otherwise Files leaves the location "Syncing Paused" and read only.
- Files still keeps its "Authentication Required" page in the open folder until the folder is opened again.
    - Authenticate there closes at once when the session is good (`prepare(forError:)` checks first, so nobody signs in twice).
    - Sometimes that redraws the listing, sometimes not.
- Files may hand the UI controller a second request, so its once-only guard resets on every `prepare`.

### Errors and changes

- Never map an unknown error to `noSuchItem`: Files deletes the item locally.
- Only the server's "This item no longer exists." and its `trashed` code are `noSuchItem`.
    - The server says the same of every item in a drive it refuses, where they all still are. So a folder is gone only when the server then serves the same drive, workspace and feed, says it a second time, and serves the drive still, in the same session and with no refusal heard in between by any process (`Vault.surely`). Kept copies (`saidGone`) and an older app's uploads (`ownsOlderUpload`) go by the same function, and so do a family folder's feed and its kept files, with the family folder in the drive's place and its own count of refusals (`letGoes(of:)`): don't write the question a second time.
    - Every error of the extension goes through `FileProviderExtension.said`: an item is gone only when `Vault.now` finds it nowhere, which asks its last folder and then the feed. A deletion counts as done by the same rule. Otherwise the system asks again. A thumbnail's request never says gone, as that would take several questions for each.
    - A 404 without the server's words is from something in between and says nothing of the item.
    - `DriveAPIError.trashed`: the item or a folder above it is in the trash, which this location doesn't show.
    - Reporting `trashed` as a read error kept folders trashed on another device in Files indefinitely, retrying every few seconds, and a new folder of the same name showed up as "… 2".
- In `enumerateChanges`, report deletions before updates. A folder replaced by a new one of the same name arrives in one batch.
- The change feed marks a node deleted only on a verdict (gone, trashed, unopenable). A network or server failure fails the batch instead.
    - Unopenable is the node's own row, never a sibling's. When its folder is what doesn't open, nothing is said of the node and the batch goes on: the folder's own row takes the folder out of the location.

## Families

**Read [docs/families.md](docs/families.md) before changing family code:** `Families/` in HushOSKit, `App/Families/`, `Files/FamilyFileProvider.swift`, `Vault+Families.swift`, or any read, write, upload, share or kept copy of a family folder. The Mac runs the same code. The rules both phones and the Mac share are in [docs/families-clients.md](../../docs/families-clients.md): read that too, and change a shared rule on every client.

It covers the routes and records, sync, self-grants, writes, uploads, kept files, screens, marks and Info, joining, the family guard and checks, leaving, walks, managing members and roles, sharing, and families in the Files app.

Rules that hold wherever you are:

- No key of a family folder crosses the FFI, and a family write never falls back to the personal key path.
- The family guard is merged, never lowered. A store that doesn't read is unreadable, never absent.
- No answer is never read as "removed" or "empty": nothing is signed again, deleted or let go of on it.
- A family's items are named by workspace and node, never by node alone.
- An acceptance a revocation overtook, in any process, never writes its record back.

## Notifications

Design: `docs/devices-design.md` 5; as built: the same document, 13.

- `HushOSKit/Platform/PushNotifications.swift`:
    - `PushRegistrar`: register, turn off, settle (a server whose relay changed) and forget, one at a time (`PushTurns`). `forget()` is synchronous (the wipe calls it) and moves a generation; a registration is written or put back only while its session is still signed in and the generation hasn't moved. Tests: `PushRegistrarTests`.
    - The registration (handle and `deleteSecret`) is the keychain's `push-registration`. Retired handles wait in `push-pending-deletions` (not account data) until their relay answers 204 or 404, retried at every start (`PushNotifications.retryDeletions`).
    - `catchUp()` lists `GET /api/notifications` when the app opens or comes back, signed in with notifications on; event ids shown go in `state/push-seen.json`.
    - `PushContactNames`: verified, not family-trusted contacts' names in the keychain's `push-contacts` (`ThisDeviceOnly`), written from `Vault.loadSettings` while notifications are on, deleted on every wipe. The extension names a sharer only from it.
- The words, the tag and which relay may be used are the core's (`notifications.rs`). Only `https://push.hushos.com`, or in a debug build `localhost`/`127.0.0.1`.
- `apns-sandbox` on the simulator and when the profile's `aps-environment` is development; `apns` otherwise. A profile without `aps-environment` (a sideloaded build) hides the section (`PushNotifications.available`).
- Every request refuses redirects (`RefuseRedirects`).
- `HushOSKit/Platform/PushContent.swift`: a notice into notification content, the same for the extension and the catch-up, with what a tap opens (`PushOpening`) in its userInfo.
    - `push` names the place; a `family-waiting` event also carries `group` and, when the event names who waits (`waitingUserId`), `waiting`. Only lowercase UUIDs are written or read back; anything else opens less, never elsewhere.
    - A tap on it (`.letIn`) opens Let them in only when its family is the one this account is in now (`FamilySync.waitingLanding`, families read first after a cold start); otherwise it lands on the account's own family page, nothing opened. Then it pushes the family's page in Settings (`familyToOpen`) and, once route 16 is read (`reloadManaged`), opens Let them in for the person named, or with none named whoever has waited longest and isn't in another family (`FamilySync.letInTarget`). Someone no longer waiting (another manager let them in) opens nothing: the page shows as it is.
    - Tests: `PushOpeningTests`.
- `App/PhonePush.swift`: the token (from `AppDelegate`, 30-second timeout), permission asked from the switch and once per account by itself (`askOnce` over HushOSKit's `PushAsk`: on the drive's screen once it settles after a sign-in, a sign-up's words, or the first start of a build that asks; never while a sheet, dialog or alert is presented, checked again after the server's settings are read; where iOS allows HushOS already the app asks in its own words instead (MainView's "Turn on notifications?" alert, `PhonePush.offer`), and only Turn on registers; the record in `state/push-asked.json`, wiped with the account, marks `asked`, `retry` (a yes whose registration failed, made at the next start) and `decided` (the switch, either way), changed only by compare-and-set; tests: `PushAskTests`), a renewal at every signed-in start, the catch-up, taps (`opening`), and Account's section (`NotificationSettings`, loaded by Account: a section that draws nothing never runs its own task).
- `Notifications/NotificationService.swift`: writes the fallback first, then the notice; quiet fallback, written notices sound. The `push` category's hidden-preview placeholder is the fallback text (`TransferNotices.start`, which is also the delegate that routes taps and shows pushes in the foreground).
- Testing: the simulator gets a real sandbox APNs token. `xcrun simctl push` delivers a payload but does not run the service extension (seen 2026-11-09 on iOS 27), so the extension's own path is only proven on a device.
- In the simulator, a Toggle often ignores a plain injected tap; a tap with a short duration (0.15 s) works.

## Testing

Run HushOSKit's tests from `Packages/HushOSKit`:

```sh
TEST_RUNNER_SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH=6 \
    xcodebuild -scheme HushOSKit -destination 'platform=iOS Simulator,id=<udid>' test
```

- Run six tests at once, as above. Without a limit the simulator's HEIC decoder can lock up: the photo tests wait on each other inside it, holding every thread, and the run stops for good or other tests run out of time (seen twice on 2026-12-03). On a Mac with `swift test` it is `SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH`, and CI uses 3.
- The kit also compiles and is tested on a Mac, for the Mac app (`apps/macos`). `swift test` runs it here, after `apps/ios/scripts/build-core.sh macos`. GitHub runs it on `main`, by hand and on a pull request labelled `mac` (`.github/workflows/kit.yml`), when it has a Mac: so run the kit's tests on your own before a merge. A second job there compiles this app and the Mac app. The simulator's run is the iPhone's, and GitHub doesn't do it.
    - `build-core.sh macos` leaves the package with that slice alone. Run `bun run core:apple` before going back to the simulator.
    - A Mac runs the tests as the person signed in, with no sandbox. The kit reaches the shared folder and the keychain only as `AppGroup.container`, `AppGroup.defaults` and `SharedKeychain.query` give them. Those refuse a process without the app's entitlements, as iOS does, so a test never touches the person's own Library or login keychain. Never ask `containerURL(forSecurityApplicationGroupIdentifier:)` directly: macOS answers any process.
    - The temporary folder is `AppGroup.temporary`, never `FileManager`'s: a sign-out empties it, and on a Mac that one is shared with everything the person runs. No test may walk `NSHomeDirectory()` on a Mac, where it is the person's whole home folder.
- A time limit on a test counts its wait for the main thread, which every suite of screens shares, and a full run can hold that for a minute or two. Give one ten minutes: past it, `xcodebuild` ends the whole process and starts again for the rest.
- A stub transport that holds a reply never blocks `startLoading`. CFNetwork loads every URLProtocol on one thread (`com.apple.CFNetwork.CustomProtocols`), so a wait there stalls every other request too. The stub holds off-thread and finishes on the loading thread.

### What the suites cover

Identity, trust and storage:

- `IdentityUpgradeTests` (stub server):
    - one upgrade for concurrent callers;
    - the race loser adopts the winner;
    - the version 1 form refused afterwards;
    - own words equal a contact's pin;
    - a signers read held on the history or settings across a forget is not kept.
- `RollbackMarkStoreTests`:
    - sealed and naming nothing;
    - refused under another key or none;
    - a swapped or damaged record refused;
    - never lowered; eight writers lose no raise;
    - an unwritten raise fails yet counts here;
    - plaintext marks folded and removed.
- `AccountStoreTests`: no mark survives a sign-out, deletion or removal.
- `GranterTrustTests`/`PinTrustTests`: v3 pins, comparison, sealing.
- `SuccessionFollowTests`, `UpgradedContactTests`, `SignedShareTests`, `ReportOperatorTests`.
- `ContactGuardStoreTests`, `ContactTrustTests` (stub server, `ContactServer`), `ContactSettingsTests`.
- `AppGroupTests`, `CatalogueFeedTests`, `SharingRefreshTests`, `MarkdownDocumentTests`, `SaveTargetsTests`, `RotationTests`: see their sections above.
- `SaveRunTests` (the save path, `SaveRuns.swift`, docs/file-tools-design.md section 2): a run refused before anything is made, the core's room estimate (no thumbnail allowance for a result that carries none), next free names, each result signed by its own sources, `stale` versions, a version kept (and said so) through a cancel, a key-only refusal looked up again with `startedFrom` kept, clean-up by delete forever or Trash, a row kept when an item is refused or nothing answers, delete or keep at the next launch, no row written after a sign-out. The journal is in this process's own Application Support, never the app group. `OnFakeDrive/SaveResultTests`: a result from memory signed as its weakest source, holding its bytes, with no plaintext on disk while its part goes up; a version race `stale` at begin and at completion; a key-only refusal `SaveRekeyed`.
- Save path: a tool's new version leaves the file's name record as it is (no re-sign, no trust needed: docs/editing-design.md section 3); key-change retries look the destination and the file up again from the server (never the catalogue), folders included; an abort answered `completing` is asked again for about ten seconds; a sign-out abandons live runs (`SaveRuns.abandonAll` from `AccountStore.wipe`), which then write and delete nothing. A folder creation's reply must name the folder minted (`createFolder`), a key change's re-listing must name the same folder and file (`refreshed`, `SaveRuns.destinationChanged`), and a begin in another workspace than the row's is refused (`RunState.begun`). Recovery reads the row with `SaveRunJournal.row`, which throws on an unreadable file (Delete `.left`, Keep `SaveRecordNotUpdated`), never "gone". On a server without the batch route the clean-up trashes one item at a time, the session asked before each. A 401 abort is `unknown`. A 409 own-id look takes the folder only as the minted NodeRef in the run's workspace. A result the server completed but this process can't file is answered from `UploadLanded.landed`, never failed. `mayPurge` is nil (row kept) until confirmed; false only for a share the server lists. An older server's 403 `forbidden` with the pause's words is `held`. A stale version gives back its thumbnail's room; an all-404 single-item fallback is uncertain (`.refused`: the row kept, nothing settled), never denied or gone. A row names its run's targets (`destinations`): an item not found is gone only for a member (`mayPurge` true), a node never sent to be published, or while every destination is still found (`reaches`), else `.refused` (row kept); the journal's `owner` already keeps another account's rows from being offered or acted on. `interrupted` returns nothing when the session ended while it read. A clean-up's trash and purge pass the family's final gate before every send (a folder that may not be written keeps its row). `lookFolder` returns `FolderCount?` (`.uncounted` for a folder in the Trash, written as `uncounted`, never 0) and asks `stillOn` before each page. A result's begin and key wrap go under the checked folder (`uploadResult(held:)`). The held message is said only when something may remain. A completion's reply must name the node written, in its workspace (`complete`, `SaveRun.upload`): a reply's id is never adopted into a row. A destination outside the run's workspace is refused (`SaveRuns.outsideRun`), and the vault's writer refuses one an id alone would resolve to another workspace's row (`heldExactly`, IdCollision); a folder is then made under that checked row (`createFolder(under:)`), never one looked up again by id. The journal never writes over a file it can't read or decode (`SaveJournalUnreadable`; only a missing file is empty) and throws when its folder can't be synced. A `held` abort is unsettled (`AbortFate.unsettled`). Stop words go through ErrorWords (`SaveRuns.reason`), and the save errors are WordedError. A stop already under way asks `state.journal.stillOn` before every abort, trash and purge (the writer's `trash`/`purge`/`abortUpload` take it, and there is no unguarded form), and one a sign-out cut short says what may stay.
- Save path: still `completing` after the tries is `unknown` (row kept, "may have been saved"); the journal's writes throw (`SaveUnrecorded`, once more first), and a begin whose row can't be written is aborted before a part goes up; a late file that can't be removed gets a row (`keepLate`); a run checks its session at start and on every call; a refresh after a key-change pause that the change still holds up waits again, anything else stops the run; next free names come from the server (`listChildren`), never the catalogue; an older server's abort refusals are read by their words; Keep always drops the row.
- Save path: one lock per journal file (`SaveRunJournal`, removals included); a new folder's id is recorded before its creation is sent (`createFolder` `onMinted`); every failure after start goes through `stop`; a row that won't go is marked `done` (`retire`), never offered; the stop's words come from the clean-up (`remains`), and only a version whose completion was sent (`onCompleting`) may have been saved.
- Save path: `SaveRunFaultTests` fails each of a run's waits in turn (listing, folder, begin, part, completion, journal write, abort, trash, purge; network, lost answer, refusal, full disk, process death) and checks that everything published is named by a row, said to be kept, or said to remain, and that nothing offered for deletion was a finished save; a new wait goes in `Point`. A begin or completion after the run stopped throws so the vault aborts; `retire` can fail (`SaveRecordNotUpdated` from finish and Keep); journal writes are flushed (file and folder); work refused before anything is sent is `SaveRunRefusal`, never `SaveRunStopped`.
- Save path: `OnFakeDrive/SaveRunEngineTests` runs the real SaveRun over the real Vault and FakeDrive and fails each wait in turn (sampled, fixed seed); `SaveRunFaultTests` adds a crash after the server acted, an outage, and a cancel, sign-out or lock at each wait, and checks the run's words against what is there. A stop waits for folder creations already sent; journal writes use F_FULLFSYNC (file and folder).
- Save path: a 404 abort of a version whose completion was sent may have landed; the journal stores its `AccountOwner` and drops another account's rows unread; its `.next` staging file goes on a failed write, at open and in `endAccount`; FakeDrive re-keys files and folders for real (`rekeyHeld`) and checks key epochs at begin and completion; the engine harness adds a share ending (404), a sign-out and a slow journal write at each wait.
- Save path: a folder creation with no answer (`SaveRuns.noAnswer`) keeps its row when the clean-up doesn't find it (`mayExist`); `recordFolder` and `sending` count the creation under `RunState`'s lock; a stop aborts the row's uploads before it waits (answers reused by `clean`); the journal reads, writes and deletes only while its `AccountOwner` is the one signed in (nobody signed in: nothing). The engine harness's `late` fault cuts a folder creation's answer and makes it a second later (`FakeDrive.answerLater`). A folder creation answered with a plain 409 (`server(409)`, the server's `conflict` for its own id) may exist: URLSession can send a request again by itself when a reused connection drops, and there is no setting to stop it.
- Save path, recovery rules: a row records each folder whose creation was sent as uncertain (`uncertain`, id and time, written with the id before it goes) until it is answered. A clean-up that doesn't find an uncertain folder keeps the row: the folder may still be made until `SaveRuns.creationSettle` (one hour) has passed since it was sent, the bound being the client's request timeout and the network's retransmissions, not the server's upload window. When that happens after the person answered "delete" and all else was done, the row is cut down to those folders with the answer (`chosen`), and later launches only look for them, in the background of `interrupted` (never deleting): a folder found clears the answer and the row is offered again, deleted for good only as its `made` says, like any row; none found once the hour has passed lets the row go. `interrupted` returns the rows to offer at once and never waits on the network. "Keep" marks the row kept (`chosen` "keep", `done`: never offered, dropped at the next open), so a Delete chosen from an older read finds it kept (`.kept`) and sends nothing. Keep, Delete and the quiet settling of one run take turns (`SaveRuns.recovering`, a per-run turn, never the file's lock) and read the row again inside their turn before deciding. A key change's pause cut short goes through `stop` like any failure. A creation answered 409 for its own id is the folder the first send made: looked up and used. Every `folder`, `file` and `version` call counts as on its way from its first line: `finish` refuses with `RunBusy` until it returns, and once finished `stop` removes nothing and new work is refused. `endAccount` ends the session under the journal's lock. The quiet work is chained under one lock, reads each row again before acting, and writes through `SaveRunJournal.swap` (compare and write in one hold of the file's lock; the Files extension has its own journal in its own container, so no other process shares it); an interrupted clean-up checks the session and account (`stillOn`) before every request, and passes it to the writer (`trash`/`purge`/`abortUpload` `while:`), which asks it before each batch, each purge and each try of an abort; the vault's save-run `trash` and `purge` run in `writing {}` with `familyTarget`, so a family folder's clean-up passes the final gate; and `isThere` only looks at the server's listing. `interrupted(writer:)` never offers a row with nothing made: in the background it aborts that row's uploads and lets it go once none is left without an answer. A stale version whose abort the vault couldn't confirm (`SaveStale.unreleased`) keeps its id in the row, and finish leaves a nodeless row when it still can't. The journal treats a keychain read that failed (`SharedKeychain.sessionLookup` `.failed`) as still signed in.
- `TwoStepTests`, and `PasskeyStepTests` for keys and the default:
    - which server can use a key; the step opening on the server's first method; a key never offered without its request;
    - nothing asks the key before a press, and a closed sheet sends nothing and keeps the step;
    - `twoStepMethods` sent only where advertised, the retry without it, the memory per origin;
    - the sheet's bytes against `crates/hushos-core/fixtures/two-step-keys.json`;
    - the settings' Default, Add, Remove and Turn off, and the notes under the keys.

Families:

- `FamilyJoinTests`:
    - a first-use join stores the guard, writes the marker in the pin's own save and vouches for nobody;
    - a phone-first join writes `before` records for older pins in that save;
    - a not-member wipe keeps the guard, and another history after it is the hard warning;
    - a guard that can't be stored writes no record, and the next try stores it;
    - a stop between the guard and the record finishes from the joins record; a chain short of the guard is refused;
    - a wipe waits for the guard it hands back;
    - the store merges and never goes down; sign-out deletes it.
- `FamilyCheckTests`:
    - They match saves the record and a verified pin, and the member reads Verified;
    - words that don't match save nothing;
    - a first-seen pin over other keys is a conflict;
    - `familyChecks` and the marker are kept through a save.
- `FamilySyncTests` (stub server, real rosters signed by the core):
    - a member's folder opens and its creator's file is Verified by the family;
    - a chain short of the device record is refused;
    - a fork shows the warning and nothing stays open;
    - not-member wipes and keeps the pin;
    - a late acceptance never writes an older record over a newer one;
    - a pin another device saved first is never written over;
    - a stored pin ahead is accepted up to;
    - three Overtaken runs say the server keeps serving an older list;
    - an unreadable record is reset;
    - a key conflict;
    - share, links, report, this account's own keep path and versions refused before anything is sent.
- `FamilyWriteTests` (the same stub with a node tree and the write routes):
    - a new folder, rename and trash land under the folder's keys;
    - an upload into a folder reached through the previous root waits, and goes once the walk re-keyed it, under the walked key;
    - a top folder whose key isn't the committed one leaves the folder Couldn't check and refuses every write into what was opened before;
    - 409 `rotating` waits and retries; a `stale` before a wait fails; half an hour gives up;
    - a move within the folder is one server move re-wrapped by the ledger;
    - a move into one's own files uploads the bytes again and trashes the original, never the server's move or copy.
- `FamilyQueueTests` (`FamilyUploads`):
    - finishing from the stored record in a fresh process;
    - a key change mid-flight re-sealed under the walked key with no old part sent;
    - a completed upload whose row won't open landed exactly once;
    - a discarded upload aborted and its plaintext removed.
- `FamilyLinesTests`: former member, unattested re-key, mismatch naming, attested re-key lines, a bad signature's words.
- `FamilyLeaveTests`, `FamilyWalkTests`. The stub's key changes are `FamilyRotationStub.swift`: `replaceKeys`, `rekeyedElsewhere`, the rotation routes, the change feed, route 20.
- `FamilyManageTests`, `ManageNoticesTests` (stub: `FamilyManageStub.swift`): a signed invitation to manage admits a manager with the family's key sealed; a forged, forwarded, other or expired invitation's statement admits a plain member with none; an invitation after a cold start is signed.
- `FamilyRolesTests` (stub route 18 and `creatorSetsRoles` in `FamilyManageStub.swift`): promotions over unchecked pins go ahead.
- `PushOpeningTests`: a waiting notice's family and person survive to the tap; whose Let them in opens.
- `FamilyKeepTests`: what is kept from a family goes with it (a removal, a leave, a folder deleted) and with nothing else (no answer, a fork, a proof); a copy that finishes after the removal; a removal cut short; the folder's feed; a keep in a fresh process.
- `FamilyDomainsTests`, `FamilyFilesSourceTests`.

## Known residuals

Accepted by the owner; no fix in the app.

- A cold launch from a link can draw the pushed screen's navigation bar over the status bar, on iOS 26 and 27.0 (accepted 2026-10-29).
    - Back over the clock, the buttons over the battery. About 1 launch in 4 in the simulator; none seen on the Duo's 27.1 or the owner's 27.2.
    - It is an iOS bug. A Feedback report is drafted in PR #233.
- In a received share, a folder above Info's item trashed on another device leaves Info open until it is closed or an action on the item fails (accepted 2026-10-30, as on main).
- `FamilySync.forget()` on a session change clears the ledger of a vault the queue may still hold. A family upload sealing at that moment fails; its plaintext stays for Retry.
