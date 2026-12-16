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
    - `HushOSCore` is `crates/hushos-core`. `HushOSClient` is `crates/hushos-client`, which only a test uses so far (`docs/client-design.md`, section 8).
- Feature folders:
    - HushOSKit's `Sources/HushOSKit` and `Tests/HushOSKitTests`: `Account`, `Vault`, `Trust`, `Families`, `Drive`, `Transfers`, `Editor`, `Platform`. Each suite sits in its code's folder. `Resources/` holds the BIP-39 list.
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
- Signing out deletes the session, removes the Files domain and wipes everything of the account on the phone, the remembered device included. The next sign-in starts from the password.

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
- `TransferOwnership` runs them only for that account and keeps them while nobody is signed in. It drops another account's (or an unowned one's) without a request to the server.
- `AccountStore` keys the group's account data by `AccountOwner`: the same user id on another server is another account.
- `TemporaryCopies.claim` does the same for each process's temporary folder (the app at sign-in, the Files extension through its gate).
- The app checks the keychain's account when it comes back on screen (`AppModel.checkAccount`), so a sign-in from the Files sheet replaces what it shows. It checks at once, too, when the session question (`SessionWatch`) finds another session stored while it was out (`replaced`).
    - It runs over `SessionChange`: the same account's new session is adopted in place; another account's stops the last one's queue and notices first.
    - The signed-in screens are keyed by the account they show (`MainView().id(model.shownOwner)` in `RootView`): another account always gets a new `DriveStore`, never the last one's root, listings and places, however SwiftUI groups the state changes; the same account's new session is adopted (`DriveStore.adopt`).
    - Every change but none drops the last session's family sync, ledger keys and vault (`SessionChange.forgetLastSession`).
    - One check runs at a time (`OneAtATime`): an ask while one runs waits for it and shares one more run after it. Two at once each forgot the last session, so one could end the vault the other installed. An adoption whose vault ended while it waited is looked at again, never installed.

### Out of backups

`HushOSKit/Drive/Unbacked.swift` keeps the account's data on this phone and out of iCloud and computer backups.

- Covered: decrypted files (`offline`, the queue's `transfers`, Save to HushOS's `share-staging`).
- Covered: anything naming what is in the drive.
    - `state/`: the kept-file lists, the last folder, recent searches and the last email.
    - `local/`: `files-parents.json`, `account-owner`, `files-domain-owner.json`, `mirror.sqlite*`, the families' records in `groups/`, the sealed rollback marks in `marks/` and the editor's sealed drafts in `drafts/`.
- Lists the app and its extensions share go in `state/` as JSON through `Unbacked.read`/`write`. Never in the app group's `UserDefaults` or the app's own: those are plists a backup takes.
- Only folders carry the mark. An atomic write replaces a file and drops its mark, and SQLite makes its side files when it likes.
    - So no loose file at the top of the group: put it in `local/`. An older version's loose files are moved there once by `apply()`.
- A folder sign-out removes is made again with `Unbacked.folder(_:)` before each write (the queue does), never with a bare `createDirectory`.
- Make any new top folder for such data with `Unbacked.folder(_:)`. Add its name to `Unbacked.names` and, if it belongs to the account, `AccountStore.accountFiles`.
- A restore can drop `isExcludedFromBackup`, so `Unbacked.apply()` marks everything again at every launch of the app, the Files extension and the share extension.
- The temporary folder is never backed up and needs no mark.
- Group folders and the mirror are `completeUntilFirstUserAuthentication`: background transfers need them while locked.
- `TemporaryCopies.sweep` runs in the app and the Files extension.

### Errors people read

- Every failure a person reads goes through `ErrorWords.say` (HushOSKit). It returns:
    - nil for a cancellation (show nothing);
    - HushOS's own words (`WordedError`, the core's sentence);
    - or the caller's fallback. Never an error's `localizedDescription`.
- `DriveAPI` turns a request cancelled under a cancelled task into `CancellationError`, not `transport`. A tab switched mid-load once set the offline line or, through Shared's `.task`, marked every file "Couldn't check".
- A request the system cancelled (`URLError.cancelled` while the task runs: a torn-down session, a killed request) stays `transport`, retried and reported. Otherwise a failed upload looks finished.
- A save or upload loop never takes a cancellation for success. Save to HushOS stages through `StagedSave`, which puts the shared copy back and always has words.
- Store-wide state (trust, mounts) is never left to a view's task to finish.

## Design rules

- Native structure and controls, Liquid Glass from the system. No custom cards or buttons.
- Colours, radii and spacing come from `Alpine` (`packages/tokens`, generated; see `App/Theme.swift`), in both appearances. The app keeps the system font.
- Tag pills lighten their ink in the dark.
- Icons: light = mark on sheet; dark = mark on transparent (iOS backs it); tinted = white mark on black (iOS's tinted and clear styles derive from it).
- Splash: black mark on white, white mark on black.
- A Photos picker inside a Menu never presents. Use a button and `.photosPicker`.

### Navigation bar

- Every screen uses the system navigation bar (`screenChrome` in Theme.swift), so the bars move where iOS puts them (iPhone Duo's vertical strip, the tab sidebar's toggle).
- A tab root (Home, Files, Shared, Account, Search, `root: true`) has its big title on the row with its buttons (`inlineLarge`).
- A pushed screen follows Apple's Files app: the browser toolbar role (title leading, after Back), a 20pt bold title in the title slot, on the same row as its buttons.
    - UIKit documents that a large inline title moves to its own row under the buttons once there is a Back button (`UINavigationItem.LargeTitleDisplayMode.inline`). So pushed screens never ask for one.
- What sits under the title (Shared's With me / By me, Home's tags row) is a section's header. Give such a section `listRowInsets` of zero and its rows explicit insets of 20, or the rows lose their margin.
- A folder's search is the system `.searchable` field under the bar.
- A link pushes onto a tab's stack only once that tab's screen has finished appearing (`onFinishedAppearing`, UIKit's viewDidAppear, Appeared.swift).
    - Used by Files (BrowseView), the Trash (AccountView) and a share link's page (SharedView).
    - Pushed earlier, the pushed screen's bar could be laid out before the tab had its safe area.
    - What opened the app (a link, a notification, a quick action) waits for the tabs themselves to finish appearing (`MainView.appeared`). One taken sooner, as `-HushOSOpenLink` hands its link over, left the tab's title over the status bar, and a folder pushed there crashed the app (its header's buttons drawn with no `DriveStore` in their environment).
    - A notification's tap is answered by the completion handler on the main thread, never by the delegate's `async` form (`TransferNotices`): that calls it on a background thread, and UIKit throws when the tap brought the app to the front.
    - Files asks for its top folder again every ten seconds while it couldn't be read and asking may help (`rootMayLoad`), saying nothing more (`loadRoot(quietly:)`).

### Privacy on screen

- Nothing names a file on the Lock Screen. The Live Activity and transfer notifications carry counts, and a finished summary's second line says where a tap goes (Android's words).
- The app covers itself in the app switcher (`PrivacyCover`, a window above sheets).
- `PhraseGrid` hides the words while the screen is captured.
- Copies to the pasteboard are local-only and expire.

### Keyboards and password fields

