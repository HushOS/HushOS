# Phones: sealed offline files and an app lock

A design, with no code behind it yet. It covers four things on the iPhone and on Android:

- files kept on the phone stay encrypted by HushOS until they are shown;
- an optional app lock, off by default, that guards the key to the account and not only the screen;
- what happens to HushOS in the phone's Files app while that lock is on;
- a check before the recovery phrase is shown, and the end of Android's retired storage library.

Asked for by the owner on 2026-12-22, who answered all but one of its questions the same day (section 12). Read against the code at `0e23a1387` and against Apple's and Google's documentation the same day (section 11). Paths under `HushOSKit/` are in `apps/ios/Packages/HushOSKit/Sources/`, `App/`, `Files/`, `FilesUI/`, `Share/` in `apps/ios/`, and `data/`, `files/`, `ui/` in `apps/android/app/src/main/kotlin/com/hushos/app/`.

## 1. The short answers

- **Can offline files stay encrypted and still work in the Files app?** Yes, on both phones. HushOS decrypts a file when Files asks for it, as it does today for files that aren't kept. So sealing kept files needs no setting: it is simply how they are stored.
- **Does sealing them protect much by itself?** No. The phone already encrypts its storage. A sealed file beside a key the same app can read at any time is a second lock with the key left in it. It removes loose readable copies and prepares for the lock; it doesn't stop someone who can open HushOS.
- **Where is the gain?** In the app lock, when it guards the key. Then the sealed files, the names and the account key can't be opened until the phone itself has checked a face, a finger or its passcode.
- **Does the lock have to turn the Files app off?** Not on Android. On the iPhone it depends on an experiment (E2). Either way there is a cost no design removes: **the iPhone's Files app keeps its own readable copy of each file opened there.**

### What the lock stops, and what it doesn't

| Someone who                                                             | Today                     | With App lock on                                                                       |
| ----------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------- |
| picks up the unlocked phone and doesn't know its passcode               | opens everything          | opens nothing once the lock has asked                                                  |
| copies the app's storage off a phone that was unlocked since it started | gets kept files, readable | gets sealed files, and a key the phone's secure hardware won't give up without a check |
| knows the phone's passcode                                              | opens everything          | **opens everything.** The passcode is the fallback, and it can add a fingerprint too   |
| controls the phone's system, or HushOS itself, while HushOS is open     | gets everything           | **gets everything.** Nothing on the phone can stop that                                |
| holds a file already sent to another app, or kept by the Files app      | has it                    | **still has it**, except what section 5 can take back                                  |

The iPhone has had its own lock for any app since iOS 18 (Require Face ID), and it also keeps the app out of notification previews and search. Google is testing one in Android 17's betas. Both close the door of the app. Neither changes where HushOS keeps its key. Whether the iPhone's reaches the Files extension is not documented (E7).

## 2. What is on the phone today

### The key

- The account key is sealed under a random device key (`crates/hushos-core/src/account/account.rs` 171-199), whose own comment says never to keep the two together in plain storage.
- **iPhone:** both are in one keychain item (`HushOSKit/Account/Keychain.swift` 46-56), readable by the app and its extensions at any time after the first unlock (119-122), with no check of the person.
- **Android:** both are in one entry of an `EncryptedSharedPreferences` file (`data/drive/Shared.kt` 111-122), whose Keystore key asks for nobody (58-68). Google deprecated that class in security-crypto 1.1.0.
- Once opened, the account key stays in memory as long as the process lives (`HushOSKit/Vault/Vault.swift` 80-89 and 518-524; `data/vault/Vault.kt` 386 and 635-639).

### Readable files and names

| What                                                     | iPhone                                                                                                   | Android                                                                                                       | Gone when                                    |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Kept files, whole                                        | `offline/…` (`HushOSKit/Drive/Offline.swift` 5-16, 399-402)                                              | `filesDir/offline/…` (`data/drive/Offline.kt` 14-22, 200-241)                                                 | the person stops keeping them, or signs out  |
| Names of kept files and folders                          | JSON (`Offline.swift` 236-239)                                                                           | plain preferences (`Offline.kt` 70-75, 190-198)                                                               | the same                                     |
| Files opened, or fetched from a link                     | `opened/`, `links/` (`HushOSKit/Drive/Unbacked.swift` 245-262)                                           | `cache/opened`, `links`, `share`, `edits` (`data/drive/DecryptedCopies.kt` 18-43)                             | **the first start after they are a day old** |
| Files fetched for the Files app                          | the extension's `downloads/` (`Files/FileProviderExtension.swift` 241-259), then the system's own copy   | `cache/files` (`files/HushOSDocumentsProvider.kt` 431-500)                                                    | the same for ours; the system's: section 5   |
| Uploads waiting                                          | the queue's `content` (`App/Transfers/BackgroundTransfers.swift` 186-208), deleted once sealed (446-461) | `filesDir/queue/<id>/content` (`data/TransferQueue.kt` 105-112), sealed as it is sent, so readable to the end | sealed, or landed                            |
| Names in the transfer list, recent searches, last folder | `records.json`, `recent-searches.json` (`Unbacked.swift` 203-209)                                        | `job-names.json`, `search-*` and `Places` preferences (`data/account/AccountStore.kt` 107-136)                | sign-out, or as they are used                |

Three things that already hold:

- the tree on the phone (names, thumbnails, tags) is stored as the server's ciphertext, and unsaved text in the editor is sealed under a key made from the account key (`crates/hushos-core/src/account/drafts.rs` 5-23);
- none of these files goes into a backup;
- on Android, our own viewers read images, archives and (from Android 11) PDFs into memory and write nothing out.

**One gap found on the way.** The iPhone covers the app switcher's picture (`App/PrivacyCover.swift`). Android doesn't, except on the few screens that show secrets (`ui/Components.kt` 485-503), so its Recents picture shows file names. That is fixed whatever is decided about the lock (PR 4).

## 3. Offline files, kept sealed

### What is stored

For each kept file, two files in the folder the copy has today (own, share or family), so the rules that delete a family's copies keep working unchanged:

- **`object`**: the server's own ciphertext, byte for byte, thumbnail and padding included. When the identity upgrade adds a signed hash of the stored bytes, the same hash checks this file.
- **`card`**: what opening it needs. The content key and nonce, the suite, the sizes, the object id, and the name, type and date shown offline. The core seals it and binds it to the account, workspace, item and version, so a card moved to another item doesn't open.

The cards are sealed under one new random key per account and phone, the **kept key**, itself sealed under the account key.

- Replacing the account key seals the kept key again and touches no file. A key made directly from the account key, as the drafts use, would lose every kept file at that moment (`drafts.rs` 10-11).
- Signing in again with the password brings the kept files back, because the account key does.
- A share or a family's file opens offline from its card alone, as it opens today from the offline record. No family key leaves the core: the card holds one file's own key, which the apps already handle to download it.

**It also removes a need for the key.** Today a keep that finishes in the background decrypts what came down (`Offline.swift` 738-781). With the card made when the person taps Keep, finishing is moving a file into place, and works while HushOS is locked.

"On this phone" then opens the cards to show names. With thousands kept that has to be measured (E6). If it is slow, one sealed list is added as a cache; the cards stay the truth.

### Opening one

| Shown with                                             | How                                                                                                                                                   | Readable copy on disk         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Our image, text, table and archive viewers; the editor | in memory, or by range through the core's reader. `ObjectSource` (`crates/hushos-core/src/tools/tools.rs` 74) gets a second source: the kept file     | none                          |
| PDF                                                    | iPhone: `PDFDocument` from memory instead of the file (`App/Viewers/PagedContent.swift` 154). Android 11 and later: as today, from memory             | none, up to a size limit (E6) |
| Video and sound, iPhone                                | the system player, fed 8 MB pieces decrypted as it asks (`AVAssetResourceLoader`). Today Quick Look plays them, from a whole decrypted file           | none, for formats it plays    |
| Video and sound, Android                               | HushOS has no player. The other app gets a file handle that decrypts as it reads (`openProxyFileDescriptor`, which Google documents for exactly this) | none from us                  |
| Quick Look (Office files, other formats), iPhone       | needs a real file (`App/Viewers/Viewer.swift` 483-500)                                                                                                | **yes**                       |
| Share sheet, Open in, iPhone                           | needs a real file (`App/Drive/NodeActions.swift` 477-494, 545-567)                                                                                    | **yes**                       |
| Open with, Send a copy, Android                        | the decrypting handle; a real file only for an app that can't read one (E5)                                                                           | rarely                        |

### The short-lived readable copy

One folder per process for all of it, replacing `opened`, `links`, `downloads`, `copy-*` and the rest.

- **iPhone:** in the app's temporary folder, with the class that makes it unreadable shortly after the phone locks (`NSFileProtectionComplete`), or `CompleteUnlessOpen` where a file is still being written.
- **Android:** in `cacheDir`. Android has no such class per file.

It is deleted:

- when the viewer closes, or the share sheet says it has finished;
- when HushOS locks, and at sign-out;
- **at every start, everything**, not after a day. Reopening a file within the day then downloads it again unless it is kept. That is the price, and thumbnails and listings aren't affected.