- Third-party keyboards are refused (`AppDelegate`).
- The eye shows a password in place by switching the field's secure entry (`ShowablePasswordField`: no autocorrection, predictions or Writing Tools). This is safe only because the app refuses third-party keyboards.
- In the Files sign-in sheet (an extension that can't refuse them) it stays a secure field with the characters drawn over it (`revealed`).
- The recovery phrase goes into `PhraseEntry` (no autocorrection, predictions or Writing Tools).
- An approval's code goes into `CodeEntry` (`ApprovalCodeField`, App/Account/DeviceApproval.swift), a UIKit field for the same reason: no autocorrection, spell checking, capitals, predictions (bar or inline), smart punctuation or Writing Tools. SwiftUI's `TextField` can only say the first three.
    - While the screen is recorded, mirrored or AirPlayed (`ScreenCapture`), the field and the words offered under it are blurred, as `StepField` is. A code a screen shows (`ShownCode`: the asking panel's, and the one drawn on Approve) is not drawn then, as the authenticator key and the backup codes are not. No unit test: `ScreenCapture` is the app target's, which has none.

## Screens

### Home

- Search pill, tags row with a manager, recent files, an Offline section.
- No type chips. Search's kind words (`ItemKind` in HushOSKit, the web's split) find "photos", "videos", "documents" and "folders".

### Files

- The tree, with search, tag filters and a floating add button.
- Scan document is VisionKit's document camera. Its pages are made into one PDF on the phone by `ScannedPDF` in `Uploads.swift`.
- Select mode with copy, cut, move and trash for many.
- A paste bar while the clipboard holds items.
- Same-name uploads get the same replace, keep both or skip prompt the web shows.
- A new folder's row is drawn as soon as its name is given (`PendingFolders`), and a new file's for as long as the queue holds it (`PendingUploads`, read from the queue's records for the account signed in, so uploads restored at a launch and Save to HushOS's are drawn too): muted, with a spinner, no tap, menu or selection, also over a first listing's skeleton. A folder's goes when the server answers (its real row filed first, only for the session and family it began in, and ahead of any listing begun before the answer), or fails (its error said). Its node id is minted before it is sent: an accepted listing that holds that node before the answer draws it in its place, as its real row or one that doesn't open (matched by id, never by name), and a real row so drawn stays until the answer, put back into any later-landing listing that lacks it (each began before the answer; `PendingFolders.listing`). Never once it is known to have left: listed in another folder, moved or trashed from here, or moved, trashed or gone by the vault's word after a sync (`left`, `settle`); a copy put back is then taken off (`dropStale`). A family's pending folders and the rows kept for them go when it is cleared, and all of them when the session changes. A confirmed folder whose parent's first listing is still out is drawn as a real row (filtered and selectable like the rest) and merged into that listing when it lands (`ConfirmedFolders`, also what `known` finds until then); one whose parent is listed goes straight into it and isn't held. A held one is let go of when it is moved or trashed from here, when its family is cleared, and when the session changes. A file's placeholder stays after the transfer panel lets its row go, and is retired for good the first time its folder lists its node (readable or not, acknowledged or not), when its row didn't open in this process, or when the vault says a landed node moved to another folder, is in the Trash or is gone (`settle`: landed files only, all asked in one turn of the vault, one pass at a time, after each sync); a listing without it proves nothing. Every listing on screen reconciles, the offline family fallback included. A family upload whose row doesn't open lands as `FamilyUploadStep.landedUnopened`. A landing carries its record's owner and is kept or drawn only for the account of the drive told (`PendingUploads.account`); one that comes before any drive listens is handed over when one does (`LandingRelay`). A failure or a cancel takes it off (the queue row says why). A landed upload lists only its own folder again, on screen or with its first listing under way (`Landing`). Signposts: `Create folder` and `Upload start`, with a `Row added` event. Tests: `PendingWritesTests`, `PendingUploadRowsTests`, and `CreateHandoverTests` (each item drawn exactly once, pending or real, at every step from submit until its listing, through every order the answers and listings can land in).
- An item that doesn't open here is an `UnreadableRow` after the folder's rows: the web's "Unreadable item", muted and italic, with no tap or selection. A long press offers Move to Trash where the folder may be changed (`FolderCapabilities.change`), and nothing else.

#### One damaged item

Anyone who can write in a shared folder can leave a row in it that no phone opens. It is that row's problem alone (`UnreadableItem.swift`).

- `openChain` opens each child by itself. One whose own row doesn't open (`Damage.explains`: an envelope, or a later format) comes back as a `ClosedRow`. The core's other refusals (`CoreError.Input`: a family held back, a key this phone doesn't hold yet) still fail the listing, since every row would say them.
- A row held from before stays, as it was.
- `contents(of:)` is a folder's items and its `UnreadableItem`s; `children(of:)` the items alone. An `UnreadableItem` is never an `Opened`: no key and no write can take it.
- Move to Trash alone takes one (`Vault.trash(_: UnreadableItem)`, its Undo `restore`): by its id in the workspace it was listed in, nothing sealed. Without it a damaged item can't be removed from a phone, and a key change can't finish.
    - Only rows of the folder's own workspace are listed as unreadable, so no other drive's item is trashed by its id.
    - This account's Trash lists only what opens here and says how many it doesn't show (`TrashList.unread`). They are counted, and Delete All takes them, offered under the list when they are all it holds (`TrashWords.empties`). A family's Trash leaves them.
- `Damage.ofRow` turns any refusal while reading one row (a content key of the wrong length) into that row's.
- The catalogue keeps such rows in `catalogueClosed` and tries them again at each sync that brings anything (one may have waited for its folder).
    - Such a row still has a parent and a trashed mark. An old place is removed by the recorded parent (`recordedParent`), `descendants` visits each id once, and a trashed folder that doesn't open hides what is below it (`nearest`).
- `resolve` throws the row's own error for one that is listed and doesn't open, never "no longer exists", which the Files app and the keeps take for a deletion.
- What needs a whole folder:
    - Compress refuses, as on the web.
    - Copy, Save a copy and Keep on this phone take the rest and say how many were left out (`ItemsLeftOut`, `TransferWords.keptWithout`).
    - A move across drives moves the rest, and the folder stays with what didn't.
- A move across drives deletes its source, so it copies only a row as the server serves it now (`asServed`), never one held from before that a listing keeps on screen. The server checks the version alone. The source folder goes to the Trash only when all that is left in it are folders this move made at the destination.
- Tests: `DamagedItemTests`.

### Shared

- What others gave you, and By me (what you shared).

### Account

- Name, plan and storage, read only, with no way to buy (App Review 3.1.3(f)).
- Change password and delete account, through OPAQUE in the core.
- Contacts, Your twelve words, trash, sign out.
- What the plan card shows is decided by HushOSKit's `PlanDisplay`:
    - While `/api/auth/storage` names a `pool`, the card is the family's plan: "Shared with <family>" and the pool's figures. No Files row: the total is counted in whole GB.
    - It falls back to the personal plan when `pool` is absent or unreadable.
    - It names that plan only while it is live (`PlanStanding`, the web's `planStanding`: not ended and active, trialing or past_due).
    - Unpaid, incomplete or paused reads Free with the lapsed plan's words (`LapsedPlan`), said and never linked. Anything ended reads Free.
- "Not enough room" reads `StorageAllowance.free` (`availableBytes`), never quota less used.
- An upload refused for room in someone else's shared folder says the file tools' words for it (`SaveRuns.sharedFull`) and offers Retry, never Make room: that is about this person's own storage.

### People

- A sheet from Account and from the Shared header.
- Add someone and Your twelve words rows sit above the list, sorted by name. Find someone appears from eight contacts.
- Your twelve words is `OwnWordsSheet` in `Sharing.swift`. It checks the served identity first (`Vault.currentOwnFingerprint`) and closes when the session ends.

### Viewer

- `FileViewer` (App/Viewers/Viewer.swift) pages through the folder's files: a swipe across (`SwipeAcross`, a UIKit pan recognizer attached through SwiftUI, beside the content's own gestures) or the side strips, wrapping at the ends.
- Who wrote the file on screen, when that isn't simply someone checked (the mark, Saved from a link, "Added by … · Not verified"), is `FileVerdict` (App/Sharing/Unverified.swift) in the viewer and both editors: its own line under the bar, never in the bar's title, which cuts it. It asks for each only once the one before had nothing, and as a view of its own it isn't asked again while a swipe redraws the page. It follows the text size to the largest: the sentence with the name is two lines at most, cut in its middle, and "Not verified" (or that nobody confirms a saved copy's original) is whole under it.
- A person's name in a line about them is the core's `shown_name` (one line, 64 characters, nothing invisible or that turns what follows) and their address `shown_address` (the same, whole). `TrustedSigners` and `FamilySync.name` clean them once for every sentence, `SeenWriter` for "Added by"; what a check looks up stays as it was served.
- QuickLook draws in another process, and touches on what it draws never reach the app's recognizers, so a swipe can't page over it. Images and PDFs are therefore drawn in the app (App/Viewers/PagedContent.swift): `ZoomingImage` (a zooming scroll view whose zoomed view is the fitted picture, centred by insets (`ZoomFit`); ImageIO-decoded to 4096 pixels at most, one decode at a time, latest first (`LatestWins`); pinch and double tap) and PDFKit's `PDFView`. Anything they can't read (an SVG, a damaged file) falls back to QuickLook for that version, as does an animated image, which QuickLook plays. Which copy is drawn is paired with the file and version it was fetched for (`ViewerDrawing`, HushOSKit), so paging from an image to a PDF never reads the image as a PDF. Tests: `ViewerDrawingTests`. Other kinds still open in QuickLook, where only the strips step. It never begins over a scroll view that is zoomed in or can still scroll that way (a zoomed photo, a wide page), on an earlier version or over a zip's list. Whether a lifted swipe steps is HushOSKit's `ViewerSwipe` (a quarter of the width or a 400 points a second flick, the web's and Android's rule). Tests: `ViewerSwipeTests`.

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
- An unfold (or any change that turns the tabs into a sidebar, `defaultTabBarPlacement` in MainView) replaces the tabs' controllers and tears down what they presented, the viewer and the editor over it, without a close. So the open editor's work lives in the store, not the screen: `DriveStore.editorWork` (`EditorParking`, HushOSKit) holds an `EditorWork`, the `TextBox` with its text view (text, cursor, scroll and undo) and the `EditorState` (file, version it started from, baseline, save state, format, edited). The viewer presented again sees the held work (`ParkedEdit`: the file Edit was pressed on, the box, and its state) for whichever file it was (it pages there if it lists it; a rebuilt viewer starts on the file it was first opened on) and presents the editor, which takes the same text view back (`makeUIView` reuses it) and the state, with no fresh read; the keyboard comes back if it was up. Edit with work still waiting presents that work first: a new editor never opens over it. Open theirs parks a reload (`ParkedEdit.reload`): a rebuild during their read reads their version again, never the old baseline over the emptied box. Adopting parked work never starts a read: the editor's read task is keyed only on explicit read requests (the first open, Try again, Open theirs: `attempt`), never on which file the restored state names. A teardown without a close parks the work (`EditorParking.park`) and is not a close: `editorClosed` is not called, so a link held for a Discard or Keep editing question keeps waiting, and the restored editor asks again. Work is held only for the vault it was opened under and until access to the file is confirmed lost: `DriveStore.editAccess` (`EditAccess`, HushOSKit) is asked of the work's own file at the restore and at once on every family state or share listing (`checkEditorWork`), on screen or parked. A confirmed loss is the family removed (forked, refused, wiped) or the share that authorised the edit (`ParkedEdit.grant`, recorded from `editGrant` when the work is first held) gone from a listing that answered, or made a viewer's. An inconclusive refresh (the grant listed but its folder not opened, the guard unreadable, a failed listing or family check, a family folder not writable here right now, the same verdict that offers Edit) is `uncertain`: the text stays, and Save, Save on top and Save as a copy are off, with a line and Try again (`recheckEditorAccess`), until access is confirmed again. An editor on screen whose access is lost ends (`editorAccessEnded`); parked work that is lost, at a check or at the restore, finishes its close (`parkedEditorDropped`: emptied, `editorClosed`), so held links and notification intents go on. It is released by Close, Discard, Done, a family's removal and a save-and-close, and dropped with the session (`AppModel.sessionClosed`, `DriveStore.adopt`); a dropped box is emptied (`TextBox.forget`). A save on its way when the screens are torn down is cancelled; the text stays unsaved. Over the preview's limit, the side-by-side pane says so in place of the preview (no spinner, no old blocks, no sync) and comes back once the text fits. Tests: `EditorParkingTests`.
- The editor's bar keeps Close and Save on screen while either pane scrolls: iOS 27 minimizes a navigation bar on scroll by default (`toolbarMinimizationBehavior`), and on the inner display the preview's scrolling took the bar away; the preview sets `.never` for the navigation bar (`barStaysOnScroll`).
- The system's `UITextView`, monospaced at the reader's size, no autocorrection, capitals, smart punctuation, predictions or Writing Tools; a CR typed or pasted goes in as LF (`TextEditing.lineFeeds`), and a save writes it as the file's line break. No colouring on the phone. The text is read from the view only at Save (`TextBox`), never mirrored into SwiftUI state.
- Save goes through the save path (`TextSave` over `SaveRun`): a new version from the version it opened, signed as the person's own writing. The next save starts from the version this one minted (`VersionSaved.saved(_, versionId:)`), never the reply row's current one. A run whose row can't be retired is cancelled after three tries (`TextSave.end`); the version stays. Copy and Cut go to the pasteboard local-only for two minutes (`EditorTextView`). After a save the viewer shows the new version. A stale save offers Save on top (the version current now), Save as a copy (next free name, signed as the source is: `Vault.copySources`) and Open theirs after a confirmation.
- One `EditSession` per editor (HushOSKit): the vault it opened under and the opened text. Load, Save, Save as a copy and Open theirs take a token before their first wait and ask it before a run starts (`TextSave`'s `stillOn`) and before anything reaches the screen; closing, a new session or Open theirs ends earlier work.
- `TextSave` asks the session again once its run has started (room check, record) and retires the empty run if it ended; rows are checked again as the vault opened them (`TextEditing.held`: a row swapped for one moved elsewhere is absent).
- A file moved or deleted elsewhere leaves an open editor in place (Save as a copy keeps the text); a family's removal (observed on its own, `familyGone`) closes it. A link or notification asks the open editor first (Discard or Keep editing) and leaves once it has closed. Share ancestors are looked up by workspace and id (`DriveStore.known(_:in:)`). The viewer's text sniff reads at most 8 MiB + 1 byte (`readsAsText(fileAt:)`). "Still changed" after a save compares bytes (`TextEditing.same`), never `String ==`.
- Close with changes asks first; the cover can't be swiped away with changes. Leaving, a sign-out or another session (`store.vault` changing) empties the view (`TextBox.drop`). Nothing but the sealed draft is kept on the phone.
- Drafts (Editing 1c, `Drafts.swift` in HushOSKit over the core's `drafts.rs`): the unsaved text sealed under a key derived from the account key for the account and file, one record per file in `local/drafts`, out of backups, written with complete file protection (`Unbacked.protectAll` skips the folder, so a launch never lowers it). Every write, read, removal and wipe takes `local/drafts.lock` (FileLock, shared with the Files extension). The wipe first moves a generation kept in `local/drafts.generation`, then deletes (under the lock, or without it when another process holds it); a writer checks the generation again once its record is in place and deletes it if it moved, so a write asked for before a wipe in any process keeps nothing. A lookup answers `DraftLookup`: absent, unavailable (the lock not had, a file not readable now: `DraftSession.unread`, no writes until a lookup answers, asked again each turn) or found. The caps read the files' dates (set to each draft's time), never a record, and run only after the new record landed. A write turn (`DraftTimer`) about two seconds after the first change, and at once on backgrounding, on a park and after a save; `DraftRules.step` writes only editable, answered text and, back at the baseline, asks for a removal, which `DraftSession` (kept in `EditorState`, so it survives a rebuild) carries out only if, once the writes before it have landed, this session owns the draft (it wrote it, or the person restored it). Every write and removal goes through `DraftLane` in order; `DriveStore.dropDraft` (a confirmed loss: `editorAccessEnded`, `parkedEditorDropped`) uses it too. Looked for once, in `load`, at the first open only (never after Open theirs, never in `adopt`: held work is the same session's newer text, so a parked editor and a draft never both bring it back; an offer up when the screens went comes back in `EditorState.draft`), and the session is asked again after the read whatever it found. The offer is an alert (Restore, Discard); Restore replaces the text as one undoable edit with its selection and the session format it was typed under (`SaveState(format:)`), sets `startedFrom` to the draft's base when someone saved since and opens the stale choices, and when the draft's source version isn't the one just read, Save as a copy re-seals its content (`copySources(contentKnown:)`, `TextEditing.contentUnknown`). Removed by a close by choice (owned only, and not while the offer is unanswered), Discard, Open theirs and a save back at the baseline (owned only), a published copy (the source's, unless typed into since), and a confirmed loss of access; kept on an uncertain one and across another session. Tests: `DraftsTests`, `AccountStoreTests` (the wipe).
- Tables (docs/editing-design.md, "As built: tables"): a CSV or TSV (`TableEditing.open`, the core's `table_open`) gets a segmented Table/Text `Picker`; Table is `TableGridView` (App/Viewers/TableGridView.swift) over the core's `TableDocument`, read from the text view's text (again whenever it changed outside the table). The dialect and first grid are found off the main actor (`TableEditing.opening`); whether the text still fits (`TableEditing.fits`, the core's `table_fits`, nothing indexed) is asked again after every table edit, a draft restored, and when Table is chosen after typing, and Table goes past a limit. A tap edits a cell in a sheet over the editor's own protected text view (`EditorTextView.protected`, `CellTextView`: no autocorrection, predictions or Writing Tools, local-only expiring Copy), a tap on a row number or column letter opens its menu (UIKit's, from a button laid over it and asked for it: `HeaderMenu`), one held and dragged moves its row or column (`TableReorder`, a `UILongPressGestureRecognizer` on the scroll view that begins only over them; where it drops is `TableEditing.boundary` and `dropPlace`), a cell held has both menus as submenus, and a + past the last row and column adds one; each edit is the core's one `TableChange` made to the text view (`TextBox.apply`, UTF-16 ranges), so drafts, saves and the stale choices are the text editor's. A table's saves go through `SaveState.bytes(for:table:)` (the core's `table_encode`, each row's and cell's line break kept). The dialect and the tab are kept across a rebuild (`EditorState.table`, `showingTable`), and a draft carries its dialect (`Draft.table`), restored with it. Rows are lazy, columns are not: past 256 columns (`TableEditing.columnsDrawn`) or the core's 100,000 rows or 8 MiB, Text only. The grid is laid out left to right whatever the phone's language; the header menu's state is which one it is, never its items (their closures would keep the grid, and the decrypted table, after the editor closed); a drag drops where the finger lifted, and its line follows the scroll geometry once a scroll has landed, never the offset asked for. Tests: `TableEditingTests` (the shared fixture, each change made to an `NSTextStorage`).
- Tests: `TextEditingTests` (the shared fixture's byte and edit cases, byte-for-byte through `NSTextStorage`), `TextSaveTests` (a stand-in server keeping versions).

### Image editor

Editing milestone 3 (docs/editing-design.md section 2, "Images"; the core's `image_edit.rs`, held to `e2e/fixtures/images/edit/edit.json`): Edit in the viewer's bar for a JPEG, PNG, WebP or HEIC by its bytes (`ImageEditing.kind(fileAt:)` on the file the viewer fetched), at most 64 MiB, the current version, under the text editor's `mayEdit` rule.

- `ImageEditorScreen` (App/Viewers/ImageEditorView.swift) reads the version into memory as the text editor does (`editTarget`, `editBytes`), opens it with `ImageEditing.open` (refused past `ImageConvert.limits.maxPixels` by the header: "This image is too large to edit here."), and records every gesture as an `ImageEditOp` at full resolution on the image as it is then. The screen's copy is drawn by the same renderer off the main actor. Gestures are read in the stage's named coordinate space, where the image's frame is measured (a gesture's own space already carries the image's offset). No drafts. A rebuild of the screens (an unfold, a resize) keeps the work as the text editor's parking does: `DriveStore.imageWork` (`EditorParking` of `ImageEditorWork`) holds the source bytes in memory, the marks and switch (`ImageMarking.Saved`: the operations with Undo, the selection, a text being typed; the details' switch),`ImageSaveState`, session and target; the viewer presents it again (`presentHeldImageEditor`), and Close, Discard, Done, a confirmed loss of access, another session and sign-out let it go. A save on its way when the screens go is cancelled.
- `ImageEditing` (HushOSKit, Editor/ImageEditing.swift) draws with Accelerate (crop, quarter turns, flips, Lanczos resize) and Core Graphics (annotations, y down), redactions written into the pixels (alpha 255), in the source's own RGB space, and encodes JPEG at 92, PNG, or WebP through the core (lossless for a VP8L source); a HEIC saves as JPEG. `bare` strips the EXIF APP1 that ImageIO writes into a JPEG even when given no metadata, then the photo's details go in as the core rebuilds them (`image_edit_exif`, `image_add_exif`), never as ImageIO copies them: its copy brings the thumbnail and the maker note, pictures of the photo before the edit. **Remove location and camera details** (`ImageEditList.removeDetails`, a Toggle in the More menu last in the tool bar (`ImageMore`: a fourth button in the top bar leaves the name no room), off each time the editor opens) keeps the colour profile alone; it is part of the edit a save renders (`ImageEdit`), a change of its own, and never Undo's.
- Marks stay objects (docs/editing-design.md, "As built: marks that stay objects"): `ImageMarking` (HushOSKit, `@Observable`) holds the list with Undo, the selected mark, the text being typed and what a finger does, over the core's `image_marks.rs`; a drag changes `live` alone until the finger lifts. `ImageMarks` draws a mark (the save's, the screen copy's and the moving one by the same code), measures text and makes the two layers round the selected mark. `App/Viewers/ImageStage.swift` is the picture with its outline, handles, gestures and VoiceOver elements; a mark whose change the picture doesn't show yet is drawn between the layers, and never over the finished picture, where it would show what a redaction above it hides (`ImageMarking.drawn`). VoiceOver's elements stand on `outlines`, one call to the core for a list (each call hands the whole list over). `ImageTextField` is the editors' protected `EditorTextView` with clear letters laid over the text by its transform (Return a line break, Done over the keyboard); `ImageMarkBar` takes the tools' place in the bottom bar. The way from a mark's image to the picture is asked of the core once a list and mark (`ImageMarking.map(of:)`, `size`), not at every frame. A gesture the system takes away never ends: `held` and `rotating` (`@GestureState`) say so, and the mark goes back.
- Saving (`ImageSave`): rendered in a `ToolRuns` run and charged to the budget (`RenderedEdit`), then `ImageSaveState.plan` (the web's `saveQuestion`): a plain version in the text editor's `SaveSession`; a new file beside a HEIC or a motion photo while the editor still writes to it (`ImageSaveState.apart`, from `Source.savedApart` on the bytes opened; never asked, the menu's line is `heicLine` or `motionLine`); a save that hides anything a version it would leave behind shows (`ImageSaveState.behind`: every version the server lists, each against the edit by the core's `image_edit_hides_more`; one this session doesn't know is `.unread`, however old) asks first (Save as a new file, or Replace and delete the original after "Delete the original for good?", `ImageSave.replace`: asked, then saved, then every earlier version deleted only while the listing's current version is the save's), and a shared photo's location asks only of a save that removes it while one of those still shows it (`ImageShown.location`). A new file that landed but can't be found where it was saved isn't counted as saved, so the next save asks again.
- A crop being chosen (docs/editing-design.md, "As built: a crop's shape"): `ImageCropping` (HushOSKit) holds it over the core's `image_crop.rs`; `App/Viewers/ImageCropView.swift` draws the box and its row. Shift is heard by `ShiftKeys`, a first responder (`pressesBegan`, `pressesEnded`): GameController's keyboard never reported it in the simulator. The number keyboard goes away when a drag ends, never when it starts, and only a number's: with Free picked the first responder is `ShiftKeys`, and letting go of it would lose a Shift still held. Tests: `ImageCroppingTests` over crop.json.
- Edit is offered by the place's edit tools (`ImageEditing.offersEdit` over `capabilities(of:).editTools`, off during a key change). An animated image (ImageIO's frame count, a WebP's VP8X animation flag or ANMF frames, a PNG's acTL) opens to "This image is animated, so HushOS can’t edit it without losing its frames." and is never saved. A WebP is lossless when its first image chunk is VP8L, walked through the whole file by declared lengths. The header shows the read row's name and mark (`ImageEditing.marked`: moved only to a row listing the version a save published), with the family verdict held as the text editor holds it. Preview renders are detached tasks cancelled when superseded or closed, checked between operations.
- Who can open (`Vault.sharingNow(of:)`, asked of the server for each save about the file it writes, a copy made since included: the folders above it and what is shared, both fresh, never this phone's rows): private only when both answered and the folders lead to the top with none shared; anything else, someone else's place and family folders are possibly shared ("People who can open this folder"). The location question asks the core only (`ImageEditing.hasLocation`, `image_has_location`: EXIF GPS, XMP, IPTC, PNG and WebP metadata), never ImageIO's GPS dictionary.
- Replace and delete's purge goes through the vault (`ImageSave.History.vault`, `Vault.discardVersion(_:of:whileCurrent:)`: the family guard before every request), each deletion sending the saved version as `whileCurrent`; a 409 `stale` stops it at once. Save on top after a stale Replace and delete is Replace and delete again: asked again, then saved on top and purged.
- The sharing index counts only for the vault it was loaded under (`SharingReadiness`): `DriveStore.adopt` resets it, and a load that lands after another vault was adopted is dropped.
- The operations live in an `ImageEditList`: a save freezes the list it is about (`ask`) when it starts or its question opens, and until it is answered (the save's question, the deletion's confirmation, the stale choices) or the save ends, nothing changes it (the bar's Undo and Redo, the tools and the gestures are off, and `change`/`undo`/`redo` refuse); the save renders that frozen list. Hardware-keyboard Undo doesn't reach it (nothing is registered with the system's undo manager).
- A Replace and delete whose version landed but whose purge left an earlier version counts as saved, and owes the person "Saved. An earlier version couldn’t be deleted: delete it from Versions." in an alert with OK (`ImageSaveState.owesPurgeNotice`, kept across a rebuild); a close asks it first (`ImageSaveState.close`).
- Follow-ups (not done): the resize sheet keeps the dimension last typed only as the other side is worked out; after a save as a new file the header keeps naming the original's row (`marked`) while saves go to the new file.
- `ImageDecisions` (Editor/ImageDecisions.swift) holds the list and the saves' state, and is the only way from an edit to a save or its question, Save on top's included: while the server is asked who can open the file and which versions it has (`Vault.asked(of:)`, `asking`; a 401 is thrown, and the screen ends the session) the list is frozen; `close()`, the screen going and another session let go of it, and a late answer does nothing.
- Tests: `ImageDecisionsTests` (over FakeDrive: a folder moved elsewhere, a close while the server is asked, Save on top asking again), `ImageEditingTests` (every pixel case, the details kept and removed against `details/details.json`, orientation, formats), `ImageSaveTests` (against `TextBench`), `ImageReviewTests`, `ImageFinishTests` and `FamilyWriteTests.replaceAndDeletePurgesThroughTheFamilyGuard`.

### Keep downloaded

- Keep downloaded is the app's own feature (`Offline.swift`, app group container, one folder per version, the Offline section on Home).
- iOS Files never offers "Keep Downloaded" to third-party providers, even with `NSExtensionFileProviderSupportsPinning` and `allowsEvicting`. `contentPolicy`'s keep-downloaded case is macOS-only.
- Files' "Download Now" does work, through `fetchContents`.
- Family folders: see Kept files of a family, under Families.
- Kept things are found, replaced and removed by family, workspace and node (`Offline.KeptID`), never by node id alone.
    - This account's own and a share's bytes still share one layout, `offline/<node>`, by node id.
- An id goes into a path only as a UUID (`Offline.component`, `Offline.file`), a name only as one leaf (`Offline.leaf`).
- Every change of the lists goes through `Offline.changing` (a file lock: the app and the Files extension both make them). It may be taken under the copies' lock, never the other way round.
    - Without the lock it returns nil and nothing is read or changed. Signing out alone goes ahead.
    - It waits on a file and may delete many, so a screen's change goes through `Offline.apart`, never on the main thread.
- A copy's bytes are deleted before its record, so plaintext always has a record that names it.
- A copy goes only on the server's answer about its own file: a trashed row, its tombstone, or a 404 for it by itself (`Vault.isGone`). A row that stopped opening, or that the catalogue doesn't have, is no answer.
    - In a kept folder, a file the walk of the folder doesn't find has left it, unless it doesn't open. When a folder inside couldn't be read it may be in there, wherever it was before: it goes only on that answer, or once it is listed outside the folder (`Vault.leftKept`).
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
    | `thumbnails`  | sealed trailers by version id                                                                                              |
    | `documents`   | sealed workspace documents                                                                                                 |
    - Opening a mirror from before the crate drops `nodes`, `cursors` and `purged`: the next build fetches the whole feed once.
    - `commit` compares the generation and cursor the crate expects inside one `BEGIN IMMEDIATE` and answers `moved` when another writer got there first, so the crate reads the state again. The Files extension writes the same database.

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
    - The pull after the copy treats a session that ended, an account refused and a server too old as a build that asked first would: the copy stops answering (`failed`), and a server too old is said once (`catalogueBlocked`, `tellBlocked`). A refusal or a session's end, wherever it is heard (the workspace's read, the launch pull, a sync, a write's catch-up, a check between batches or before a report is taken in), goes through one helper, `withdrawCatalogue(because:)`; never decide it anywhere else. The catalogue's reads (`catalogueChildren`, `catalogueAll`, `catalogueRecents`, `catalogueTrash`, and the device-first `contentsFromDevice`, `recentsFromDevice`, `wantedRecents`) go through `catalogueStands`: once the session is ended, removed or suspended in any process, or signed out here, they answer nothing and the first of them withdraws. Whenever the catalogue stops after it may have been drawn, the vault raises `takeCatalogueWithdrawn` once, and the store, which asks after every sync and at each step of the launch, drops the own drive's listings, Recent and search's pool (family listings stay). The next build that is ready again (a 401 the session route lifted) owes every live row to the next sync's answer (`catalogueRedrawOwed`), so what the screens dropped is drawn again though nothing changed on the server, and the store lists the folders it dropped again at the next pull that answers, changed or not (`owedListings`, `OwedListings`, `FolderRelist`), with any whose first listing the session's going out stopped (nothing of it on screen, so no withdrawal owed it). Each stays owed until a listing of it is shown; one found gone or trashed then (the server's answer, or the folder's standing: the catalogue's tree lists what a trashed folder holds, so only a live one is put back) is marked failed (`folderProblems`), and the Move picker leaves it for the folder above (`MoveRecovery`). A withdrawal is told once until the catalogue builds again (`catalogueWithdrawalTold`): a read that withdrew it, then the build under way hearing the same end, clears the screens once. A read is refused, never asked of the server, while the session is out (`refuseEndedSession`: before `contents` resolves the workspace, before each page of `openListing` and the Trash, before Recent's feed read): a vault whose session ended here is unknown to the server's gate, which reads only the recorded verdicts. It runs again after each response, before anything of it is opened or indexed. Ended here (superseded: another session adopted, a sign-out) it throws `CancellationError`, whatever is also recorded of the session, so a store still on the old vault during an adoption says nothing; out only by a recorded verdict it throws the session's end. `AppModel.sessionEnded(refused:)` never suspends a session other than the one refused. A vault superseded here starts no build and no sync (withdrawing what was drawn first, so the store lets go of it; a sync waiting on its build hears a cancellation, never the session's end), its feed asks for and commits no page, and Recent's fallback ends on the session's end while it resolves rows. The mirror's writes (a feed batch, clearing another workspace, the saved workspace) run under the copies' lock while the session stands (`copySession.whileOpen`), so an account's end and the wipe after it come before or after them, never between. A session that ended between two batches is thrown as that (`runFeed` throws what stopped it), so the store's session-ended check runs.
    - Caught up (`catalogueCaughtUp`) means the last feed session got to the end: one cancelled (a 401 between batches, a mirror that didn't read) or ended short clears it, so the next write pulls first. A write refused while catching up (`CatchingUp`) was never sent and is transient: `Resumable.retryable`, the families' `unanswered`, the save runs' clean-ups and Files' errors (`serverUnreachable`) all take it for one to try again, so a queued upload keeps its sealed parts. A pull the server refused (signed out, refused, too old) is said as that.
    - The Trash (and so Empty Trash's count) answers from the catalogue only once a pull reached the end of the feed since the build (`catalogueCaughtUp`), and not while a session's rows are still opening (`catalogueOpening`); before that it is the server's listing, which offline fails. A copy may lack what another device trashed, and Empty Trash deletes everything the server holds.
    - Rows from the device are for display only until this session's pull reached the server's head (`rowsAheadOfServer`). A row may carry a key another device replaced meanwhile; a move wraps it under the new folder, the server checks only the folder's epoch, and the folder can never be opened again. Writes and feed sessions take one turn (`withFeedTurn`; a write's from preparing to its answer, nested writes inside it), so no write takes a key while a session's rows are half opened. A write lets it go while bytes move and no catalogue key is read (`outsideWriteTurn`): an upload's parts, sealing a background upload's parts to disk, and a copy's download. Its begin and completion hold it, so a sync or the launch's build waits at most one of those. A family upload waiting for a key change (up to half an hour) waits, and has the family checked, outside it too. Every write enters through `inWriteTurn` (`writing`, Trash and Restore of many, own tags, own links and shares), which first reads the server's workspace and brings the rows to the head (`catchUpBeforeWriting`, leaving what it changed owed to the screens), and refuses the write before anything is prepared when it can't (`CatchingUp`). The final gate refuses an own-drive write that would still go out on such rows, or on the saved copy's workspace, with the same error: never one that may have landed, so ending a share or link puts its grant back in the ledger. The Files and Finder extensions build no catalogue, so they never hold such rows. When the server takes a `keyEpoch` precondition on moves, send it too, without depending on it.
    - `Mirror.bodies` reads a batch by the key up to 4,096 rows and scans the table only past that: a scan per 2,000-row batch read the whole drive each time.
    - `openCatalogue` returns once the tree from the device is ready; `buildCatalogue` once the pull is done too (the tests' way). `Build catalogue` ends at ready, before the pull, which has its own `Pull feed` marks.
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
- The Trash and Empty Trash answer only from a whole tree: Empty Trash asks about what it counted, and the server deletes everything it holds.
- `children(of:)`, `recents()`, `trash()` and thumbnails answer from the catalogue first. Shared folders (other workspaces) still go to the network.
- The store opens the catalogue after `loadRoot()` (which no longer waits for the identity), draws every list from it, ends `Open drive`, then joins the build's pull (`catchUpCatalogue`). A refresh draws from the catalogue, then calls `sync()`, then draws again. `catalogueVersion` bumps when lists change.
- The family folders' index (`Vault+FamilyIndex`) still reads their feeds itself; the crate doesn't hold families yet.
- The Files extension never reads the mirror's feed. It reads the server's from its own anchor (`changes(since:)`), where `resync` on any page is right: it answers `syncAnchorExpired`, and the anchor after re-enumerating is the head. Whether it moves to the crate is still to be decided.
- Tests: `CatalogueFeedTests` (the device-first ones use `setAfterOpenBatch`, which runs between two batches, and `pickRecent`). The family stub's sequence mode (`feedBySequence`) serves pages the crate accepts; its default mode, which pages by row index, does not.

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
- A password change or key rotation ends every session on the server, so the sheets sign in again with the new password themselves.
- `Account.swift` rotates the master key and reads the recovery key.

### Two-step sign-in

`docs/two-step-design.md` 3 to 6 and 12. `TwoStep.swift` in HushOSKit holds the requests and the rules; `App/Account/TwoStep.swift` the screens. Passkeys and security keys: `Passkeys.swift` in HushOSKit, `App/Account/PasskeySheet.swift`, and their own list below.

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
    - Nothing after the last request may throw but an answered refusal; what the phone remembers is written best effort (`Auth.rotated`).
- Rotate account key shows the new words before a sign-in only when no session came of the rotation's own (`RotatedKeys.user` nil). `CheckWordsView(records: false)` checks them without a session, and `AppModel.signIn(holding:)` answers a step that names them. Stopping the app while they are held loses them.
    - Words shown with no session (after a rotation or a reset) say what the web's panel does (`apps/web/src/components/account/new-phrase.tsx`), from `StepWords.newPhrase…`. Change the wording there and on the web together.
- `OwnChange` (`AppModel.ownChange`) is what mutes "You’ve been signed out" for this phone's own rotation: raised before the request (`begin`), dropped on failure, held while the words are up and the sign-in after is out. `signedIn` clears it.
    - `CheckedWords` (account, server, the phrase's own `recoveryVersion`) is what a check made without a session records at the next sign-in, and only for a matching one.
- After a reset that gave no session, the words are shown all the same and sign-in follows (`AppModel.recoveredSignedOut`): the app leaves the session it showed (another account's is signed out) and opens sign-in with the recovered address filled. A reset nothing could confirm says `resetUncertain`, and then `signInAfterUncertainReset`.
    - From the reset's request until its words are saved, a sign-up or reset link waits (`AppModel.resetHolds`), as one does while an account is being made.
- Backup codes are shared through `CodesShare`, whose sheet has no Copy: Copy on the page (`copyBriefly`) is the only way they reach the clipboard.
- `TwoStep.confirmAuthenticator` takes only the server's two answers (`TwoStep.confirmed`): `{ backupCodes }` turned the step on, `{ replaced: true }` replaced the app, or added it beside a key (`AuthenticatorSheet.Mode.add`, said as "Authenticator app added."). Anything else with a 200, `{}` included, is a lost reply: the sheet says it can't tell whether the app was added, and the settings are read again.
- A lost change says what is unknown, in the web's sentence (`StepWords.lost(whether:)`).
- The other replies are read the same way, by the web's readers: `Auth.done` (`{ success: true }`), `TwoStep.enrolment`, `TwoStep.removed`, `TwoStep.codes`. Turning the step on without codes in the reply is lost too.
- "Remove my other devices" is offered whenever the step is turned on, whatever the device list said, and removes when ticked; never when the app is replaced. The codes show first; the removal runs behind them (an unstructured task), Done closes the codes meanwhile, and a failure is a notice.
- A copied key or set of codes leaves the clipboard after two minutes, as the recovery phrase does (the pasteboard's expiry, this phone only). The key is not selectable text: Copy key is the only way it reaches the clipboard.
- What a refusal withdraws is `StepOutcome.left`: a paused app, the app; a spent budget (`step-limited`), both kinds of code together (a passkey or security key, another device and the phrase stay, in the order offered: none is counted in that budget); `step-unavailable`, only the method that was tried.
- Password re-checks go one at a time (`PasswordTurn` (HushOSKit)): the removal of other devices behind the backup codes, and whatever password action the person starts meanwhile, never overlap. `PasswordTurn.take` gives the turn back and throws when its task was cancelled while waiting, and gives up after a minute's wait (`StepWords.tookTooLong`).
- Account › Two-step sign-in (`TwoStepView`) shows nothing on a server that has two-step off (`TwoStep.status()` is nil for 501).
- "Open in authenticator app" opens only an `otpauth://totp/` address (`TotpEnrolment.link`).

#### Passkeys, security keys and the default

`docs/two-step-design.md` 3, 6 and 12 ("What was built"). The web is the reference for behaviour and wording.

- Native only for the host the build is associated with: `passkeysUsable(serverOrigin:linkHost:)` is https and host equal to `Passkeys.linkHost`, no other port.
    - The link host is `HushOSLinkHost` in the app's Info.plist, from `HUSHOS_LINK_HOST` (the build setting the `webcredentials:` entitlement uses). The extensions carry none and name no key.
    - On any other server (self-hosted, localhost) the app names no key, so the server never lists one. Settings still list keys, with Rename, Remove and Make default, no Add, and `StepWords.keysInBrowser`. The browser path for self-hosted servers is not built.
- `twoStepMethods` (`StepMethodsField`) goes with `login/finish` and `two-step/challenge`, beside `twoStep: 1`, which never changes.
    - Sent only to a server whose `login/start` advertised it (the core's `stepMethodsAdvertised`). Refused with 400 or 422, the same request goes once more without it.
    - The advert is kept per server origin in `state/step-methods.json` (`StepAdverts`), written once the session is stored, wiped with the account. Never seen (a session from before this build): sent once, and a refusal remembered, unless the request is refused without the field too. A remembered "does not read it" is believed for a day (`StepAdverts.noFor`), then the server counts as never seen again: it may have been updated since.
- A step's methods are the server's order, never reordered (`StepOffer.methods`). The screen opens on the first; the rest are behind one Menu, Use another way.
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
- Settings rules are `TwoStepStatus` (`choosing`, `isDefault`, `canMakeDefault`, `removeWords`, `canAddKey`, `addKeyWords`, `keyNotes`). The screen is a label, what it is now and its actions: one Status row, no sentence under a heading, and `keyNotes` only says why Add is not there (ten keys, or a server this iPhone can't make a key for). The Add row reads `Add another` once there is a key. The cautions are on hushos.com/security. `GET two-step` always carries `?methods=` (`TwoStep.statusPath`).
- Adding a key (`KeySheet`): `TwoStep.startKey`, the sheet on the press of Add, `TwoStep.addKey`. A server refusal (`KeyRefused`) or a lost reply goes back to the password; a closed sheet keeps the setup.
- Not checked on a device: the system's sheet itself, for a passkey or a security key over NFC or USB. A simulator cannot run it against localhost. What a real iPhone signed in to hushos.com must show: both ceremonies complete, the server takes the answer, and a closed sheet leaves the step.

#### Approve on another device

`docs/two-step-design.md` 12 ("What was built (item 2)"). `DeviceApproval.swift` in HushOSKit holds the order of the requests and every check, and what holds the answer sheet (`ApprovalAnswer`); `App/Account/DeviceApproval.swift` the panel, the list and the sheet. The cryptography and every reply's reading are the core's.

- Asking (`DeviceAsk`): the commitment goes first; the key and nonce are revealed only on `opened`, once; the step is answered only with an approved request (`answered`). `step-pending` keeps waiting and is never an error or a wrong answer.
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
    - `ApprovalInbox` (HushOSKit) reads the list when the app comes to the front, every five seconds while Account is on screen, and when a push is shown in the foreground. Home's first row and Devices' rows open `ApprovalSheet` (MainView's sheet).
        - It asks only the approvals routes, on any server. It never follows `TwoStep.status()`'s nil (501): an account that has the step is still asked for it where setup is off.
        - Everything it holds is one session's (prompts, the request being answered, each request as first listed, `ApprovalMemory`). `load()` and `answer()` drop it all the moment the keychain's session is another one, before the in-flight guard, and a reply is used only for the session it was asked under.
    - `PromptLimit`: ten prompts a day for each class of sign-in and five for step-ups, counted by the core, kept in `state/approval-prompts.json` (wiped with the account). Counted only after the reply is known to be the current session's.
- Settings: `TwoStepStatus.showsDevice`, `deviceValue`, `canTurnOnDevice` (needs a device in `approvers`); Turn off is `RemoveMethodSheet`.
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
    1. Email and the terms.
    2. The emailed link (`AppLink.register`, `/register/complete#verify=`, in the web's apple-app-site-association).
    3. Name and password (HushOSKit `SignupRules`: lengths in UTF-16 units as the web counts them, not Swift's `count`).
    4. `AppModel.createAccount`: `Auth.register` (OPAQUE and `accountCreate` in the core; the account key never crosses the FFI), then a normal sign-in.
- No plans, prices or codes anywhere on the way.
- A sign-up link opened while signed in is not used: a notice says to sign out first.
- An older TestFlight build that predates sign-up would catch `/register/complete` links and refuse them as web-only.

### Words waiting

- `WordsWaiting` (HushOSKit, `local/words-waiting.json`) marks a new account's words, and a recovery's, as waiting.
    - It is not in `state/`, which signing in to the new account wipes.
- `RootView` shows `FirstKitView` instead of the drive while the signed-in account is the one marked.
- That lasts until the check (`CheckWordsView`) confirms the phrase, or the server says it was confirmed elsewhere.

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
- Previous keys come only from the verified chain: from the first link whose old X25519, Ed25519 and ML-DSA digest are the pin's, as the core starts it (`ContactPin.chainStart`).
- A pin follows a succession only when the person taps "Check again" (`Vault.checkAgain`). The chain is always fetched whole (`from=1`).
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
- Shares open in suite 4 only, with the granter's current keys (`ShareOpener`). One signed with a key they replaced says "Ask <name> to share it again".

### Post-quantum identities

See `docs/identity-pq-design.md`.

- `Vault.identityKeys` opens the identity once (a `Task`, so concurrent callers never upgrade twice).
- It upgrades a version 1 identity before anything signs: `identity_upgrade`, `POST /api/auth/identity/upgrade`, then open what the server stored.
    - A 409 means another device won: re-read and open that.
- `DriveStore.loadRoot` calls `prepareIdentity()` first; every signed write goes through `identityKeys` anyway.
- Own words are `identity_fingerprint_of_keys` over the four public keys the core re-derived when it opened the identity.
- A contact's words come from a lookup only when `identity_verify_keys` holds (`Contact.upgraded`). Otherwise Check it's Maya says they need to sign in once more, and They match is off.
- Generations:
    - `forgetIdentity` raises `identityGeneration`; `forgetSigners` raises `signersGeneration`.
    - `identityKeys`, `allIdentities` and `signers` keep what they read only if the generation they began under is still current; otherwise they read again.
    - Any cache built from the identity across an `await` needs the same check.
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

### Reading and marks

- `TrustedSigners` (Integrity.swift) holds, per account:
    - the current signing key, which alone verifies;
    - the keys it replaced, which yield only `retiredKey`;
    - for the account's own identities and every verified pin's.
- Writers are named from pins only (`Writer`: "you", the pin's name, "someone you haven't checked"). The server sends `{ id }`.
- `DriveStore.trust` is a `TrustState`: pending (no marks), loaded, or failed. Failed marks every record "Couldn't check" with Try again, never no mark.
- `VerdictCache` keys verdicts on everything they depend on, both envelopes included.
- Earlier versions carry their own marks in the versions list and the viewer.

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

- Shares are suite 4 (4565 bytes). `ShareOpener` opens with `HybridPublicKey`: pinned Ed25519, served ML-DSA only if its digest is the pin's.
- Shares are sealed only hybrid, to a verified or first-seen pin that agrees with the guard, with the KEM key whose digest the pin holds (`Vault.trustGrantee`).
    - Used by the share sheet, rotation and the upgrade pass.
    - Rotation leaves out anyone who fails that and says who (`RotationOutcome.skipped`).
- The upgrade pass re-seals any ledger share not in suite 4 once the grantee has a version 3 pin. It runs again right after a words check.
- Link visitor routes send the token in `x-link-token`, never the path (`PublicAPI`).
- A link made against a stale epoch reloads the item and retries once.
- Writes land in the parent folder's workspace (a shared folder is the granter's).
- The server copies within one workspace only. So the paste bar refuses a cross-drive paste, and pasting into another drive re-uploads (`copyAcross`).

### Rotation

- Revoking a share rotates the subtree (`Vault+Rotation.swift`, the web's protocol).
- Work in depth order, parents first.
- Never a node beside its parent in one batch (`deferChildren`).
    - Why: the server judges each node on its own. Another device can win the parent while this one wins the child, sealed under a key nobody kept.
- A batch goes in parts of at most 4 MiB, each node whole (`rotationParts`). Each part is settled as it lands, so a later part that stops undoes only its own nodes.
    - Test: `RotationPartsTests`.
- A parent another device re-keyed is read from the server (`adoptServedKey`) before its children are wrapped under it.
    - Test: `RotationTests.aFolderAnotherDeviceReKeysFirstNeverLeavesWhatItHoldsUnderAKeyNobodyKept`.
- Previous keys are kept for children wrapped under them.
- It opens the item and the folders above it (`openFolderChain`), and nothing beside it: an editor's damaged row in the same folder once kept a file from getting new keys after its share ended.
- Below it, a node that doesn't open is left out of the batch (`OpenedWork`) and the rest go on. The work lists it first for good, so a page nothing of which was applied is passed (`WorkCursor`), and the change ends as `RotationError.stuck` once only such are left. Family walks share the cursor.
- A row in a later format (`envelopeSuite`) waits too, in both kinds of walk, though its bytes may decode.
- A change the app's end stopped goes on at the next start: the key before comes from the row (`prevKeyEnvelope`, `keepPreviousKey`), in this account's drive as in a share.
- Shares are re-sealed only to keys the pins vouch for.
- Password links without a kept password key are reported unsealable.

## Transfers

- Uploads and downloads run a Live Activity (`Widgets/`, Dynamic Island and Lock Screen).
- Transfers hold a UIKit background task, so a lock or Home press does not suspend them at once.
- Uploads into a family folder: see Families, below.

### Save to HushOS

- Files: `HushOSKit/Transfers/SaveTargets.swift`, `Share/SaveModel.swift`/`SaveView.swift` (Android's SaveTargets).
- The picker lists Files' own folders, then each family this account is an accepted member of, under its name, with the folders this phone may write in.
- Every family call goes through the session's own `FamilySync.shared(for:)` (none once the session ended). Only while the sheet's session is still the keychain's (`SaveTargets.stands`, `SessionEnded`).
- Before sealing into a family folder, the family is checked again (`SaveTargets.open`).
- The file is then sealed as the queue's family upload (`SaveTargets.sealFamily` over `FamilyUploads.seal`).
- Its plaintext is kept beside the parts for a re-seal after a key change (`StagedSave.seal(keep:)`):
    - the sheet's copy is hard-linked in, never moved, so a refused family seal that removes the folder leaves the sheet the file to save elsewhere;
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
- A staging folder, and a `transfers/<id>` folder before the copy moves in to be sealed (`StagedSave`), names the extension process that made it (`ShareHandoff.claim`, a marker, never a lock).
- It stays while that process may run: only ESRCH counts as gone. A sheet suspended mid-seal, whose folder holds the only copy, is never swept for being quiet.
- A queue folder with no note and no transfer goes when its claimant is gone, or after a day (`sweepOrphans`, run by the app's queue).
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
- `AccountStore.wipe` calls `ToolWork.end()` (`ToolRuns.cancelAll()`, the budget's `clear()`, `PaddingDrains.cancelAll()`): nothing runs past a sign-out, and the budget starts empty. The app's store holds `ToolWork.process`; a test's has its own, so its sign-out never ends the runs of a suite beside it. A run holds one cancellation from before it is announced until its thread ends, so a sign-out reaches it waiting, being let in or running.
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
- Remove location and camera details (docs/editing-design.md, "As built: cleaned share copies"): Who can open this? (`ShareItemSheet`) offers it for what `ImageClean.plan` takes (JPEG, PNG, WebP; HEIC as JPEG, never replaced). A share or New link with it on runs `ImageClean.make` (`HushOSKit/Transfers/ImageClean.swift`) first: Convert's own `ImageConvert.produce` with `ImageClean.cleaned` (`strip`, own size, own format), then a new file "<name> (cleaned).<ext>" through `SaveRun.file` (kept with `keep()` once shared, deleted with `drop()` when the share fails), or, after the alert, a new version through `SaveRun.version` and every earlier version discarded and the list read again. Closing the sheet cancels the task, which cancels the run. Tests: `ImageCleanTests` (the real conversion over the real save path and `FakeWriter`).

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
    - Writes: folders, renames, moves, trash, uploads with thumbnails.
    - Thumbnails, and the change feed as sync anchor.
- `FileProviderUIController` shows the OPAQUE sign-in inside Files when the session is gone.
- `documentStorageURL` asserts in a replicated extension. Decrypt into the temp directory and let Files move the file.
- A save from Files goes by the version it started from, as one from Finder does (`DiskSaves.swift`, `Vault+Disk.swift`; `apps/macos/AGENTS.md`, Saving from Finder): over someone else's it goes beside it. Until 2026-12-04 it replaced whatever was current.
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
    - `DriveAPIError.trashed`: the item or a folder above it is in the trash, which this location doesn't show.
    - Reporting `trashed` as a read error kept folders trashed on another device in Files indefinitely, retrying every few seconds, and a new folder of the same name showed up as "… 2".
- In `enumerateChanges`, report deletions before updates. A folder replaced by a new one of the same name arrives in one batch.
- The change feed marks a node deleted only on a verdict (gone, trashed, unopenable). A network or server failure fails the batch instead.
    - Unopenable is the node's own row, never a sibling's. When its folder is what doesn't open, nothing is said of the node and the batch goes on: the folder's own row takes the folder out of the location.

## Families

Plan: `docs/groups-mobile-plan.md` (groups 1d). The web's counterparts are named in each item.

### Routes and records

- `GroupsAPI.swift` reads routes 2, 3, 5, 6 and 25 with the session cookie (`DriveAPI.apiRequest`/`send`).
- Family ids go into paths and file names only as lowercase UUIDs (`FamilyRecords.valid`).
- A refusal is `GroupsAPIError` (status, code, words). Status 0 is no answer.
- Only 404 `not-member` wipes a family.

### Family sync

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

### Self-grants

- Self-grants (route 23) are opened and stored through the ledger (Core 6).
- A folder whose granter's identity is gone opens once this phone (or the web) stored a self-grant at the current key.
- No key of a family folder crosses the FFI. `area_grant_open` and `open_area` are no longer exported.

### Family folders

- A folder is a family's only when route 25 lists it under the family and its id is derived under it (`checkId`).
- It is then a family folder for the session, whatever later syncs say (`Vault.familyWorkspaces`, `FamilySync.familyAreas`, `DriveStore.familyAreaGroups`).
- The personal workspace never is.
- Nodes there open only through `open_listed_node`.
- After a refusal or a fork, the core holds the family's keys back until the next acceptance.
    - `open_listed_node` refuses with "Check the family’s member list first."
    - `FamilyWords` says that as "Open the family again, then try again."
- Not-member, fork, a refusal, unchecked and waiting forget what was opened (`forgetWorkspaces`: keys, rows, ids in `files-parents.json`).
- `DriveStore.clearFamily` drops lists, names, thumbnails, marks and `tmp/opened/<id>`.
- No answer at all (`FamilySync.unanswered`, `AuthError.unreachable` included) leaves things as they were.
- A family folder row the server serves differently from what this process opened is opened through the ledger again (`Vault.open`), so a walk's re-key reaches the ledger's lineage.
- New family folder (route 21, `FamilySync.createFolder` in `Families/FamilyFolders.swift`, the core's `area_create_body`, the web's createFamilyFolder): a manager's row at the end of Family folders opens `NewFamilyFolderSheet`, laid out as Drive's New folder prompt (title in the bar, Cancel and Create beside it) but kept open, Create a spinner, while the call is signed and sent. The core names, seals and signs the top folder and grants its key to every active member; nothing of the folder's keys crosses the FFI. The name is trimmed in the app and checked by the core (`checkName`) before anything is read. It goes through `stageCall` (an earlier change unanswered is said, never sent in its place) and is built again over another manager's change (`stale`), three times at most. Once staged, anything thrown while sending is said as kept (`.pending`), never offered as a fresh Create: a second Create would send the first and make a second folder. A kept one another manager's change overtakes is said until read (`FamilyRecords.UnsaidEnd` kind `areas`, `ManageWords.folderNotMade`). Removal, key replacement and Delete family folder are still Android only.

### Writes in family folders

- Writes go through the ledger. `Vault.familyTarget` (`require_writable`) gates:
    - `createFolder`, `rename`, `move` within the folder, `copy` within the folder, `trash`;
    - `restore` back in place, or under the family folder's own top folder while the item's folder is in the Trash (`top`, the root its family's check names, listed afresh; the ledger wraps the key);
    - `purge` (Delete forever), of exactly the row given, in its own workspace: a family's or this account's, never a share's;
    - upload begin and completion.
- A folder route 25 named that the ledger doesn't hold is `FamilyWriteError.notOpen`, never the personal key path.
- Keys:
    - new keys from `new_node_key` (forgotten with `forget_node_key` when the server refuses);
    - keys a write seals under from `writable_node_key` at the epoch opened;
    - re-wraps from `rewrap_node`.
- Records signed again (a rename, a copy, a replacement's name, a copy out of the folder) take their form from `FamilySync.prior` (the core's `copy_form` over the committed chain), never the personal trust set.
- FamilySync registers itself as the vault's weak `familyJudge` on every sync.
- Report, `rotate` and this account's own keep path (`keepDownloaded`, `planKeep`) still call `refuseFamilyWrite` (`FamilyWriteError.unavailable`, "This isn’t available in family folders."); a family's file is kept through `FamilyKeeps`. Share and links go through the family's Sharing setting (below).
- Versions: listed, previewed and sent as anywhere; restoring and deleting an earlier one go through `familyTarget` (`Vault.restoreVersion`, `Vault.discardVersion`). Earlier versions are judged by the family (`FamilySync.verdicts(of:in:groupId:)`, `DriveStore.judgeFamilyVersions`), never by this person's own contacts; `FamilyVersionBook` keeps each verdict for the exact records judged, drops only the moved family's on a sync and judges its open lists again. Tests: `FamilyVersionBookTests`.
- Copy stays within its place: never between one's own files and a family folder, or two families (`FolderCapabilities.copyCrosses`, checked by paste and by `Vault.copyAcross`); Move crosses.
- Any other write that meets a key change says "HushOS is finishing a key change for this folder. Try again in a moment." (`FamilyWords.core`).
- A move between one's own files and a family folder (either way: `Vault.relocate`, `movesAcross`) is the web's `lib/drive/move-across.ts`.
    - Each file is downloaded at the version read and uploaded under the destination's keys with `moveOf` on begin.
    - The server deletes the source in the transaction that completes the upload. Nothing goes to the Trash; a source that changed fails `stale` and stays (`Vault.movedMeanwhile`).
    - A folder is made at the destination, its files moved one by one, and the source folder goes to the Trash once it holds only folders. Never purged.
- Into or out of someone's share nothing moves across drives (`Vault.mayMove`, `shareMoveRefused`): the server refuses `moveOf` there, so Copy is the route. Within one share a move is a plain move.
- The server's in-workspace move and copy are used only within one workspace.
- The move picker reaches writable family folders from Files' top level, and Files from a family folder. It offers a share only to items already in it, and never leaves a share for Files: from a folder found unavailable it goes up the crumbs, then to the share's top folder, and stays on that one said unavailable (`MoveRecovery`; tests: `MoveRecoveryTests`).

### Family uploads

- Uploads into a family folder go through the background queue with `Record.family` (group and workspace).
- Every decision is HushOSKit's `FamilyUploads` (`seal`, `finish`, `discard` over a `FamilyUpload` record, returning a `FamilyUploadStep`).
- BackgroundTransfers only applies the step (`apply`) and runs URLSession. Keep new recovery logic in the kit, where `FamilyQueueTests` can reach it.
- `seal` runs off the pump: `FamilySync.ensureOpen`, the folder listed in its own workspace, then `Vault.sealUpload(waiting:)`.
- Two seal at a time.

#### Key-change wait

- One wait (`KeyChangeWait`) covers:
    - the ledger's KEY_CHANGE_PENDING and "older workspace key";
    - the server's 409 `rotating` (`DriveAPIError.rotating`);
    - a 409 `stale` after a wait (`DriveAPIError.stale`).
- After each pause (5 s doubling to a minute) the folder is listed again and the upload sealed afresh.
- The family is checked again between pauses (`familyJudge.recheck`, sharing a check already running).
- The row says "Finishing a key change…" (`Record.keyChangeSince`, kept across launches).
- It gives up after 30 minutes with the web's words.

#### Completion

- The plaintext stays in the queue until the upload lands.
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
- A sync that wipes a family calls `BackgroundTransfers.endFamily`, which fails its queued uploads, removes their plaintext, and takes its queued keeps off the list.

### Kept files of a family

Files: `Drive/OfflineFamilies.swift` (the records), `Families/FamilyKeeps.swift` (the feed, the queue's decisions).

- A kept file and folder record the family (`Entry.groupId`, `KeptFolder.groupId`; none on older records). The bytes are in the family's own folder, `offline/family/<family>/<workspace>/<node>/<version>/<name>`. A share's or own lookup never finds them, nor a family's lookup a share's (`Offline.localCopy(of:family:)`).
- They come down only through the family:
    - the background queue's record carries `family` and `keepMark`; `FamilyKeeps.plan` and `finish` call `FamilySync.ensureOpen` and take the row from the folder's own feed;
    - the copy is decrypted in the file's own folder under the family's (`Offline.stage`, made only while its mark stands), so a removal takes it wherever it was stopped, then moved into place and recorded in one step (`rememberFamily`), only while it is still in the kept folder it was to come with and that folder is kept;
    - no answer, a refusal or a key change is `.wait`: the family's whole turn stops, and it is looked at again after 30 s doubling to ten minutes, or once the family is accepted on screen (`BackgroundTransfers.familyAccepted`). Never another path, never a deletion.
- Only two things delete a kept copy for the person:
    - the wipe after the server's not-member for the family (`FamilySync.wipe`). A missing device record or a route 2 summary is none: the server is asked (`reconcile` asks about `Offline.keptFamilies()` too);
    - an answer about the thing itself while the family's **latest** check ended accepted (`FamilySync.lastCheckAccepted`). A check with no answer, or a families list that didn’t load, takes that back, though what is open stays open (`acceptedFamilies`).
- So `followKept` (after `indexFamilies`) deletes on an opened trashed row, a tombstone, or the server's 404 for that node, the last only after the family was checked once more.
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

### Family screens

- `App/Families/Families.swift`.
- A family has two pages, `FamilyPage` with a `Part`: its folders, which Files' top row opens (`FamilyPlaceRow`, above this person's own folders), and its settings, which the folders' gear and Account's Families section open. Both are hidden on a server without families or with none. A pass within a minute is reused; pull to refresh always checks.
    - Pushed by value (`FamilyRoute`), the destinations declared at the stack's root in `BrowseView` and `AccountView` (`familyDestinations`). `DriveStore.familyToOpen` names the page to open: `.folders` goes to Files (a join), `.settings` to Account (a "waiting to join" notice).
    - The settings can be on screen over the folders, and in both tabs at once. The dialogs' state is the store's, so a page presents them only while it is the one seen (`FamilyPage.shown`); each dialog belongs to one part.
    - A leave (`LeftFamily`) takes both tabs' stacks back to their own page: the family's pages see it, and `BrowseView` itself for a family folder a link opened (Info's Folder), which has no family page under it.
    - The count on Files' row is who waits to be let in (`waitingInFamily`), read once a minute while Files' top is on screen (`countWaiting`), a manager's only.
- Both pages show the family's check:
    - the hard warning with Technical details;
    - Couldn't check with Try again;
    - not in it any more;
    - the join screen while waiting or unchecked;
    - previous keys;
    - folders the member list names that aren't its own.
- The folders page then shows Family folders; the settings page:
    - Members, with roles from the accepted list and names from route 3;
    - Technical details.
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

### Marks and Info in families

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

### Joining

See `docs/optional-verification.md` 3.2, 3.3, 6.8.

- `FamilyJoin.swift` is the web's `join.ts`. Once route 2 says active:
    1. `join_first_use` (the family guard and any settings pin as marks);
    2. the version 4 joins record is kept (`FamilyRecords.put(.joins, …)`);
    3. `accept_joining` with it;
    4. then the guard, the device record, the folders and the settings pin;
    5. the joins record goes.
- A relaunch finishes from the joins record.
- A join committed in the core but not kept here is let go of (`forgetInCore`) before it runs again.
- `/join` is parsed (`AppLinks`) and listed in the web's apple-app-site-association. Every release handles it; a build that didn't would dead-end the invitation, so none may ship.
- Screens: `App/Families/Join.swift`.
    - `InvitationSheet`: the web's words, Join and Not now.
    - `JoinSections`: "Waiting for Maya", which the family page shows for `waiting` and `unchecked`.
- While a join screen is open, `DriveStore.familyJoining` keeps background checks off the family. `DriveStore.joined` adopts the joined state.
- The hidden-words join (`group_join_preview`, `join_check`) is no longer called. `.holds` files from it are deleted at the end of a join and on every wipe.

### Family guard

See `docs/optional-verification.md` 2.8 "per family".

- `FamilyGuard.swift`: per account in `local/guard/<slot>.families.json`, beside the contact guard.
    - Same slot, same lock; sealed by `contact_guard_seal` with kind `families` under the settings key, its envelope beside it.
- Merged with the core's `merge_pin` and never lowered. A conflicting history is refused (`FamilyGuardConflict`).
- Every `accept_served`, `join_first_use`, `accept_joining` and `forget_group` gets it read afresh (`Vault.heldFamilyGuard`). A store that doesn't read is `.unreadable`, never absent.
- The guard an acceptance hands back is stored before the device record.
- `forgetInCore` is two-phase: store what `forget_group` hands back, then ask again. A guard that can't be stored stops the wipe with the storage words.
- A `not-member` wipe never touches it. Sign-out deletes it with the contact guard (`AccountStore`).
- The write barrier (the web worker's `requireGuardKept`):
    - every acceptance raises `Vault.familyGuardOwed` for its family before the core commits;
    - it is released only once the guard it hands back is stored (or it had none);
    - while raised, `familyTarget`, `writableKey` and a family upload's completion refuse with the storage words; reading goes on;
    - a failed store leaves it raised until a later sync stores the guard.

### Family checks

See `docs/optional-verification.md` 3.4, 7.2.

- `Settings.markFamilyChecks` writes `familyChecksSince` and the `before` records in the same compare-and-set save as any group pin (`Vault.saveGroupPin`).
- `FamilySync.familyChecked` (read after every accepted sync) turns what the member list vouches for into `seen` (no "Verified by") for a family taken on first use (`asFirstUse`).
- `FamilyCheck.swift`:
    - member labels (`memberStandings`);
    - Check it's Sam: `checkCode` syncs first, then `pair_code`;
    - `checkMatch` runs `pair_match` and saves the record and, when allowed, a verified pin through `commitTrust`.
- `groupWriters` passes first-seen pins as the family's word, so a planted entry over one is a key conflict.

### Leaving

Counterparts: Android's #252, the web's `family-leave.ts`.

- Leave family (route 20, `GroupsAPI.leave`) sits last on the family page.
- It is held back with `FamilyLeave.blocker`'s reason (the web's `leaveBlocker`).
- The dialog's state is the store's (`LeaveDialog`): a second press while one is in flight sends nothing.
- `ends-lapsed` names the plans (`FamilyLapsedPlan`), and the next press confirms them by id.
- A leave that lands (`FamilySync.leave`) runs the not-member wipe, which keeps the settings pin and the family guard.
- Account then reads its plan and storage again (`DriveStore.accountGeneration`).

### Walks (members' due work)

Counterparts: the web's `walks.ts` and runRotation's family case.

- A walk runs only where this device has its own reason (`FamilyArea.ownReasonToWalk`: a member-list key change it saw re-key the top folder).
- It runs through `rotate_node`, never the start route (`FamilyWalks.swift`).
- No batch holds a node beside its parent (`deferChildren`).
- A batch holds the folder's key lock (`FamilyLocks.keys`) from its first fresh key until each is committed or dropped. `Vault.newKey`/`rewrap` take it, so no write wraps under a pending key.
- A parent it needs that this vault hasn't opened is opened with the folders above it (`openFolderChain`), or found through the folder's change feed from its start with no page cap (one under a trashed folder).
- Only ok/already commit; the rest drop.
- `FamilySync.releases` publishes every family let go of from any path (sync, reconcile, leave, join, background pass). `DriveStore.attachFamilies` shows them.
- `FamilySync.familyWork` says whether the background check is wanted. A join wants it with nothing due.
- The background check is a BGProcessingTask (`App/Families/FamilyWalkTasks.swift`, `com.hushos.app.families.walks`) running `FamilySync.backgroundPass`:
    - bound to the session's tag;
    - `current` asked before every step;
    - `checkStop` (expiry) only between batches;
    - no answer, 408, 429 and 5xx are `FamilySync.transient` (retry);
    - only a confirmed not-member wipes.

### Managers: inviting and admitting

Counterparts: Android's #265, the web's outbox.ts and stageLocked. Needs #265's core change (a first-seen pin admits).

- On the family page for route 2's `members` holders (`App/Families/FamilyManaging.swift`; every decision is in `FamilyManage.swift`):
    - Invite someone (route 11);
    - Waiting to join, with Not now (26) and Let them in;
    - Invitations, with Cancel invitation (13).
- Invite someone (`FamilySync.invite`, the web's `signedInvitation`, `docs/optional-verification.md` 6.8):
    - The sheet has a "Let them manage the family" toggle; on, it says "They’ll manage the family once they’re in."
    - The app picks the invitation's id (a fresh lowercase UUID) and the core signs the invitation statement (`invitation_sign`) with roles `[members]` or `[]` and its expiry (this phone's clock + 7 days, whole seconds, once per send; the server takes it within five minutes of its own), as a manager on the committed member list. `SyncFirst`, or "Unlock your account first." on a cold start (no family sync has opened the account in the ledger yet), syncs the family once in its turn, then signs again.
    - Route 11 gets `{ email, roles, id, statement, signature }`. The server checks the statement names exactly this invitation and inviter (400 `invalid` otherwise).
- Let them in on a row opens the Let them in dialog (`LetInDialog`, `DriveStore.askLetIn`), shown once this phone has checked the invitation (`FamilySync.invitedRoles`, the core's `invited_roles` with route 16's statement and the inviter's ML-DSA key from route 6):
    - "Let {first} in?", "{Name} ({email}) joins {family} and gets the family folders.", and "{first} will manage the family." only when the statement gives `members` here; Cancel and Let them in.
    - A check that couldn't be made (the inviter's keys didn't load) says "HushOS couldn’t check this invitation right now." with Try again; Let them in is offered only after a check that succeeded.
    - The roles it showed go with Let them in (`letIn(expected:)`): a newly staged admission whose member list (`roster.statement`, `rosterParse`) gives the newcomer other roles is refused before the outbox write (`stageCall`'s `check`), so it is never kept or sent, said as "What {first}’s invitation gives has changed. Open Let them in again." A kept admission sent again isn't judged.
    - `AdmitInvitation.now` is this phone's clock (`FamilySync.clock`), read when staging, in the family's turn right before `admit_body`; a statement at or past its expiry gives nothing.
    - A statement that doesn't check out gives nothing: a plain member, nothing said to the person, logged (category `family`) as the integrity failure it is.
    - After it lands: "{first} is in {family}", plus "{first} manages the family." when the member list accepted afterwards says so. No second question.
- Let them in, once confirmed:
    1. Pins the newcomer first-seen (`addContact`, `firstSeen: "family"`). A changed account goes to the changed-account steps.
    2. In the family's turn, sends any kept admission of theirs before signing anything new. A second press while one is unanswered sends that one again.
    3. Only then stages (`stageAdmit`): synced first, route 3's head checked against the chain, route 16's keys and invitation read again, the settings read afresh. `admit_body` gets `roles: []` (anything else is refused) and the invitation (`FamilySync.admitInvitation`); the core applies only what a statement verified on the committed chain gives, and for `members` seals the family's key to the newcomer in the same call (`keySeal`).
    4. Keeps the core's call (`admit_body`) in the outbox before it is sent (`FamilyRecords.outbox*`, beside the device records, one file per call).

#### Sending kept calls

- `sendKept` reads the settings afresh before every send. A failed read sends nothing; the call stays kept.
- It lets the core judge the kept call (`outbox_open`: held, landed, superseded, send).
- It sends its body byte for byte (`GroupsAPI.sendCall`, HushOS-Client `ios/` on every send, so the server never buys a place).
- Every manager route carries `HushOS-Group-Write: 3` (`groupWriteLevel`): the server refuses an admission whose signed invitation gives roles from a lower level with 426 `unsupported`, said as "Update HushOS to do this." and never resent.
- On no answer it resends the same bytes.
- On `grants-due` it posts owed grants, then the same bytes.
- A call that carried a full 256 grants (the core's cap; more were owed) fills route 3's `due.grants` on route 22 once it lands, and so does a call found landed on reading it back (`fillDueGrants`, best effort; `GroupDetail.due`; a not-member from routes 3, 6 or 22 lets go of the family, `.wiped`). iOS has no due pass: `resumeOutbox` fills `due.grants` at every open too, so a fill that got no answer (or a kill between the landing and it) finishes then. Test: `FullCallTests`.
- On `stale` it signs again over the winner.
- It takes `not-member` as the removal (`removedInTurn`, published). The wipe deletes the family's kept calls.
- Route 17's refusals say their own words (`ManageWords.call`).

#### The staging gate

One staging gate for every roster call (`stageCall`, Android #281's).

- Every kept call of the family is sent first. What each came to is kept for the screens (`keptEnds`).
- Nothing new is staged while any is still unresolved (`Staged.waiting`, said as "An earlier change to {family} hasn’t reached the server yet. Try again once it has.").
- An admission held for other keys, whose person no longer waits on route 16, is retired first (`retireOrphan`, as Android #281's):
    - in the member list just synced: landed and quiet;
    - neither: `stale`, said "An earlier admission of {first} wasn’t sent; let them in again.";
    - still waiting, or a read that didn't answer: kept;
    - not-member and a lost session are thrown.
- A store or list that can't be read throws, never reads as empty.
- Inside the family's turn only `run`/`removedInTurn` are used (`exclusive` isn't reentrant).

#### Saying what kept calls came to

- What kept calls the resume, the gate or an earlier handover let go of came to (a refusal, an overtaken admission or role change) is kept on disk before the entry is deleted.
    - `<user>_<group>.unsaid`, `FamilyRecords.keepUnsaid`, once per outbox id, wiped with the family.
- It stays until a screen says it.
    - `sayKeptEnds` reads `keptEnds()` and says them only while its session is current.
    - Then `dropKeptEnds` lets go of those alone.
- Each action drains them on every path, answered or thrown, and `landResumed` after every resume.
- After every await in these flows, the session is checked again and handed to each refresh.
- Then said until read (`NoticeQueue`).
- List loads are numbered per family (`ManagedLoads`).
- A 401 anywhere is the lost session.
- Tests: `FamilyManageTests`, `ManageNoticesTests` (stub: `FamilyManageStub.swift`).

### Sharing from family folders

`docs/family-sharing-design.md`. Files: `HushOSKit/Families/FamilyShares.swift`, `FamilyPolicies.swift`, `App/Families/FamilySharing.swift`.

- The setting: `FamilySync.changeSharing` stages the core's `policies_body` through `stageCall` and sends it on route 7 (`ChainRoute.rosters`, POST `/groups/:id/rosters`), managers only (judged on the member list just synced). `FamilyView.sharing`, `unknownPolicies` and `mayShare` come from the accepted chain. Narrowing (to Off, or Everyone to Managers) asks first; `unknownPolicies` disables the control.
- A share or link in a family folder: `Vault.requireFamilySharing` (the family's chain through `FamilyJudge.mayShare`) before anything is looked up or sent; then, in `writing { familyTarget }`, the core's `family_share_record` (refused unless allowed), sealed under `writableKey`, sent with `record`. No entry in the personal settings ledger.
- Then its entry joins the folder's `family-shares` document: `[recordDigest, addedAt, nodeId, grantee]` (grantee a user id or `link:<id>`), one live entry per (item, grantee) pair (`FamilyGrant`). `FamilySharesList.update` over `FamilySharesLedger`: read, `family_shares_check` (entries), the change, `family_shares_sign` (entries), sealed by the ledger's `seal_document` with its key version, PUT over the version read; `stale` reads again and redoes the change (four tries), a key change checks the family and tries once more. A grant replaces its pair's entry in the same edit (`granting`: a role change never leaves the old record listed). A list that can't be written after a grant is `FamilySharesUnlisted` (partial success).
- Ending a share or link removes every entry of its pair (`ending`), whatever record the server serves for it, so a stale statement can't keep a grant listed. Done when none is left in the version written, or the list held none (no write, nothing owed). Only a write that genuinely failed leaves the pair owed (`FamilySharesPending`, `local/groups/<user>.family-shares-pending.json`, wiped with the account), left out of every later write and retried at each family check until one lands; the end says `FamilyEndUnlisted` meanwhile. Shared again, an owed pair goes.
- The device's mark of each folder's list: `FamilySharesMarks`, `local/groups/<user>.family-shares.json`, kept whole (each seen list's `records` too). A check moves it; a write keeps the mark `family_shares_sign` returned only once the PUT landed, never on a refused write. `FamilySharesMarks.store` merges under its lock (`merged`, the web's `mergeMarks`): per member list version the row that saw the newer list, so a late answer never puts an older one back. What a list holds counts as seen only from a family check's read (`seeShares`, `keepSeen`); every other write (an edit, a walk's batch, the empty list put back, a roster call) only moves the version and digest, its records those seen before that are still listed (`moved`, under the same lock; its own where none were seen before), since it may have read the list while someone who left was still on the member list.
- An End's 404 `ended` (DELETE a share or link that has ended already, for someone who may end it) is done: `DriveAPI.endGrant`, for My files too. Any other 4xx ended nothing and owes nothing. One with no definite answer (`Vault.endMayHaveLanded`) says its error and owes the removal, since the row may be gone at the next look.
- `FamilySharesMarks` and `FamilySharesPending` are written only while the vault's session stands (`Vault.sharesMarks`/`sharesPending`, `CopySession.whileOpen`), so late work of an ended session puts nothing back after the sign-out wipe. An ended grant is owed before the list is asked, so an app stopped in between still takes it off.
- Who can open a family item (Info, the viewer's foot) is `FamilyWhoCanOpen`: the family, then the item's grants and each folder's above it ("Sam, through “Trips”"; a link anywhere on the path is "Anyone with the link", said once), at most 64 steps up (the top folder is at depth 0); a query that fails, a folder that can't be found or a path that loops says "Couldn’t load everyone who can open this." with Try again, never the family alone. Expired links open nothing.
- A family folder's rows say who can open an item from `GET /workspaces/:id/grants` (`WorkspaceGrants.line`, `DriveStore.familyGrants`, read after each family check, share and end): the item's own grants only, as My files' rows. `FolderCapabilities.whoCanOpen`: my files and every family folder, never someone else's.
- The server's 409 `member`, `shared-by-other`, `too-many-shares` and `too-many-links` are said in `FamilySharingWords`.
- A walk reads the folder's list again for every batch, after the batch's work page (the first included), so a share listed meanwhile is carried. Every batch is judged by the device's mark as it was when the walk started (`familyCarry(_:judgedBy:)`), or reading the same list twice would carry what its gap ended; and the list read is checked against the newest stored mark (`familySharesCheck`), whose refusal stops the walk and ends nothing.
- Every member's device reads each writable folder's list at each family check, after the due work (`FamilySync.seeShares`, at the end of `rekeyDueItems`), since any of them may walk the folder's key change. Its mark then holds what is listed while its maker is in the family, and only that outlives them. Only while nobody has left unmarked (`departing`: route 3's `due.markLeft`, or someone the member list still says is in the family whom route 3 no longer lists as active), asked before the lists and again after them, both held to the member list version the check accepted (route 3's `head.version`), as each list read is; no mark is kept until all agree; a list that can't be read waits for the next check. This app removes nobody and marks nobody left (the web and Android do, and read the lists under the removal's hold).
- What a check asks for (`DriveStore.startRekeys`) runs one pass per family at a time through `FamilyPasses`: asked for while one runs, only the latest is kept and runs once after it, and a session that ended starts neither. Tests: `FamilyPassesTests`.
- A link the core couldn't seal again counts as ended in the report, and not in `fromRemoved`: its item is sealed once more without it (`Vault.kept`, after `rotate_drop`).
- Remove location and camera details, in a family folder too (`ImageClean`): offered where a copy can land (`editTools`), Replace and delete the original only where `FolderCapabilities.replaceOriginal` (never read-only, nor while a key change waits). A share or link with the option on is one `ImageClean.act`:
    - `ready` first, and again once Replace and delete is confirmed: the photo as its folder lists it now, still one this cleans and at the version the sheet opened, and the family checked afresh (`Vault.requireMayShareNow`, once more after a replacement's upload and before its earlier versions are deleted). Only the switch turns it off (`ImageClean.choice`); a file that can't be cleaned any more stops it (`Changed`, which hands the sheet the file as it is), never the original instead.
    - The copy's run ends as soon as it has landed, so nothing deletes it by its id; one whose record can't be let go of is never shared, and goes as a refused one does. Its share or link is made on the version-bound route with its own signed record and list entry.
    - The grant's outcome decides (`Cleaned.granting`): made, even if the list or the settings note failed (`GrantMade`), it stays; no definite answer (`GrantUnknown`), it stays and that is said; refused, or stopped before it was sent, it is removed by `DELETE /nodes/:id/while-only/:versionId` (`Vault.removeCopy`), which names the folder it was saved into and the metadata version it was made with, and refuses once someone changed, moved, renamed or shared it. A server without that route removes nothing, and the plain trash and delete are never tried.
    - Closing the sheet stops a share or link up to the moment its request goes out, the write gate included; from there it runs to its answer (`DriveAPI.Dispatch`), as does what follows it (`Vault.toItsEnd`). A closed sheet's outcome is a notice.
- "Replace “x” and delete the original?" is asked once who could already have it is read: the folders above and every grant on the way as they are then (`Vault.reachNow`), in My files too. It names the family first, then everyone outside it, whoever shared it with them (`ImageClean.whoHadIt`). A lookup that fails takes nothing from what the others found; that it isn't all is said first. Links past their end date count here, not in Info.
- My files: an End takes the person or link out of the settings ledger before the DELETE and puts it back when the server definitely refuses (409 `conflict`: shared again since), so the newer share is sealed at the next key change. An answer that never came leaves it out.
- Epochs and versions the server sends are converted with `UInt64(exactly:)`, never `UInt64(_:)`, which stops the app below zero: a bad previous epoch drops only the previous envelope, the rest are refused.
- Inside a share whose owner's key change is running, the key before is kept beside the new one (`Vault.openReceived` from `prevShareEnvelope`, `keepPreviousKey` from a folder's `prevKeyEnvelope`), since what the change hasn't reached is still wrapped under it. Test: `NodeCacheTests.whatAKeyChangeHasNotReachedInAShareStillOpens`.
- Ending a share or link in a family folder (the share sheet, a link turned off, the managers' list: `Vault.endFamilyShare`, DELETE `/shares/:id` or `/links/:id`) gives the item new keys: `Vault.rekeyFamilyItem` starts a Drive rotation of that node and walks it with the family carry (`walkFamilyFolder`, which starts at a file through its folder). 403 `forbidden` is the folder's top folder (`.top`: left due for Replace keys, Android only today), 409 another key change (`.busy`): left due. A manager's device re-keys what is still due (GET `/workspaces/:id/rekeys`) after every family check and in the background pass (`FamilySync.rekeyDueItems`), first walking an item's key change that route 25 still names (`FamilyArea.itemWalkTarget`; a member resumes one only if it started it, kept in `FamilySharesPending`). A top folder left due gets Replace keys from a manager's iOS device (`FamilySync.replaceKeys`, FamilyReplaceKeys.swift: route 29's root, an epoch drawn through the family's write gate, the folder's documents and the shares' records in an `AreaRotation`, the core's `area_rotation_body` staged and sent on route 24); the walk from the new top follows as any key change's.
- Received from a family folder: `SharedWithMeView.family` (the family, who made it, their record). The row says "From Maya in Lindqvist family" (`FamilyShareFrom.line`) and Unverified only when the core's `share_record_check_as_grantee` fails under the maker's keys as `trustGranter` vouches for them (`FamilyShareFrom.holds`); that takes the writer mark's place.
- The share sheet in a family folder: "Everyone in <family>" labelled Family, and you as "Family member", never Owner.
- Walks: a node with shares or links goes through `rotate_node_carrying` with the batch's `FamilyCarry` (the list opened with `open_document`, "" when it doesn't open; the served rosters; the walk's starting mark); what it carried is wired back as `shares`/`links`/`unsealableLinks`. After a batch the server took, the walker keeps `carry.mark()`; a list the carry found unreadable (`carry.unreadable()`: its grants all end) is written again once, empty, by `family_shares_replace` over the version served and the newest mark stored, its mark kept once that PUT lands; later batches still move the mark. A Replace keys call keeps each `carries[].mark` once it lands. `WalkOutcome.walked(FamilyCarryTotals)` is said to a manager on the family page (`FamilySharingWords.carried`). A list that doesn't verify carries nothing: those nodes wait (`WalkStopped.shared`).
- Tests: `FamilySharesListTests`, `FamilySharingTests` (stub routes in `FamilyManageStub.swift`), `FolderCapabilitiesTests`.

### Managers: roles

Counterparts: Android's #276. Files: `HushOSKit/Families/FamilyRoles.swift`, `App/Families/FamilyManaging.swift`.

- A member's menu offers:
    - Let them manage the family / Stop them managing the family (`changeRole`, route 18, `roles_body`);
    - for the organizer, Make them the organizer (`handOver`: billing `To` them, then `StepDown`, `handover_body`).
- Each is confirmed in Android's RoleConfirm words (`FamilyRoleDialogs`) and goes. No role waits for a check of their words: the manager rule was dropped 2026-12-01, and Check it's {first} stays optional in the member's menu.

#### Kept role changes

- `callFor` first sends their kept role change of the same operation (`RoleOperation`: grant, take, billing to them, step down).
    - The operation is noted beside the entry as `<…>.op` before it is written, since all four share their `member` route.
- Another operation, or an entry with no note, is sent too but never said as this one's. Its end is kept to be said, and this one goes on.
    - Landed or overtaken: a request the member list then already satisfies is done.
    - Settled: the loop goes on to the next entry and never sends that deleted entry again.
- While it is unresolved, this one answers `waiting`.
    - Except the handover's billing step (`waitsKept`): it stays pending with its record kept unstaged, so the next open goes on with it once the earlier change lands, as on Android.
- Then it stages through the gate, re-signing over another manager's win.
- Each attempt judges the freshly synced member list:
    - billing is given only while this account holds it and no other handover is half done (`handoverToFinish`);
    - the step down only while the person it was handed to holds billing (else `organizerFirst`, or who holds it now).

#### The handover record

- The handover is kept before its first call (`FamilyRecords.markHandover`): `<user>_<group>.handover` in the outbox folder, wiped with the family.
- It is left as it is when the same handover is confirmed again, so `staged` survives a second press.
- It is `staged` once billing's call is kept.
- One this attempt made and never staged goes when a read before staging throws, so the next open never hands over a handover the screen said failed.
    - Unless billing's call to them is already kept (`billingKept`: an entry noted billing-to, about them), which is staged in fact.
- Whatever the marker says, billing's call ending marks the handover staged before its entry goes.
- Its step down refused for good retires the handover (`handoverHears`). Both are still organizers, and Finish handing over to {first} is the person's to press.
- The next open finishes it (`resumeOutbox(handed:)` → `finishHandover`). A failed sync is never read as done.
- `handed` is told only after the family's turn is let go of, since its listener syncs the family and `exclusive` is not reentrant.
- Both organizers: the page says "{first} is an organizer now, and so are you still." with Finish handing over to {first}.

#### Sessions and answers

- A settings read that doesn't answer is `pending` only for the caller's own kept call. `sendKept(only:)` reads whose it is from the entry; anyone else's, or one that doesn't open, is `other`.
- Answers land only in the session they began in (`familyAnswer`). A pending or refused end reads the family again.
- The change in progress and the open asks are per session. `resetFamilies` clears `roleAsk`, `lettingIn` and `letInOpening` and resets `RoleChanges`, whose generation keeps the old session's late `end` from freeing the new one's.
- Tests: `FamilyRolesTests` (stub route 18 and `creatorSetsRoles` in `FamilyManageStub.swift`).

### Families in the Files app

Files: `FamilyFiles.swift`, `Files/FamilyFileProvider.swift`. The PR (#282) lists every wait followed by a destructive step and what it rechecks.

#### Locations and records

- One replicated domain per family, `com.hushos.app.family.<groupId>` (`FamilyFileIds`), named the family's name, read only.
- Its top level is the family's openable folders (route 25 proved, the ledger opened).
- Items are named `<workspace>:<node>`, never by node alone.
- Each location has a record in `local/files-family-domains.json` (`FamilyDomainRecords`) and stands only while the record does. A record holds:
    - owner, name, the family's folders;
    - the generation it was written at;
    - a revision new on every acceptance, so two acceptances of one account and generation still differ.
- The file also holds each family's revocation generation. All of it is written under `local/files-family-domains.lock`.
- An acceptance of a renamed family adds the existing domain again with the new name (`add` updates it).

#### Let-gos

- A definite let-go is posted by any process (`FamilyReleases(lettingGo:)`, `Revised.letsFilesGo`): a not-member wipe, a fork, a definite refusal, waiting or unchecked. It may be found by the app, the background pass or the extension's own sync.
- Never a let-go: a sync that failed for no answer, a timeout, a 408, 429 or 5xx, or a lost session. These are told apart by `Revised.cause` from `FamilySync.revisedRun`.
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

#### Removals and adds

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

#### Acceptance adds the location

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

#### Extension admission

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
- Only no answer (offline, a timeout, a 5xx), on route 2 or in the sync, keeps a view held from before.
- A 401 there asks for the sign-in sheet (`FamilyFilesError.signedOut`).
- The sign-in sheet is asked for per location, once until someone signs in (`SignInAsks`). So a family location that loses its session gets the sheet too.
- A location recorded for another account than the one signed in is refused alone (`FilesGate`'s `refusedForeign`).
    - The process is claimed for the account signed in, and a family location of the other account is removed.
    - Only nobody signed in clears the process (`changed(nil)`).
- `FilesGate` follows the session per copy epoch (`TemporaryCopies.follow`).
    - A new token, the same account's included, ends the old session in the process, so its late let-gos and downloads act for nothing.
    - `follow` takes only the session the keychain holds as it follows (read under the copies' lock). A call that read the old token before another followed the new one moves nothing back; the gate reads again.
    - A gate's cached value keeps the copy epoch it was made in, and is made again once that moved.

#### Listings and downloads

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

#### Sweeps and folder records

- The extension sweeps family copies no record names (`sweepUnrecorded`):
    - when it starts;
    - when a domain goes;
    - as it refuses a family whose record is gone.
- So that the folders a sweep keeps stay current, the extension merges the folders it accepts into the record before serving them (a folder made while the app was closed).
    - Under the lock, only while its session stands, no let-go is pending, and the record is still its account's at the family's generation now.
- A folder the record couldn't be made to name (two tries) isn't served (`.unavailable`, retried on every call), while those it names are.

#### Change feed

- Changes come from each folder's own feed (`Vault.familyChanges`), anchored per folder (`FamilyAnchor`).
- The cursors are route 25's, read just before the folders they come with were checked. An anchor (a new folder's too) only ever takes those, so it never sits past a change the folders shown don't hold.
- A key change met while reading is no verdict (`FamilyFilesError.keyChanging`: the ledger's pending, older or newer key, epochs, `rotating`, `stale`).
    - The batch fails with the anchor where it was, the family is checked again, and Files asks again.
- A full listing (`folders`, `anchor`: Files' first look, or after its anchor expired) asks again the same way when a folder this source has shown open doesn't open now.
    - One it never showed open is left out, so it can't hold the others back.
- Every read shares one classifier for this (`serving`: `.keyChange`, and the cached check dropped). So a listing or look-up that meets a key change is asked again too, never a corrupt file.
- A folder the family still lists that doesn't open here yet (a re-key between the member list and the folders) is treated the same, in the feed and for its items.
- A folder the family no longer lists is deleted.

#### What counts as a deletion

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
    - A tap on it (`.letIn`) opens Let them in only when its family is the one this account is in now (`FamilySync.waitingLanding`, families read first after a cold start); otherwise it lands on the account's own family page, nothing opened. Then it pushes the family's page in Account (`familyToOpen`) and, once route 16 is read (`reloadManaged`), opens Let them in for the person named, or with none named whoever has waited longest and isn't in another family (`FamilySync.letInTarget`). Someone no longer waiting (another manager let them in) opens nothing: the page shows as it is.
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
- The kit also compiles and is tested on a Mac, for the coming Mac app. CI runs it (`HushOSKit on macOS`), and so does `swift test` here, after `apps/ios/scripts/build-core.sh macos`. The simulator's run is the iPhone's, and CI doesn't do it.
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
- `SuccessionFollowTests`, `SignedShareTests`, `ReportOperatorTests`.
- `ContactGuardStoreTests`, `ContactTrustTests` (stub server, `ContactServer`), `ContactSettingsTests`.
- `AppGroupTests`, `CatalogueFeedTests`, `SharingRefreshTests`, `MarkdownDocumentTests`, `SaveTargetsTests`, `RotationTests`: see their sections above.
- `SaveRunTests` (the save path, `SaveRuns.swift`, docs/file-tools-design.md section 2): a run refused before anything is made, the core's room estimate (no thumbnail allowance for a result that carries none), next free names, each result signed by its own sources, `stale` versions, a version kept (and said so) through a cancel, a key-only refusal looked up again with `startedFrom` kept, clean-up by delete forever or Trash, a row kept when an item is refused or nothing answers, delete or keep at the next launch, no row written after a sign-out. The journal is in this process's own Application Support, never the app group. `OnFakeDrive/SaveResultTests`: a result from memory signed as its weakest source, holding its bytes, with no plaintext on disk while its part goes up; a version race `stale` at begin and at completion; a key-only refusal `SaveRekeyed`.
- Save path, round 2: a tool's new version leaves the file's name record as it is (no re-sign, no trust needed: docs/editing-design.md section 3); key-change retries look the destination and the file up again from the server (never the catalogue), folders included; an abort answered `completing` is asked again for about ten seconds; a sign-out abandons live runs (`SaveRuns.abandonAll` from `AccountStore.wipe`), which then write and delete nothing. A folder creation's reply must name the folder minted (`createFolder`), a key change's re-listing must name the same folder and file (`refreshed`, `SaveRuns.destinationChanged`), and a begin in another workspace than the row's is refused (`RunState.begun`). Recovery reads the row with `SaveRunJournal.row`, which throws on an unreadable file (Delete `.left`, Keep `SaveRecordNotUpdated`), never "gone". On a server without the batch route the clean-up trashes one item at a time, the session asked before each. A 401 abort is `unknown`. A 409 own-id look takes the folder only as the minted NodeRef in the run's workspace. A result the server completed but this process can't file is answered from `UploadLanded.landed`, never failed. `mayPurge` is nil (row kept) until confirmed; false only for a share the server lists. An older server's 403 `forbidden` with the pause's words is `held`. A stale version gives back its thumbnail's room; an all-404 single-item fallback is uncertain (`.refused`: the row kept, nothing settled), never denied or gone. A row names its run's targets (`destinations`): an item not found is gone only for a member (`mayPurge` true), a node never sent to be published, or while every destination is still found (`reaches`), else `.refused` (row kept); the journal's `owner` already keeps another account's rows from being offered or acted on. `interrupted` returns nothing when the session ended while it read. A clean-up's trash and purge pass the family's final gate before every send (a folder that may not be written keeps its row). `lookFolder` returns `FolderCount?` (`.uncounted` for a folder in the Trash, written as `uncounted`, never 0) and asks `stillOn` before each page. A result's begin and key wrap go under the checked folder (`uploadResult(held:)`). The held message is said only when something may remain. A completion's reply must name the node written, in its workspace (`complete`, `SaveRun.upload`): a reply's id is never adopted into a row. A destination outside the run's workspace is refused (`SaveRuns.outsideRun`), and the vault's writer refuses one an id alone would resolve to another workspace's row (`heldExactly`, IdCollision); a folder is then made under that checked row (`createFolder(under:)`), never one looked up again by id. The journal never writes over a file it can't read or decode (`SaveJournalUnreadable`; only a missing file is empty) and throws when its folder can't be synced. A `held` abort is unsettled (`AbortFate.unsettled`). Stop words go through ErrorWords (`SaveRuns.reason`), and the save errors are WordedError. A stop already under way asks `state.journal.stillOn` before every abort, trash and purge (the writer's `trash`/`purge`/`abortUpload` take it, and there is no unguarded form), and one a sign-out cut short says what may stay.
- Save path, round 3: still `completing` after the tries is `unknown` (row kept, "may have been saved"); the journal's writes throw (`SaveUnrecorded`, once more first), and a begin whose row can't be written is aborted before a part goes up; a late file that can't be removed gets a row (`keepLate`); a run checks its session at start and on every call; a refresh after a key-change pause that the change still holds up waits again, anything else stops the run; next free names come from the server (`listChildren`), never the catalogue; an older server's abort refusals are read by their words; Keep always drops the row.
- Save path, round 4: one lock per journal file (`SaveRunJournal`, removals included); a new folder's id is recorded before its creation is sent (`createFolder` `onMinted`); every failure after start goes through `stop`; a row that won't go is marked `done` (`retire`), never offered; the stop's words come from the clean-up (`remains`), and only a version whose completion was sent (`onCompleting`) may have been saved.
- Save path, round 5: `SaveRunFaultTests` fails each of a run's waits in turn (listing, folder, begin, part, completion, journal write, abort, trash, purge; network, lost answer, refusal, full disk, process death) and checks that everything published is named by a row, said to be kept, or said to remain, and that nothing offered for deletion was a finished save; a new wait goes in `Point`. A begin or completion after the run stopped throws so the vault aborts; `retire` can fail (`SaveRecordNotUpdated` from finish and Keep); journal writes are flushed (file and folder); work refused before anything is sent is `SaveRunRefusal`, never `SaveRunStopped`.
- Save path, round 6: `OnFakeDrive/SaveRunEngineTests` runs the real SaveRun over the real Vault and FakeDrive and fails each wait in turn (sampled, fixed seed); `SaveRunFaultTests` adds a crash after the server acted, an outage, and a cancel, sign-out or lock at each wait, and checks the run's words against what is there. A stop waits for folder creations already sent; journal writes use F_FULLFSYNC (file and folder).
- Save path, round 7: a 404 abort of a version whose completion was sent may have landed; the journal stores its `AccountOwner` and drops another account's rows unread; its `.next` staging file goes on a failed write, at open and in `endAccount`; FakeDrive re-keys files and folders for real (`rekeyHeld`) and checks key epochs at begin and completion; the engine harness adds a share ending (404), a sign-out and a slow journal write at each wait.
- Save path, round 8: a folder creation with no answer (`SaveRuns.noAnswer`) keeps its row when the clean-up doesn't find it (`mayExist`); `recordFolder` and `sending` count the creation under `RunState`'s lock; a stop aborts the row's uploads before it waits (answers reused by `clean`); the journal reads, writes and deletes only while its `AccountOwner` is the one signed in (nobody signed in: nothing). The engine harness's `late` fault cuts a folder creation's answer and makes it a second later (`FakeDrive.answerLater`). A folder creation answered with a plain 409 (`server(409)`, the server's `conflict` for its own id) may exist: URLSession can send a request again by itself when a reused connection drops, and there is no setting to stop it.
- Save path, recovery rules: a row records each folder whose creation was sent as uncertain (`uncertain`, id and time, written with the id before it goes) until it is answered. A clean-up that doesn't find an uncertain folder keeps the row: the folder may still be made until `SaveRuns.creationSettle` (one hour) has passed since it was sent, the bound being the client's request timeout and the network's retransmissions, not the server's upload window. When that happens after the person answered "delete" and all else was done, the row is cut down to those folders with the answer (`chosen`), and later launches only look for them, in the background of `interrupted` (never deleting): a folder found clears the answer and the row is offered again with how many items it holds (`holds`); none found once the hour has passed lets the row go. `interrupted` returns the rows to offer at once and never waits on the network. "Keep" marks the row kept (`chosen` "keep", `done`: never offered, dropped at the next open), so a Delete chosen from an older read finds it kept (`.kept`) and sends nothing. Keep, Delete and the quiet settling of one run take turns (`SaveRuns.recovering`, a per-run turn, never the file's lock) and read the row again inside their turn before deciding. A key change's pause cut short goes through `stop` like any failure. A creation answered 409 for its own id is the folder the first send made: looked up and used. Every `folder`, `file` and `version` call counts as on its way from its first line: `finish` refuses with `RunBusy` until it returns, and once finished `stop` removes nothing and new work is refused. `endAccount` ends the session under the journal's lock. The quiet work is chained under one lock, reads each row again before acting, and writes through `SaveRunJournal.swap` (compare and write in one hold of the file's lock; the Files extension has its own journal in its own container, so no other process shares it); an interrupted clean-up checks the session and account (`stillOn`) before every request, and passes it to the writer (`trash`/`purge`/`abortUpload` `while:`), which asks it before each batch, each purge and each try of an abort; the vault's save-run `trash` and `purge` run in `writing {}` with `familyTarget`, so a family folder's clean-up passes the final gate; and `lookFolder` only counts the server's listing pages. `interrupted(writer:)` never offers a row with nothing made: in the background it aborts that row's uploads and lets it go once none is left without an answer. A stale version whose abort the vault couldn't confirm (`SaveStale.unreleased`) keeps its id in the row, and finish leaves a nodeless row when it still can't. The journal treats a keychain read that failed (`SharedKeychain.sessionLookup` `.failed`) as still signed in.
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