What can't be promised:

- After a crash, or when the system stops the app, the copy stays until HushOS next starts. On the iPhone it is unreadable while the phone is locked.
- Deleting a file on flash storage doesn't prove the old blocks are gone. The phone's own encryption covers those.
- A copy another app has taken is that app's.

### Everything else at rest

- **Lists of names** (transfers, recent searches, last folder) are sealed under the kept key, or hold ids and read the name from the sealed tree. While locked, the transfer list and its notifications say "1 file", not a name.
- **Waiting uploads.** The iPhone already seals them as soon as it can. Android seals each piece as it sends it; it will seal the file into the queue first, as the iPhone does, so a waiting upload isn't readable for hours and can go on while locked. While it seals, it needs the file's size free a second time. Family uploads keep a readable copy until they land (`BackgroundTransfers.swift` 27-31), because a key change can force them to be sealed again. That copy is sealed under the kept key instead.
- **Files saved into HushOS by other Android apps** (`filesDir/edits`): the same.

### Moving the copies already kept

Files kept today are readable, and may be the only thing a person has on a long flight. Each is converted on the phone, one at a time, with no download:

1. Seal the readable file into `object.new` with a **fresh** key, nonce and object id, and its card, marked "sealed on this phone".
2. Flush both to disk, read `object.new` back through the core and compare it with the original.
3. Rename the object into place, then the card, and flush the folder. The card is what counts: without one, the object is thrown away.
4. Only then delete the readable file and its old record.

- **Stopped anywhere, nothing is lost.** Before step 3 the old copy is still the copy, and `*.new` is thrown away. After it, both exist and the sealed one wins.
- **Why not rebuild the server's exact ciphertext?** Encryption here is deterministic, so the phone could. But if one byte of the local copy had changed, that would use the same key and nonce on two different contents, which is the one thing this cipher must never do. A fresh key can't go wrong that way. The cost: a file sealed on the phone can't be checked against the server's future hash. It is replaced by the real object when a new version comes.
- **Not enough room** (a file needs its own size free): it waits and is tried at the next start. App lock can't be turned on until none is left, and says so.
- It runs with HushOS open or in the background, only while the key is available, and skips a file that is open.

## 4. App lock

### What is guarded

The secrets are split, because uploads and notifications have to work while locked:

| Stays readable after the phone's first unlock                                 | Guarded by the check                                            |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| the session token, the device's signing key, the push registration            | the device key, which opens the account key                     |
| sealed files, sealed cards, the tree's ciphertext, and the sealed account key | and through it: names, files, the kept key, the recovery phrase |

So someone who gets the readable half can ask the server for what the server itself could hand out, and do what needs no key, such as moving things to the Trash. They can't open a file or read a name.

**The core gets one new call**, sealing the account key again under a device key it is given. Then a changed password or a replaced account key rewrites only the sealed half, and never needs the guarded item to be written again.

- **iPhone:** a keychain item with `.userPresence` and `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`. Face ID or Touch ID, or the passcode. Apple documents that adding or removing a finger, or setting up Face ID again, doesn't disturb it, and that **turning the passcode off deletes it**.
- **Android 11 and later:** a Keystore AES key that needs a check for every use, by a strong biometric or the phone's PIN, pattern or password, together with `BiometricPrompt` and its `CryptoObject`. Because the PIN counts, new or removed fingerprints don't invalidate it. **Removing the screen lock does, for good.** Phones whose face unlock isn't class 3 ask for the fingerprint or the PIN. The system's own prompt class is enough, so no new library is needed.
- **Android 10:** HushOS stops supporting it (section 13). There the Keystore can't accept "finger or PIN" for a single use, only a key that opens for some seconds after any unlock of the phone, a weaker promise under the same name.

The lock's state is never a separate yes or no that could disagree with the keys. If the unguarded item is there, the lock is off. If only the guarded one is, it is on. Turning it on writes the guarded one first and deletes the other last; turning it off does the reverse, after a check.

### When it asks

At once, or after 1, 5 or 15 minutes. It counts from when HushOS leaves the screen (`background` on the iPhone, not the moment Control Center or Face ID covers it).

- **When it locks,** HushOS closes the viewers, drops the account key and everything opened with it, deletes the short-lived copies and shows the lock screen.
- **The 1, 5 and 15 minutes are ours to enforce.** The key stays in HushOS's memory meanwhile. A stopped app can't run a timer, so it checks the clock before showing anything when it comes back. The clock used is the one that keeps running in sleep and that changing the phone's time doesn't move.
- **It can ask sooner than set,** never later: if the system ends HushOS, the key is gone with it.
- **Memory.** Swift and Kotlin can't promise that every copy of a key in memory is overwritten. We drop them; someone who can read a running phone's memory is outside what this stops.
- **Pickers, the camera and the share sheet** that HushOS itself opened don't count as leaving, for up to five minutes. Otherwise "at once" would ask after every photo.
- **A file handed to another app** (a video in a player) stays readable to that app until it closes it. Only that file's key is held for it.

### What still works while it is locked

| What                                                                                       | While locked                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Uploads already sealed                                                                     | go on. A new file's finish needs only the session on the server's side, but the queue opens the drive first today (`BackgroundTransfers.swift` 372-375, 408-425) and has to learn to finish without it                                                                                                               |
| Uploads being sealed right now                                                             | finish that file, then the key goes. The iPhone gives only a short time for it; what doesn't make it waits                                                                                                                                                                                                           |
| Uploads not sealed yet; family uploads; new versions of a file, whose name is signed again | wait. The row says "Waiting until you unlock HushOS"                                                                                                                                                                                                                                                                 |
| Keeping files on the phone                                                                 | goes on for files; a folder's new files and a family's wait                                                                                                                                                                                                                                                          |
| Notifications                                                                              | arrive. They need only the session. They stop naming people and files: the iPhone reads checked names from the keychain, Android from the settings with the account key (`data/platform/PushNotifications.kt` 465-466). Locked, both say "Something was shared with you", as `docs/devices-design.md` 5 already says |
| Background sync, families' due key changes                                                 | wait for the next unlock. Other members' devices do a family's                                                                                                                                                                                                                                                       |
| Save to HushOS from another app                                                            | asks for the check in its own sheet. On the iPhone that needs an experiment (E3). If it can't: "Open HushOS and unlock it first."                                                                                                                                                                                    |
| Live Activity                                                                              | shows counts only, as today. HushOS has no Home Screen widget                                                                                                                                                                                                                                                        |
| App switcher                                                                               | covered on both phones, lock or not                                                                                                                                                                                                                                                                                  |

### When the check can't be made

The way back is always the password, and **files on the server are never at risk.** But read the last row.

| What happened                                                          | Then                                                                                                                                                                                          |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A finger added or removed, Face ID set up again                        | nothing changes                                                                                                                                                                               |
| Too many tries, a broken sensor                                        | the phone's passcode                                                                                                                                                                          |
| The passcode or screen lock turned off                                 | the guarded key is gone. Sign in with the password (and the second step, if on). Kept files, waiting uploads and drafts are still there and open again. App lock is off until turned on again |
| The Keystore or keychain lost the item                                 | the same                                                                                                                                                                                      |
| The check can't be made **and there is no connection**                 | nothing opens until there is one: the password is checked by the server                                                                                                                       |
| The person has also forgotten the password **and** the recovery phrase | **the account's files can't be opened by anyone.** Today a phone that remembers the account is a last way in. With App lock on, turning the passcode off closes it                            |

That last row is why **turning App lock on asks for the password once**. It is one step, only for people who choose the lock, and it proves the way back works before HushOS relies on it.

Ten wrong passcodes, or erasing the phone, are the phone's own matter. HushOS never deletes anything because a check failed.

**Fits with Keys need a device** (`docs/devices-design.md` 3, not built): that level already plans this same guarded item. Under it there would be no password to fall back on, only the phrase or another device. That plan has to say so when it is built.

## 5. The Files app

### What we control

**iPhone.** Files works from a copy of its own.

- To hand over a file, HushOS must give the system a complete, ordinary, readable file, which the system then takes over (Apple's `fetchContents`: no stream, no encrypted form). It stays on the phone until the system needs room, the file changes on the server, or we ask for it to go.
- **We can:**
    - refuse to list or open anything (`notAuthenticated`), which makes Files show our sign-in sheet;
    - ask for a copy to be removed (`evictItem`, on the iPhone since iOS 16). The system refuses while a file is open or has changes not yet uploaded;
    - remove HushOS from Files, and with it everything the system kept there (`HushOSKit/Platform/FilesDomain.swift` 202-245, as sign-out does).
- **We can't:**
    - stop the system from listing names it already has while we refuse (seen in our own testing, `apps/ios/AGENTS.md` 953). Whether it also opens a copy it already has is E4;
    - choose how that copy is protected on disk, or read whether it is really gone. Apple documents neither;
    - reach what Files, search or another app made of it: thumbnails, recents, copies.

**Android.** The system keeps no copy of its own. Each open goes to HushOS.

- **We can:** refuse with a way to unlock (`AuthenticationRequiredException`, already used for sign-in, `files/HushOSDocumentsProvider.kt` 105-110), take HushOS out of the file pickers, and with the decrypting handle leave no copy of our own.
- **We can't:** stop an app from copying what it was given, or make an older app show the unlock step. Google says such an app may treat it as a plain refusal.

### While App lock is on

Two choices, on the App lock page, as "HushOS in Files":

- **Off** (recommended as the default). HushOS leaves the Files app and the file pickers. On the iPhone the system deletes the copies it kept there. If something saved there hasn't uploaded yet, the lock waits for it, and never throws it away.
- **Ask first.** Files asks for the check before it lists or opens anything, and stays open for the time chosen in "Ask again". At the lock we ask the iPhone to remove its copies.
    - **On Android** this is as strong as the app itself.
    - **On the iPhone** it means: between the check and the lock, and for any copy the system hasn't removed, files opened there are readable outside HushOS's lock.

**A third choice, leaving Files open without asking, is left out on purpose.** The extension would need the key without a check, and then so could anyone holding the phone, through Files. App lock would only hide HushOS's own screens while saying it guards the files. Someone who wants Files open all the time is better told the truth by leaving App lock off.

**How "Ask first" works on the iPhone.** The part that serves files has no screen. The sheet Files shows for a sign-in does (`FilesUI/FileProviderUIController.swift` 26-44), and can make the check. It then hands the device key to the serving part in memory, over the private channel Apple provides between the two (`NSFileProviderServicing`). Nothing is written. When the system ends that part, Files asks again. Whether both halves of that work is E2. **Until it is shown to work, the iPhone ships with Off only**, and Android with it, so both say the same.

Families' folders in Files follow the same choice. The Mac is not part of this.

## 6. Before the recovery phrase is shown

Today one tap shows the 24 words to anyone holding the unlocked phone (`App/Account/AccountView.swift` 862-914; `ui/account/AccountScreen.kt` 585-608). They open the account anywhere, for good.

- Opening Recovery phrase asks for Face ID, a fingerprint or the phone's passcode, every time, with App lock on or off, and whatever "Ask again" says.
- A phone with no passcode asks for the account's password instead.
- Right after sign-up, or after making a new phrase, it doesn't ask: the person has just proved who they are, and has to save the words.
- With App lock off this protects the screen, not the key. It stops the friend who borrowed the phone, not someone taking the phone's storage apart.
- The web shows the phrase in an unlocked browser too. Asking for the password there is the same idea and should follow.

## 7. Android: leaving security-crypto

Google's advice in the deprecation is plain preferences and the Keystore directly. We do that:

- One Keystore key (AES-256-GCM, no check of the person, not StrongBox, which Google calls slow and unnecessary for most apps). Not `setUnlockedDeviceRequired`: uploads need the session while the phone is locked, and Google lists bugs with it on Android 12 to 14.
- One small file per item in `noBackupFilesDir`: version, nonce, ciphertext. The item's name is bound in, so two items can't be swapped. Written to a new file, flushed, then renamed.
- `Shared` keeps its functions and its rules on sign-out and generations (`data/drive/Shared.kt` 82-91). Only what is under `read` and `write` changes.

**Moving over, without signing anyone out:**

1. At the first start, before anything reads the session: open the old store.
2. Write each of the seven items to the new one, read it back, and compare.
3. Write "moved" last. Until it is there, the old store is the truth, and a stopped move starts again.
4. Delete the old file at the **next** start after a good read from the new store.

- Today a store that can't be opened reads as signed out (`Shared.kt` 70-76). During the move, failing to open the old store is **not** treated as empty: nothing is deleted, and it is tried again. Only a store that opens and holds nothing is empty.
- A process that starts through the Files app, a notification or a job goes through the same lock and the same move.
- The old reader, and so the library, stays for a year of releases for phones that update late.

On the iPhone the matching change is small: the device item is split into its sealed half and its key. The Mac shares that code and moves with it.

## 8. In Settings

Account, "Sign-in and recovery", the same on both phones, under Two-step sign-in:

| Row      | Value     | Opens             |
| -------- | --------- | ----------------- |
| App lock | Off or On | the App lock page |

The page:

| Row             | Value                                                      |
| --------------- | ---------------------------------------------------------- |
| App lock        | a switch                                                   |
| Ask again       | At once, After 1 minute, After 5 minutes, After 15 minutes |
| HushOS in Files | Off, Ask first                                             |

The last two show only while the switch is on. HushOS in Files shows only once there is more than one choice.

- Turning it on asks for the password, then the check. If HushOS is in the iPhone's Files app, one dialog first: "**Turn on App lock?** HushOS leaves the Files app, and files you opened there are removed from it." Turn on, Cancel.
- Choosing Ask first on the iPhone is the one choice that can't be understood without a line. Under the row, only when chosen: "The Files app keeps a copy of what you open there."
- The lock screen: the mark, **Unlock**, and "Use your password". It asks by itself once when it appears.
- The system's prompt: "Unlock HushOS", "Show your recovery phrase".
- A phone with no passcode: the switch is off and says "Set a passcode on this iPhone first" (Android: "Set a screen lock on this phone first").

No row for sealed offline files. There is nothing to choose.

The security page's "On your phone" and its line that the apps have no lock of their own (`apps/web/src/content/security.mdx` 234-282 and 668) change in the PRs that make them untrue, with the limits of section 1 in the same words.

## 9. Experiments before the lock is built

Apple's and Google's documentation doesn't settle these. Each is a throwaway build, an hour or two of an agent's time, and most need **a real iPhone with Face ID**: the simulator is no proof for the keychain's checks. That is a step for the owner to allow or run.

| #   | Question                                                                                                                                                                                      | Settled when                                                          | If the answer is no                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------ |
| E1  | Does the Files extension get a clean refusal (`errSecInteractionNotAllowed`) for the guarded item, and never a hang or a prompt?                                                              | it reads it in every state: phone locked, HushOS open, HushOS ended   | keep the item in a group the extension can't read            |
| E2  | Can the sheet Files shows make the check, and pass the key to the serving part? An Apple engineer says these checks work only in the foreground                                               | a listing opens after Face ID, and asks again once the part was ended | the iPhone has Off only                                      |
| E3  | Can the share sheet make the check? The same doubt                                                                                                                                            | 20 of 20 tries, from Photos, Safari and Mail                          | "Open HushOS and unlock it first."                           |
| E4  | While we refuse, does Files still open a copy it already has? After `evictItem`, and after removing HushOS from Files, what is left: the file, its thumbnail, its name in Recents and search? | looked for after each, and after a restart                            | said on the security page                                    |
| E5  | Do common Android apps read the decrypting handle (a player, a PDF reader, an Office app, a mail app), and what do they do at the lock?                                                       | a list of which work                                                  | a short-lived real file for the rest                         |
| E6  | Time to open 5,000 cards, and to seek in a 4 GB video, on the oldest phones we support; the largest PDF that is safe in memory                                                                | cards under 300 ms, a seek under a second                             | a sealed list as a cache; a short-lived file above the limit |
| E7  | Does the iPhone's own Require Face ID also close HushOS in Files, and its notifications?                                                                                                      | tried both ways                                                       | nothing to build; it says what we may claim                  |
| E8  | If the item allows it, does turning the passcode off and on again bring it back instead of deleting it (`WhenUnlockedThisDeviceOnly` with `.userPresence`)?                                   | tried on a phone                                                      | as designed: the password                                    |

## 10. Tests that have to exist

Each fails without its change.

- **Core:** a card opens only for its own account, workspace, item and version; one changed byte in a card or an object is refused; the kept key survives a replaced account key; the reader over a kept file gives the same bytes as over the network, across pieces and padding.
- **Moving kept files:** stopped after each step, then started again, the file opens with the same bytes and exactly one copy is left. A full disk loses nothing. A family removed in the middle leaves nothing.
- **Android's store:** stopped after each item, the session, the device key and the push registration are still there at the next start. A store that fails to open is not taken for empty. Two items swapped on disk don't open.
- **The lock:** the key's owner is asked for a key while locked and gives none, from the app, the Files app, a job and the share sheet; the clock moved back doesn't extend the wait; turning on stopped between the two writes leaves the lock off and working; the guarded item gone leads to the password and the kept files open after it.
- **Short-lived copies:** none left after a viewer closes, after a lock, and after a start that follows a kill.
- **Recovery phrase:** no words are asked of the core before the check says yes.

## 11. Documentation read

- Apple: [keychain items behind Face ID or Touch ID](https://developer.apple.com/documentation/localauthentication/accessing-keychain-items-with-face-id-or-touch-id), [Data Protection classes](https://support.apple.com/guide/security/data-protection-classes-secb010e978a/web), [locking an app on iPhone](https://support.apple.com/guide/iphone/lock-or-hide-an-app-iph00f208d05/ios), and the headers of the iOS 27.3 SDK: `SecAccessControl.h` (what a changed finger or face does), `SecItem.h` (what turning the passcode off does), `LAContext.h`, `NSFileProviderReplicatedExtension.h` (`fetchContents`, who owns the file), `NSFileProviderManager.h` (eviction, removal), `NSFileProviderService.h`, `FPUIActionExtensionViewController.h`.
- Apple's forums, for what the documentation leaves out: [checks only in the foreground](https://developer.apple.com/forums/thread/776747) (an Apple engineer), [a guarded item refused inside an extension](https://developer.apple.com/forums/thread/766494) (a developer's report, not confirmed by Apple).
- Google: [`KeyGenParameterSpec.Builder`](https://developer.android.com/reference/android/security/keystore/KeyGenParameterSpec.Builder) (what invalidates a key), [Keystore](https://developer.android.com/privacy-and-security/keystore), [biometric sign-in](https://developer.android.com/identity/sign-in/biometric-auth), [`BiometricPrompt`](https://developer.android.com/reference/androidx/biometric/BiometricPrompt) (a PIN with a crypto object from Android 11), [`EncryptedSharedPreferences`](https://developer.android.com/reference/androidx/security/crypto/EncryptedSharedPreferences), [`AuthenticationRequiredException`](https://developer.android.com/reference/android/app/AuthenticationRequiredException), [`openProxyFileDescriptor`](<https://developer.android.com/reference/android/os/storage/StorageManager#openProxyFileDescriptor(int,%20android.os.ProxyFileDescriptorCallback,%20android.os.Handler)>).
- Android's own app lock: only [press reports](https://www.privacyguides.org/news/2026/08/18/android-will-allow-you-to-lock-any-app-behind-your-fingerprint-or-pin/) of betas. Google's release notes for that beta don't mention it.

Google's biometric guide contradicts itself on using a PIN with a crypto object: one note says no, its section on per-use keys says yes. The class's own reference says yes from Android 11, and that is what this plan uses.

## 12. The owner's decisions

Answered on 2026-12-22: 1 to 11 as recommended, except 10. **12 is open**: no build goes on a real iPhone until it is answered.

1. **Seal files kept on the phone, for everyone, with no setting?** Recommended: yes. Nothing stops working, in Files either. It adds little until the lock is on, and we say so.
2. **Delete opened copies when the viewer closes and at every start, instead of after a day?** Recommended: yes. Reopening a file that isn't kept downloads it again.
3. **App lock, off by default, with the phone's passcode as the fallback?** Recommended: yes. Someone who knows the passcode can open HushOS. Without the fallback, a broken sensor would mean signing in again.
4. **When it asks, unless changed: after 1 minute?** Recommended: yes. "At once" asks after every glance at another app, and people turn such a lock off.
5. **Ask for the password once when App lock is turned on?** Recommended: yes. If the phone's passcode is ever turned off, the password is the only way back. This makes sure the person has it.
6. **HushOS in Files while the lock is on: Off, unless the person chooses Ask first?** Recommended: yes. On the iPhone, Files keeps readable copies, which is what the lock is meant to prevent.
7. **Leave out "open without asking"?** Recommended: yes. It would make App lock a curtain. The choice is then: lock with Files off, lock with Files asking, or no lock.
8. **If the iPhone can't do Ask first (E2), ship Off only on both phones?** Recommended: yes, and add it on Android alone only if you prefer the choice there over the two being the same.
9. **Ask before showing the recovery phrase, always, lock or not?** Recommended: yes, and first, since it is small and stands alone. The web to ask for the password, after it.
10. **No App lock on Android 10?** Recommended: yes. Decided otherwise: HushOS drops Android 10 (`minSdk` 30) instead of keeping it without a lock. See section 13.
11. **With App lock on, notifications name nobody and no file?** Recommended: yes. Otherwise the lock hides names that the lock screen shows.
12. **A real iPhone for the experiments.** Open. Needed before PR 6: either you allow a test build on yours for an hour, or a spare one is used.

## 13. Order of the work

Each PR covers the iPhone and Android together unless it says why not. Nothing in 2 to 5 waits for the experiments.

| PR  | What                                                                                                                                                                                               | Notes                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | Ask before the recovery phrase                                                                                                                                                                     | Small. Nothing on disk changes                                                                                    |
| 2   | The stores: Android off security-crypto, the iPhone's and the Mac's device item split in two                                                                                                       | **The riskiest step**, below. Released on its own, ahead of the rest, with Android 10 dropped just before it      |
| 3   | Core: the kept key, cards, sealing on the phone, the reader over a file, sealing the account key under a given device key                                                                          | Rust only: no app calls it yet, so there is nothing to ship together                                              |
| 4   | Kept files sealed, and the ones already kept moved over; short-lived copies in one folder, gone at close and start; PDFs, video and Open with without a whole copy; Android's app switcher covered | Large. May be reviewed as two PRs, reading before moving, and must be in one release. E5 and E6 are answered here |
| 5   | Names lists and waiting uploads sealed; Android seals an upload before sending it                                                                                                                  | Before the lock, or the lock would stand beside readable names                                                    |
| 6   | App lock, with HushOS in Files Off                                                                                                                                                                 | After E1, E3, E7 and E8. The public roadmap and the security page with it                                         |
| 7   | HushOS in Files: Ask first                                                                                                                                                                         | After E2 and E4                                                                                                   |
| 8   | The web asks for the password before the phrase                                                                                                                                                    | Any time after 1                                                                                                  |

**The riskiest step is PR 2, moving Android's stored sign-in.** It runs once, by itself, on every Android phone that updates, with nobody watching. If it goes wrong, people are signed out. For someone who has forgotten the password and the phrase, the phone was the last way in, and their files are gone for good. So it ships alone, keeps the old store until the new one has been read back at a later start, treats every failure as "try again" and never as "empty", and goes to a small share of Play users first.

Second is moving kept files in PR 4: those are on the server too, so the worst case is a download, except for someone without a connection. Third is App lock itself, which only reaches people who turn it on and have just typed their password.

### Dropping Android 10

`minSdk` goes to 30 **with PR 2, as a small PR of its own merged just before it**, so both are in the same release. Not with PR 3, though that one is quieter: a phone on Android 10 keeps for good the last version it can install. If that version were PR 2's, those phones would make the riskiest move of all, and a fault found afterwards could never be fixed for them. This way they never make it, and keep the stored sign-in they have used all along.

**What a phone on Android 10 sees.**

- The version it has keeps working, and Play offers it no newer one. It can't be installed from Play on a new Android 10 phone, since our release holds one bundle (`apps/android/scripts/play-publish.sh` 178). The APK on that GitHub release still installs.
- hushos.com in the phone's browser goes on working.
- **Does the server refuse the old version?** Not for its age, unless whoever runs the server sets `DRIVE_CLIENT_MINIMUMS` (`packages/drive/src/protocol.ts` 285-306). The setting is optional and empty by default. What hushos.com has set was not looked at.
- If a minimum is set above it, every Drive and family request gets a 426, while sign-in still works, since only those routes check (`apps/web/src/lib/api/drive.server.ts` 304, `groups.server.ts` 69). The person then sees **"That didn't work. Try again. If it keeps happening, sign out and back in."** (`data/platform/Problems.kt` 47, 61). That is wrong advice: nothing they do on the phone helps, and signing out removes the files kept there.
- A new format shows "Update HushOS … Update the app to open it." (`data/drive/NodeCache.kt` 196), which can't be done on Android 10 either.
- **So the last version for Android 10 needs one change first:** a 426 says "This version of HushOS is out of date. Update it in Google Play, or open HushOS in your browser." It has to be in the release **before** the one with `minSdk` 30, or it never reaches the phones it is for.

**What it lets us delete.**

- `data/transfers/ImageConvert.kt` 185-193: the older way to write WebP.
- `data/transfers/PdfPages.kt` 90-91 and 248, `data/transfers/ArchiveWords.kt` 34-35, `ui/viewers/ArchiveScreen.kt` 439, 568-569 and 615, `ui/viewers/ImageViewer.kt` 132: PDFs that couldn't be shown before Android 11, and the sentences saying so.
- The skipped tests for it: `PdfPagesDeviceTest.kt` 59 and 87 in `src/androidTest`.
- The recovery phrase check's older call (`setDeviceCredentialAllowed`), from PR 1.
- Nothing in the app-switcher cover: Android 11 and 12 still need its older half.

**What says "Android 10" or 29.**

| Where                                                       | What                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------ |
| `apps/web/src/components/site/app-links-page.tsx` 28        | "for Android 10 and later", on the page that offers the apps |
| `apps/web/src/content/blog/phone-apps.mdx` 58               | the same, in the post                                        |
| `apps/android/app/build.gradle.kts` 108, `core/…` 12        | `minSdk`                                                     |
| `apps/android/AGENTS.md` 3, 384, 845                        | minSdk 29, and PDFs "on Android 11 and later"                |
| `docs/release/signing.md` 70, `docs/two-step-design.md` 507 | minSdk 29, "the app's minimum of 10"                         |
| `data/drive/Shared.kt` 46, `ui/viewers/ImageViewer.kt` 90   | comments                                                     |

The store listing (`docs/release/store-listing.md`), the comparison pages, the README and the self-hosting guide name no Android version. Play shows the minimum by itself. Listings on other sites were not checked.

**At the release:** the bundle check stops on a changed `minSdk`, on purpose. Run it again with `-f accept-device-change=true` (`docs/release/google-play-ci.md` 30).
