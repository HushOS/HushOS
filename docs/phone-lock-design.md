# Phones: sealed offline files and an app lock

A design, with no code behind it yet. It covers four things on the iPhone and on Android:

- files kept on the phone stay encrypted by HushOS until they are shown;
- an optional app lock, off by default, that guards the key to the account and not only the screen;
- what happens to HushOS in the phone's Files app while that lock is on;
- a check before the recovery phrase is shown, and what to do about Android's retired storage library.

Asked for by the owner on 2026-12-22, who answered all but one of its questions the same day (section 12). Rewritten the same day after two reviews found ways it could lose a sign-in or a file (section 14). Read against the code at `0e23a1387` and against Apple's and Google's documentation the same day (section 11). Paths under `HushOSKit/` are in `apps/ios/Packages/HushOSKit/Sources/`, `App/`, `Files/`, `FilesUI/`, `Share/` in `apps/ios/`, and `data/`, `files/`, `ui/` in `apps/android/app/src/main/kotlin/com/hushos/app/`.

## 1. The short answers

- **Can offline files stay encrypted and still work in the Files app?** Yes, on both phones. HushOS decrypts a file when Files asks for it, as it does today for files that aren't kept. So sealing kept files needs no setting: it is simply how they are stored.
- **Does sealing them protect much by itself?** No. The phone already encrypts its storage. A sealed file beside a key the same app can read at any time is a second lock with the key left in it. It removes loose readable copies and prepares for the lock; it doesn't stop someone who can open HushOS.
- **Where is the gain?** In the app lock, when it guards the key. Then the sealed files, the names and the account key can't be opened until the phone itself has checked a face, a finger or its passcode.
- **Does the lock have to turn the Files app off?** Not on Android. On the iPhone it depends on an experiment (E2). Either way there is a cost no design removes: **the iPhone's Files app keeps its own readable copy of each file opened there.**

### What the lock stops, and what it doesn't

| Someone who                                                             | Today                            | With App lock on                                                                                                                                            |
| ----------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| picks up the unlocked phone and doesn't know its passcode               | opens everything                 | opens nothing once the lock has asked                                                                                                                       |
| copies the app's storage off a phone that was unlocked since it started | gets kept files, readable        | gets sealed files, and a key the phone won't give up without a check. On most phones secure hardware holds it; Android doesn't promise that for every model |
| gets the session kept on the phone (it has to work while locked)        | can use the server as this phone | **the same.** They can't open a file or read a name, but they can delete: empty the Trash, or remove files and earlier versions for good                    |
| knows the phone's passcode                                              | opens everything                 | **opens everything.** The passcode is the fallback, and it can add a fingerprint too                                                                        |
| controls the phone's system, or HushOS itself, while HushOS is open     | gets everything                  | **gets everything.** Nothing on the phone can stop that                                                                                                     |
| holds a file already sent to another app, or kept by the Files app      | has it                           | **still has it**, except what section 5 can take back                                                                                                       |

The iPhone has had its own lock for any app since iOS 18 (Require Face ID), and it also keeps the app out of notification previews and search. Google is testing one in Android 17's betas. Both close the door of the app. Neither changes where HushOS keeps its key. Whether the iPhone's reaches the Files extension is not documented (E7).

## 2. What is on the phone today

### The key

- The account key is sealed under a random device key (`crates/hushos-core/src/account/account.rs` 171-199), whose own comment says never to keep the two together in plain storage.
- **iPhone:** both are in one keychain item (`HushOSKit/Account/Keychain.swift` 46-56), readable by the app and its extensions at any time after the first unlock (119-122), with no check of the person.
- **Android:** both are in one entry of an `EncryptedSharedPreferences` file (`data/drive/Shared.kt` 111-122), whose Keystore key asks for nobody (58-68). Google deprecated that class in security-crypto 1.1.0.
- Once opened, the account key stays in memory as long as the process lives (`HushOSKit/Vault/Vault.swift` 80-89 and 518-524; `data/vault/Vault.kt` 386 and 635-639).

### Readable files and names

| What                                                             | iPhone                                                                                                   | Android                                                                                                                                                             | Gone when                                    |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Kept files, whole                                                | `offline/…` (`HushOSKit/Drive/Offline.swift` 5-16, 399-402)                                              | `filesDir/offline/…` (`data/drive/Offline.kt` 14-22, 200-241)                                                                                                       | the person stops keeping them, or signs out  |
| Names of kept files and folders                                  | JSON (`Offline.swift` 236-239)                                                                           | plain preferences (`Offline.kt` 70-75, 190-198)                                                                                                                     | the same                                     |
| Files opened, or fetched from a link                             | `opened/`, `links/` (`HushOSKit/Drive/Unbacked.swift` 245-262)                                           | `cache/opened`, `links`, `share`, `edits` (`data/drive/DecryptedCopies.kt` 18-43)                                                                                   | **the first start after they are a day old** |
| Files fetched for the Files app                                  | the extension's `downloads/` (`Files/FileProviderExtension.swift` 241-259), then the system's own copy   | `cache/files` (`files/HushOSDocumentsProvider.kt` 431-500)                                                                                                          | the same for ours; the system's: section 5   |
| Uploads waiting                                                  | the queue's `content` (`App/Transfers/BackgroundTransfers.swift` 186-208), deleted once sealed (446-461) | `filesDir/queue/<id>/content` (`data/TransferQueue.kt` 105-112), sealed as it is sent, so readable to the end                                                       | sealed, or landed                            |
| Names in the transfer list, recent searches, last folder         | `records.json`, `recent-searches.json` (`Unbacked.swift` 203-209)                                        | `job-names.json`, `search-*` and `Places` preferences (`data/account/AccountStore.kt` 107-136); `folders.json`, with folder and family names (`Offline.kt` 117-133) | sign-out, or as they are used                |
| Files being moved between drives                                 | `move-<id>` (`HushOSKit/Vault/Vault+Writes.swift` 388-394)                                               | `move-<id>` (`data/vault/Vault.kt` 1632-1649)                                                                                                                       | the move ends. **No start sweeps them**      |
| Files other Android apps are editing, or have saved and not sent | none                                                                                                     | `filesDir/edits`, with a named description beside each (`data/transfers/WriteBacks.kt` 363-372). **Not** a cache: a closed one may be the only copy                 | sent, dismissed, or signed out               |
| Names of transfers and keeps that failed                         | in `records.json`                                                                                        | `transfers-failed.tsv` (`data/transfers/FailedTransfers.kt` 102), `offline/failures.json` (`Offline.kt` 159)                                                        | dismissed, or signed out                     |
| Files given to the share sheet's Save to HushOS                  | `HushOSKit/Drive/ShareHandoff.swift` 67-100                                                              | none                                                                                                                                                                | the app has taken them                       |
| The recovery kit, with the 24 words                              | `kit-<id>` (`App/Account/AccountView.swift` 836-845)                                                     | `cache/kit` (`ui/account/AccountScreen.kt` 706-722)                                                                                                                 | the share sheet closes; the page closes      |
| Names of checked contacts, for notifications                     | a keychain item, readable without a check (`HushOSKit/Platform/PushNotifications.swift` 64-90)           | none                                                                                                                                                                | sign-out                                     |

Three things that already hold:

- the tree on the phone (names, thumbnails, tags) is stored as the server's ciphertext, and unsaved text in the editor is sealed under a key made from the account key (`crates/hushos-core/src/account/drafts.rs` 5-23);
- none of these files is meant to go into a backup. Android excludes all of it. The iPhone marks each folder, but a restored phone can lose the mark (`Unbacked.swift` 4-20);
- on Android, our own viewers read images, archives and (from Android 11) PDFs into memory and write nothing out.

**One gap found on the way.** The iPhone covers the app switcher's picture (`App/PrivacyCover.swift`). Android didn't, except on the few screens that show secrets, so its Recents picture showed file names. That is being fixed on its own, ahead of this plan.

## 3. Offline files, kept sealed

### What is stored

For each kept file, two files in a **new** folder: `kept/drives/<drive id>/<item id>/<version id>/`, or `kept/family/<family id>/<drive id>/<item id>/<version id>/` for a family folder. Two people's shares can hold the same item and version ids, so the kind of drive is not enough (`Offline.swift` 312-334, `Offline.kt` 202-216):

- **`object`**: the server's own ciphertext, byte for byte, thumbnail and padding included. When the identity upgrade adds a signed hash of the stored bytes, the same hash checks this file.
- **`card`**: what opening it needs. The content key and nonce, the suite, the sizes, the object id, and the name, type and date shown offline. The core seals it and binds it to the account, workspace, item and version, so a card moved to another item doesn't open. It isn't bound to the family: a pair moved by hand into another family's folder still opens, and only goes with that family's removal instead.

**What a card can't notice is going back in time.** An older version's folder, put back whole by whoever can write to the phone's storage, opens as it did then. Which version is the kept one is said only by the kept list, so the list is sealed under the kept key like the lists of names. Unlike those it is no cache: one that can't be opened counts as "can't tell", and nothing is deleted for it. **So does no list at all while there are cards.** An empty list is begun only where there is neither a list nor a card, as with the kept key, and it is on disk before the first card; otherwise it is put together again from the cards. So is a damaged list, once a card has opened under the same key; without that the key may be the wrong one, and the list stays as it is. A file that was still readable then, from before files were sealed, is no longer kept: nothing says whose it is, and it can come down again. What only the list knew is lost then: which folders are kept. The list carries a version inside the seal, raised with every field added; one above the phone's own is "can't tell", since writing it again would drop what the phone doesn't know. Sealing it doesn't stop an old list put back together with an old folder, and the security page must not claim that it does.

The folder is new on purpose. Today's `offline/` keeps each file under its own name (`Offline.swift` 363-380, `Offline.kt` 219-235), and `object`, `card` and `anything.new` are names a person can give a file. Nothing is written into `offline/` any more, and it is gone once what an earlier HushOS left there is sealed (below). **Whatever deletes a kept file deletes both forms of it**, the sealed one and what is still readable from before: removing a file or a folder, a share that ends, a family or one of its folders that goes, and sign-out.

**A file that has just come down is read back whole before it is kept.** Its object is written to a `.part` file, each piece that comes down while HushOS is open opened before it is written, then flushed, and every piece and the thumbnail opened from disk with the card's key. Only then are the object and the card renamed into place, and only then does the list name it. An older version goes last. If the version is here already, the fresh object goes over it when it is the same object, since its bytes fit either card. A pair sealed as another object is read whole first, stays if it is, and gives way if it isn't.

**What is to go is written down before the first of it is deleted**, in one small file, `going`: the ids of the family, drive, item and version, in clear, as the folders' names are. It needs no key and no list, so Remove always works, and a removal cut short is finished whatever has become of the list. Everything that changes what is kept finishes it first, and a start does so before it takes any file back into the list. Clearing up after a keep never puts the last whole copy of a kept file there: when the list couldn't be written, the older version may be on its way out already, and the newer one is what brings the file back. It is emptied and then deleted once the list no longer names those files either: Android can't say when a delete is on the disk, and an empty one that comes back takes nothing. Ids are checked again as they are read from it, and a `going` that isn't whole deletes nothing.

**A file that is still readable leaves the list first, then the phone.** Nothing opens a file by where it lies, only by its entry, so what a removal took off the list is gone for every reader from then on, whatever becomes of the file. One that couldn't be deleted goes with the whole old folder. A kept folder stays on the list until its files are off it.

**A keep that is cut off goes on where it was**, whether HushOS was closed, ended by the system or lost its connection. What is written is the object as the server has it, so its pieces fit the rest whenever that comes. The `.part` file's name says which object it is and how long, `object-<object id>-<size>.part`, and it is gone on from only for that same object: at the last whole piece, which has to open first, since a stop can leave a length on the disk without the bytes. The rest is judged when the whole object is read back; if a piece doesn't open there, the file starts over. If the file was changed meanwhile, as a new version or as another object, it starts from nothing and the old part goes.

**An unfinished one is kept for 30 days from the last byte written to it**, however the keep came to a stop: a phone may be away from Wi-Fi for weeks. It takes room nobody sees, so not for longer, and **only for a day when the phone has less than 1 GB free**: a keep that is still going on has written to it since. It goes at once when the person cancels the keep, dismisses its failure or removes the file, and when the file is here already. Only that keep's own, in its own drive, and never one that is being written to. A cancelled folder doesn't say which file it was at on Android: what is unfinished in its drive goes when no other keep waits, but for a file whose own row can be tried again, or with the 30 days. The iPhone's background keeps hold the pieces they have fetched with the transfer itself, as today, for as long as it is in the list of transfers; the `.part` file is put together from them and goes on in the same way.

### The kept key

The cards are sealed under one random key per account and phone, the **kept key**. What it is sealed under decides whether kept files survive the account key being replaced:

- **Not under the account key.** When another device replaces the account key, this phone gets the new one at its next sign-in. If it has lost the old one by then, everything sealed under the old one is gone. The drafts have that limit today (`drafts.rs` 9-11).
- **Under the account's settings key.** It exists once per account, the server keeps it sealed, no request to save one replaces it (`packages/auth/src/server.ts` 1007-1019), and every rotation seals the same key again under the new account key (`HushOSKit/Account/Account.swift` 593-595, `data/account/Auth.kt` 1258-1260). So **whoever can open the account can open the kept key**, whichever device replaced what, and whenever.

One small file, `kept-key`, holds the sealed kept key together with the settings key's envelope as last seen, so it opens without a connection. It is only ever replaced whole. An account that has no settings key yet gets one first, which needs a connection once; until then nothing is sealed.

- **One settings key, also beside a rotation.** The server stores the first settings key in one transaction that holds the account's row, as a rotation does, and checks the session inside it (`putSettingsKey`, `packages/db/src/auth.ts`). So none is stored under an account key that is gone. Just before a phone makes its kept key it reads the settings key from the server, opens that one and seals under it, not under the one it has in memory.
- **One kept key, also with two writers.** The app and the share sheet are two processes and can both find none. It is made under the lock all parts already share for the kept list (`Offline.changing`), which looks again inside the lock. Whoever comes second uses what is there.
- **Never replaced while any card exists**, whatever opening it answered, an error included. A new kept key is made only where there is neither a `kept-key` nor a card. The one file written over it holds the same key, with the settings key's envelope as it is now.
- **It can fail to open with nothing damaged.** Two devices can each make a first settings key. The server keeps one, and a phone that sealed its kept key under the other finds that out at the next change of the account key. The core can't tell this from damage, so it says neither: the kept key doesn't open, and nothing is deleted.

### A way out by hand

A card or a `kept-key` written by a later HushOS answers "newer", and a kept key can fail to open for good. Neither is ever cleared by itself, so without a way out those files would hold their space for ever. The person has two:

- **Stop keeping the file.** That deletes its object and card without opening either, also while they can't be opened. When the last card is gone, a `kept-key` that doesn't open may go too, and the next file kept makes a new one; so may one that only turns out not to open when the account key has changed. That includes a `kept-key` left by another account, beside whose cards nothing can be kept: there is none as long as every sign-out finishes.
- **Sign out**, which deletes everything kept, as today.

The row says that the file can't be opened here, and to update HushOS when the answer was "newer". A waiting upload's source (below) is not a kept file: it may be the only copy, so it goes only when the person removes that upload.

### Opening one

| Shown with                                             | How                                                                                                                                                                                                                                                                                                                          | Readable copy on disk         |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Our image, text, table and archive viewers; the editor | in memory, or by range through the core's reader. `ObjectSource` (`crates/hushos-core/src/tools/tools.rs` 74) gets a second source: the kept file. The reader stops after fetching four times the object's size (590-597); for a file on the phone that limit has to go, or a long video or another app's reading would fail | none                          |
| PDF                                                    | iPhone: `PDFDocument` from memory instead of the file (`App/Viewers/PagedContent.swift` 154). Android 11 and later: as today, from memory                                                                                                                                                                                    | none, up to a size limit (E6) |
| Video and sound, iPhone                                | the system player, fed 8 MB pieces decrypted as it asks (`AVAssetResourceLoader`). Today Quick Look plays them, from a whole decrypted file                                                                                                                                                                                  | none, for formats it plays    |
| Video and sound, Android                               | HushOS has no player. The other app gets a file handle that decrypts as it reads (`openProxyFileDescriptor`, which Google documents for exactly this)                                                                                                                                                                        | none from us                  |
| Quick Look (Office files, other formats), iPhone       | needs a real file (`App/Viewers/Viewer.swift` 483-500)                                                                                                                                                                                                                                                                       | **yes**                       |
| Share sheet, Open in, iPhone                           | needs a real file (`App/Drive/NodeActions.swift` 477-494, 545-567)                                                                                                                                                                                                                                                           | **yes**                       |
| Open with, Send a copy, Android                        | the decrypting handle; a real file only for an app that can't read one (E5)                                                                                                                                                                                                                                                  | rarely                        |

### The short-lived readable copy

One folder per process for all of it, replacing `opened`, `links`, `downloads`, `copy-*`, `move-*`, `kit-*` and the rest.

- **iPhone:** in the app's temporary folder, with the class that makes it unreadable shortly after the phone locks (`NSFileProtectionComplete`), or `CompleteUnlessOpen` where a file is still being written.
- **Android:** in `cacheDir`. Android has no such class per file.

**Photos being taken are not in it.** On Android the camera writes into HushOS's folder while HushOS is behind it, and the system may end HushOS meanwhile (`ui/drive/AddMenu.kt` 126-146). A sweep at the next start would delete the photo before HushOS picks it up. So it goes to a folder of its own, with a note of what is awaited. A start takes up what is awaited, and deletes only what isn't.

It is deleted:

- when the viewer closes, or the share sheet says it has finished;
- when HushOS locks (but see "Locking loses no work" in section 4), and at sign-out;
- **at every start, everything**, not after a day. Reopening a file within the day then downloads it again unless it is kept. That is the price, and thumbnails and listings aren't affected.

What can't be promised:

- After a crash, or when the system stops the app, the copy stays until HushOS next starts. On the iPhone it is unreadable while the phone is locked.
- Deleting a file on flash storage doesn't prove the old blocks are gone. The phone's own encryption covers those.
- A copy another app has taken is that app's.

### Waiting uploads and other apps' saves

These can be the **only** copy there is, so the rules are stricter than for kept files.

- **One sealed source, kept until the server has the file.** As a file is added, it is sealed into the same `object` and `card` form, under the kept key, in the job's folder. The parts the server wants are made from it. It goes only after the server's confirmation **and** the job's record saying so are both on disk. That includes ordinary uploads, not only a family's.
- **The source knows its job.** Beside it, written first, is what the job needs: its id, the account, the drive and the folder. Android makes the file and then asks the system for the job (`data/TransferQueue.kt` 105-111, 617-622), and a folder no job claims is deleted after ten minutes (586-608). Stopped in between, a whole source would be thrown away. From here every start first makes the missing job from the source, and only then sweeps.
- **What this repairs on the iPhone.** Today the readable copy is deleted as soon as the parts exist, before the record that knows how to finish them is saved (`App/Transfers/BackgroundTransfers.swift` 446-460, 948-967). Stopped in between, the parts are left with nothing that can use them. And a file added without a connection stays readable until there is one.
- **The cost:** room for the file twice while it is being sent.
- **A job's record stays readable, without names:** its id, the account and family, its state, sizes and parts. Names go into the card. A row whose card can't be opened yet says "1 file".
- **Locked is not empty.** Today a record that can't be read counts as absent, and folders nobody claims are deleted (`data/TransferQueue.kt` 563-608, `data/transfers/WriteBacks.kt`). From here every reader answers one of three: there, not there, can't tell. **No cleanup runs on "can't tell"**, and none runs while HushOS is locked.
- **Files other Android apps save into HushOS** go through the same source. The file's key and card are made when the other app opens it for writing, while HushOS is open, and that one key stays in memory until the other app closes it. So a save that arrives after the lock can still be sealed at once.

Lists of names (recent searches, last folder, folder and family names) are sealed under the kept key. They are caches: one that can't be opened is hidden while locked and never rebuilt as empty.

### The copies already kept

An earlier HushOS kept files readable in `offline/`, each named by an entry of a list that is in clear. Every file kept there has come down from the server, or was sent there first: no editor, other app or Files sheet ever wrote into that folder. So what can't be used can be fetched again, and three things come before keeping it, in this order: never show somebody else's file, never bring back what was removed, never delete a file that may be this person's.

It all happens in the same release, once, behind the first screen, as soon as the kept key is there. (An earlier version of this note put a release between new keeps and the old copies, and sealed only what the server confirmed. Reading each sealed file back does more, file by file, so both are gone.)

1. **Read the lists in clear.** One that is there and can't be read isn't a missing one: nothing is begun, listed or deleted, and it is tried again. With no list, or one that is no list any more, nothing says whose the files are: they are shown to nobody, and go with the folder in step 4.
2. **Its entries go into the sealed list**, each marked as still in the old folder. Only when that is on the disk do the lists in clear go.
3. **One file at a time:** seal it with a **fresh** key, nonce and object id, flush, open it again **from the disk** and compare every byte and the length with the readable file. Then the pair takes its place, the list says so, and only then the readable file goes.
4. **When no entry is marked any more, the old folder goes whole**, with whatever nothing names. (Android's notes of a family's removal lie there too, and stay.) It stays while a list in clear is there, while the sealed list can't be read, while a wipe is owed, and while any entry still has its file in it.

- **Until it is sealed a file opens from its own old place**, found by one function (`KeptReadable`) for an entry of the list and for nothing else.
- **Two entries that claim one place**, an own file and a share's of one item and version, have no file: the bytes may be either's.
- **A file that isn't there, or can't be read, isn't kept as far as anyone is told.** It comes down again as any missing one does, sealed.
- **An unfinished download of an earlier version** lies in the same folder, called by the file's name and `.part`. It is no file. One that is itself called so, and was renamed since, is told from it by the entry's length; without a length neither is opened or deleted.
- **A folder that can't be looked into** is not an empty one: the old folder stays.
- **A pair that a stop left in place** counts only after it was compared, a rename meanwhile included. One that is damaged or has other bytes is replaced; the readable file stays until one is right.
- **Unchanged means the same bytes, never the same date.**
- **Why not rebuild the server's exact ciphertext?** Encryption here is deterministic, so the phone could. But if one byte of the local copy had changed, that would use the same key and nonce on two different contents, which is the one thing this cipher must never do. A fresh key can't go wrong that way. The cost: a file sealed on the phone can't be checked against the server's future hash. It is replaced by the real object when a new version comes.
- **An old entry that doesn't say which drive it is from** takes it from the tree on the phone, or waits until that is there. It is never guessed.
- **Not enough room** (the file's own size and 200 MB): it stays readable, opens, and is tried at the next start. On Android another app then gets the file itself instead of a copy, for which there is no room either; the iPhone's file system copies it without taking room.
- **The readable copy a sealed file is opened from**, where another app or Quick Look needs a file, goes at sign-out and when the app next starts (on Android not when only a background job starts, which is also how such a copy is handed over). No backup takes it. It goes when the viewer closes too, unless another app was given it, and at the lock. Without room for it the app says so.
- **What it takes:** on an emulator, one film of 1.9 GB took about a minute and 5,000 small files under two, at the same 210 MB of memory throughout. The list of kept files is read again only when it has changed, not for every file.
- **It gives way.** It asks before every piece and every step whether the session still stands, so a sign-out, another account or a lock stops it anywhere. It uses no network.
- **A sealed list that is lost half way** takes the files that weren't sealed yet with it: they are no longer kept, and nothing says they are.
- App lock can't be turned on while one is left readable. It says which, with the choice to stop keeping that file.

### If HushOS dies in the middle

| Step                                                                                | On disk                                                                                                         | The next start                                                                                                                                                                     |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Making the kept key: before the rename                                              | `kept-key.part`, and nothing sealed under it                                                                    | throws it away and makes one                                                                                                                                                       |
| Making it: after the rename, before the first card                                  | `kept-key`                                                                                                      | uses it. No card is written until `kept-key` has been read back from disk and opened, still inside the lock                                                                        |
| Making the list, before the first card                                              | `kept-key` and an empty list                                                                                    | uses both                                                                                                                                                                          |
| Two processes making it at once                                                     | one file: the lock lets one at a time look and write                                                            | both use that one                                                                                                                                                                  |
| The account key replaced, here or elsewhere, before `kept-key` has the new envelope | the old envelope, still good inside                                                                             | asks the server for the settings key's envelope, opens the kept key, writes the file again. Without a connection, kept files wait until there is one. Nothing is deleted meanwhile |
| Keeping a file: while its object comes down                                         | the object's `.part`, as far as it came, and the list as it was                                                 | leaves it, for 30 days: the keep goes on from its last whole piece. An older version is still the kept one                                                                         |
| Keeping a file: before the card's rename                                            | `card.part`, perhaps an object without a card, and the list as it was                                           | throws them away, unless that file is on its way in; an older version is still the kept one                                                                                        |
| Keeping it: after the card's rename, before the list names it                       | the whole pair, unnamed                                                                                         | names it, if the version the list names isn't here; otherwise that one stays the kept one until the next refresh names this                                                        |
| Keeping it: `going` names the older version, the list still does too                | both versions, whole                                                                                            | deletes the older, then names the new one by its card                                                                                                                              |
| Keeping it: after the list names it, before the older version is gone               | both versions, and `going` with the older one                                                                   | deletes the older, then `going`                                                                                                                                                    |
| Keeping it: the list names it, the older version was still readable                 | the new pair, and the readable older version, which nothing names any more                                      | nothing finds it; it goes with the old folder                                                                                                                                      |
| Taking the old entries over, before the sealed list is on the disk                  | the lists in clear, and the files                                                                               | starts again                                                                                                                                                                       |
| After it, before the lists in clear are gone                                        | both lists                                                                                                      | goes by the sealed one, and deletes the lists in clear                                                                                                                             |
| Sealing a readable file, before the card's rename                                   | the readable file, a list that marks it, and what was written of the pair                                       | deletes that and starts the file again                                                                                                                                             |
| After the card's rename                                                             | the pair, the readable file, and a list that marks it                                                           | compares the two, then goes on; the readable one opens until then                                                                                                                  |
| After the list says it is sealed                                                    | both, and a list that names the pair                                                                            | nothing finds the readable one; it goes with the old folder                                                                                                                        |
| Deleting the old folder                                                             | part of it, and a list that marks nothing                                                                       | deletes the rest                                                                                                                                                                   |
| Removing a file, by the person's own Remove                                         | `going` with every version of it, and what is left of the pairs; the list may still name it, or not open at all | deletes the rest before the kept key is opened, takes it out of the list once that can be read, then deletes `going`                                                               |
| Adding an upload, source not yet committed                                          | the file where it came from (the picker's, the share sheet's), and a `.part`                                    | the job never began; the person sees the file isn't in the list. A handed-over file is taken again                                                                                 |
| The source is committed, the job isn't made yet                                     | the source and the note of its job                                                                              | makes the job, then sweeps                                                                                                                                                         |
| Sending                                                                             | the sealed source and the record                                                                                | goes on, or makes the parts again from the source                                                                                                                                  |
| The server has it, our record doesn't say so yet                                    | the source, and a job that looks unfinished                                                                     | asks the server, as it does today, and then clears it                                                                                                                              |
| Another app's save, before the source is committed                                  | that app's edit in HushOS's private folder, as today                                                            | sealed at the next unlock. **Until then it is readable**, the one case left                                                                                                        |

## 4. App lock

### What is guarded

| Stays readable after the phone's first unlock                                            | Guarded by the check                                                 |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| the session token, the device's signing key, the push registration                       | the **lock key**, and through it the pair that opens the account key |
| sealed files, sealed cards, `kept-key`, the tree's ciphertext, job records without names | and through that: names, files, the kept key, the recovery phrase    |

What someone can do with the readable half is in section 1's table.

### One item, two shapes

Today one stored item, `device`, holds the sealed account key **and** the key that opens it, and is replaced in one step on both phones (`HushOSKit/Account/Keychain.swift` 45-55, 119-140; `data/drive/Shared.kt` 111-122). The first version of this note split the two. That gave up the one-step replacement, and with it came pairs that don't match. **So the pair stays one item, and is never split:**

- **Lock off:** `device` holds the pair, exactly as today. Nobody's stored sign-in is touched by this plan unless they turn the lock on.
- **Lock on:** `device` holds the same pair **sealed as a whole under the lock key**, and the lock key's id. The lock key is made anew each time the lock is turned on, and is the only thing behind the check. On the iPhone it is a random key; on Android it is derived (below).

The item's own shape says whether the lock is on. There is nothing else to disagree with it.

- **iPhone:** the lock key is a keychain item with `.userPresence` and `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`. Face ID or Touch ID, or the passcode. Apple documents that adding or removing a finger, or setting up Face ID again, doesn't disturb it, and that **turning the passcode off deletes it**.
- **Android:** the lock key is derived from the answer of a Keystore key (HMAC-SHA256, made anew each time the lock is turned on) that never leaves the Keystore and needs a check for every use, by a strong biometric or the phone's PIN, pattern or password, together with `BiometricPrompt` and its `CryptoObject`. Because the PIN counts, new or removed fingerprints don't invalidate it. **Removing the screen lock does, for good.** Phones whose face unlock isn't class 3 ask for the fingerprint or the PIN. The system's own prompt class is enough, so no new library is needed. This needs Android 11, and HushOS stops supporting Android 10 (section 13).

**Where Android differs from the first version of this note, and why.** It said a random lock key sealed by a Keystore AES key. Sealing it would take one check and proving that it opens again another, so turning the lock on would ask twice, and the sealed key would be one more stored thing that could be lost or mismatched. Instead the Keystore key is asked a question: a fixed label for this one use, the lock key's id and 32 random bytes made anew each time the lock is turned on. Those random bytes are stored in the `device` item with the id, and are part of what the item is sealed to. The answer is never used as it comes: HKDF-SHA256 makes the lock key of it, with the same random bytes and a label of its own (`crates/hushos-core/src/account/app_lock.rs`, with a fixed known answer). The same question always gets the same answer, so one check makes the key and any later one gives it back. The rest of this section holds as it is: the sealed pair is opened again before the old one goes, and a Keystore key that is gone leads to a sign-in, with nothing deleted.

While HushOS is open the lock key is in memory, so a changed password or a replaced account key seals the new pair under it and replaces the item in one step.

### Before it can be turned on

1. **The way back is proven, now.** If the phone's passcode is ever turned off, the only way in is a new sign-in. So turning the lock on is one:
    - it asks for the password;
    - **with two-step on, for the second step as well**, by a method that can be used again: the authenticator app, a security key or passkey, or the phrase, which everybody with two-step on has. Not a backup code, which proving it would use up, and which may be the only one left to the person; not another device, which may not be there the next time. That a method is listed doesn't mean the person still has it;
    - with two-step off, for three words of the recovery phrase if they were never checked;
    - **the phone opens what a sign-in would bring.** Password and step right, the server answers with the account key as the password wraps it. The phone opens it with the key that password gives and compares it with the account key it holds, before it seals the pair. One that doesn't open, or holds another key, keeps the lock off: the phone may then have the last key that works. Nothing the server says could prove as much.

    What the phrase can and can't do: it answers the second step. It replaces a forgotten password only **together with a link sent to the account's address** (`packages/auth/src/server.ts` 1700-1705, 1739-1747). Someone who has lost the password and the mailbox can't get back in with the phrase alone.

2. Every kept file is sealed. Files waiting to upload stay as readable as today until the PR that seals them (section 13), and the security page says so until then.
3. The phone has a passcode or screen lock.

### Turning it on, off, and changing the pair

| Step                                                                                                                                           | On disk if HushOS dies here                                                                                          | The next start                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **On, 1.** Make a lock key with a new id, store it guarded                                                                                     | the pair as today, and an unused lock key                                                                            | the lock is off. A lock key no item names is deleted                                  |
| **On, 2.** Read the lock key back **through the check**, seal the pair, open the result and restore the account key from it (`device_restore`) | the same                                                                                                             | the same                                                                              |
| **On, 3.** Replace `device` with the sealed shape. **The commit**                                                                              | either the old item or the new one, whole                                                                            | off or on, and it opens both ways                                                     |
| **Off, 1.** Check, open the pair, restore the account key                                                                                      | the sealed item                                                                                                      | the lock is on                                                                        |
| **Off, 2.** Replace `device` with the open shape. **The commit**                                                                               | either, whole                                                                                                        | on or off                                                                             |
| **Off, 3.** The lock key goes, but **not now**: a later start deletes it, once it has read `device` from disk and found the open shape         | the pair as today, and an unused lock key                                                                            | deletes it                                                                            |
| **The pair changes while the lock is on** (password, account key)                                                                              | either sealed item, whole. After a rotation the server has the new key, and the old pair no longer matches a session | as today: sign in again, and the new pair is written                                  |
| **The lock key is gone** (passcode turned off, item lost)                                                                                      | the sealed item, which nothing opens; kept files, waiting uploads and drafts, untouched                              | sign-in. The new pair is written in the open shape. The lock is off, and says so once |

**A lock key is only ever deleted by a start that has read, from disk, an item that doesn't name it.** Android needs this most. Its writes return before they are on disk (`Shared.kt` 74-76), and even one that waits and fails leaves the new value in memory, so what this process reads back proves nothing. The replacement waits for the disk and checks the answer. If it failed, the old value is put back in memory, the lock stays as it was and the person is told. Whichever shape is on disk then, its key is still there.

**Two rules for every sign-in, lock or not:**

- **A sign-in repairs a pair that doesn't open.** Today both phones keep the stored pair when its account and credential version match, without trying it (`HushOSKit/Account/Auth.swift` 356-359, `data/account/Auth.kt` 755-756). A pair that decodes and doesn't open would survive every sign-in. From PR 5 it is kept only if it opens to the same account key, and replaced otherwise.
- **A failed or unfinished sign-in deletes nothing.** Kept files, waiting uploads and drafts go only when the person signs out, removes the account from this phone, or another account signs in, as today.

### When it asks

At once, or after 1, 5 or 15 minutes. It counts from when HushOS leaves the screen (`background` on the iPhone, not the moment Control Center or Face ID covers it).

- **When it locks,** HushOS shows the lock screen, puts unsaved work away sealed, then drops the account key and everything opened with it, the kept key and the kept list among them (`KeptLists` on both phones holds both until sign-out today; PR 6 clears them at the lock), and deletes the short-lived copies.
- **The 1, 5 and 15 minutes are ours to enforce.** The key stays in HushOS's memory meanwhile. A stopped app can't run a timer, so it checks the clock before showing anything when it comes back. The clock used is the one that keeps running in sleep and that changing the phone's time doesn't move.
- **It can ask sooner than set,** never later: if the system ends HushOS, the key is gone with it.
- **Memory.** Swift and Kotlin can't promise that every copy of a key in memory is overwritten. We drop them; someone who can read a running phone's memory is outside what this stops.
- **Pickers, the camera and the share sheet** that HushOS itself opened don't count as leaving, for up to five minutes. Otherwise "at once" would ask after every photo.
- **Leaving while App lock is being turned on counts** from when HushOS was left: turning it on can wait for Files.
- **A file handed to another app** (a video in a player) stays readable to that app until it closes it. Only that file's key is held for it.

### Locking loses no work

Locking is not closing, signing out or losing a family, and must not run their code. Closing an editor deletes its draft (`App/Viewers/TextEditorView.swift` 642-652, `ui/viewers/TextEditor.kt` 953-958), and a closed vault throws away a family file another app has just saved (`files/ProviderFamilies.kt` 630-653). So it gets a path of its own, in this order:

1. The lock screen goes up.
2. Text in an editor is written to its draft now, typed a second ago or not. Changes to a picture get a draft of their own, sealed: the list of changes **and the picture they are made on**, in the same form of an `object` and a small record holding its key. The list alone isn't enough: the picture may not be kept, there may be no connection, and Replace and delete may have removed that version from the server while the editor was open. It comes back with its picture before the server is asked for anything, and a save asks about the same things as before the lock. Where the draft can't say that (a deletion of earlier versions that didn't finish and wasn't acknowledged), HushOS stays covered as in 3.
3. Only when those are on disk are the keys dropped. If one can't be written (no room), HushOS stays covered and asks for the check, but keeps that editor and its key until it can. The person's work comes before the lock. It stays covered with the keys held in three more cases: new backup codes are on screen or on their way (they are shown once); the iPhone's scanner or camera is open, whose pages only the system has until they are accepted; and the file edited can't be changed any more, so its text could only go into a new file from this editor. While a save is on its way nobody knows which text the file holds, so the text on screen is in a draft whatever it is, and HushOS stays covered until the answer, ten seconds at most. A cell of a table being typed into is finished first, as Done would. If the file has gone by the time HushOS is opened again, the person is told that the changes are still on the phone.
4. Coming back opens the editor where it was.

If the system ends HushOS during 2, what is lost is what a stopped app loses today: a second or two of typing.

### Every way in asks the same question

A timer in the app's own screens is not enough. Each part of HushOS opens the drive for itself and keeps it open (`HushOSKit/Vault/Vault.swift` 89-108; `files/HushOSDocumentsProvider.kt` 68-89).

- **One rule, one place:** the moment HushOS was last in front and a counter that every lock moves up, kept where all parts can read them. Whoever holds an opened drive holds it for one value of the counter. It is checked before each operation **and again before its result is given out**.
- **Android** runs the app, the jobs and the file provider in one process, so locking takes the opened drive from all of them at once. The entry in the file pickers stops showing the account's address and family names while locked, which it shows today (`HushOSDocumentsProvider.kt` 162-180).
- **iPhone, Files off** (the default): no part but the app and the share sheet opens a drive.
- **iPhone, Ask first:** the Files part compares the counter on every request. That is part of what E2 has to show.

### What still works while it is locked

| What                                                                                                                     | While locked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Uploads already sealed                                                                                                   | go on. A new file's finish needs only the session on the server's side, but the queue opens the drive first today (`BackgroundTransfers.swift` 372-375, 408-425) and has to learn to finish without it                                                                                                                                                                                                                                                                                          |
| Uploads being sealed right now                                                                                           | finish that file, then the key goes. The iPhone gives only a short time for it; what doesn't make it is sealed at the next unlock                                                                                                                                                                                                                                                                                                                                                               |
| Uploads not sealed yet; family uploads; new versions of a file, whose name is signed again; what other Android apps save | wait. The row says "Waiting until you unlock HushOS". A save is written down as today and sent at the next unlock, never discarded because the drive is closed                                                                                                                                                                                                                                                                                                                                  |
| Keeping files on the phone                                                                                               | downloads already started go on, as ciphertext. **They are finished at the next unlock:** the address may have run out, the version may have changed, and the person may have stopped keeping it, and checking that needs the drive open (`HushOSKit/Drive/Offline.swift` 732-768)                                                                                                                                                                                                              |
| Notifications                                                                                                            | arrive. They need only the session. They stop naming people and files, and the iPhone's readable list of contact names is deleted when the lock is turned on. Both say "Something was shared with you", as `docs/devices-design.md` 5 already says                                                                                                                                                                                                                                              |
| Background sync, families' due key changes                                                                               | wait for the next unlock. Other members' devices do a family's                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Save to HushOS from another app                                                                                          | Android asks for the check in the sheet. The iPhone's sheet has no way to the lock key, so it hands the files to HushOS and says "Open HushOS to finish." They wait there **readable**, as what is shared does today until it is sealed: under the file protection that shuts them while the phone is locked, and out of backups. HushOS takes them into Files itself the next time it is open, and they go with that, at a sign-out and after a removal (`HushOSKit/Drive/ShareWaiting.swift`) |
| Live Activity                                                                                                            | shows counts only, as today. HushOS has no Home Screen widget                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| App switcher                                                                                                             | covered on the iPhone and from Android 13, lock or not; best effort on older Android                                                                                                                                                                                                                                                                                                                                                                                                            |

### When the check can't be made

The way back is a sign-in, and what the phone holds is never deleted because a check or a sign-in failed. Files on the server stay as they are. But read the last two rows.

| What happened                                                                                                  | Then                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A finger added or removed, Face ID set up again                                                                | nothing changes                                                                                                                                                                                                                                                                                              |
| Too many tries, a broken sensor                                                                                | the phone's passcode                                                                                                                                                                                                                                                                                         |
| The passcode or screen lock turned off                                                                         | the lock key is gone. Sign in with the password (and the second step, if on). Kept files, waiting uploads and drafts are still there and open again, also if another device replaced the account key meanwhile, except drafts: those are lost then, as they are today. App lock is off until turned on again |
| The Keystore or keychain lost the item                                                                         | the same                                                                                                                                                                                                                                                                                                     |
| The check can't be made **and there is no connection**                                                         | nothing opens until there is one: the password is checked by the server                                                                                                                                                                                                                                      |
| The phone is restored from a backup, or replaced                                                               | keys stay behind on both phones, as today. The person signs in, and the server's files are all there. **What was only on the old phone** (uploads that hadn't finished, drafts) **is not**                                                                                                                   |
| The person has also lost the password, and the recovery phrase or the mailbox; or can't answer the second step | **the account's files can't be opened by anyone.** Today a phone that remembers the account is a last way in. With App lock on, turning the passcode off closes it                                                                                                                                           |

That last row is why turning App lock on asks for what a new sign-in would.

Ten wrong passcodes, or erasing the phone, are the phone's own matter. HushOS never deletes anything because a check failed.

**Fits with Keys need a device** (`docs/devices-design.md` 3, not built): that level already plans this same guarded item. Under it there would be no password to fall back on, only the phrase or another device. That plan has to say so when it is built.

## 5. The Files app

### What we control

**iPhone.** Files works from a copy of its own.

- To hand over a file, HushOS must give the system a complete, ordinary, readable file, which the system then takes over (Apple's `fetchContents`: no stream, no encrypted form). It stays on the phone until the system needs room, the file changes on the server, or we ask for it to go.
- **We can:**
    - refuse to list or open anything (`notAuthenticated`), which makes Files show our sign-in sheet;
    - ask for a copy to be removed (`evictItem`, on the iPhone since iOS 16). The system refuses while a file is open or has changes not yet uploaded;
    - remove HushOS from Files, and with it everything the system kept there (`HushOSKit/Platform/FilesDomain.swift` 202-245, as sign-out does). **On the iPhone that also deletes what hasn't been uploaded yet:** the way to keep it exists only on the Mac (`NSFileProviderDomainRemovalModePreserveDirtyUserData`, `NSFileProviderManager.h` 26).
- **We can't:**
    - stop the system from listing names it already has while we refuse (seen in our own testing, `apps/ios/AGENTS.md` 953). Whether it also opens a copy it already has is E4;
    - choose how that copy is protected on disk, or read whether it is really gone. Apple documents neither;
    - reach what Files, search or another app made of it: thumbnails, recents, copies.

**Android.** The system keeps no copy of its own. Each open goes to HushOS.

- **We can:** refuse with a way to unlock (`AuthenticationRequiredException`, already used for sign-in, `files/HushOSDocumentsProvider.kt` 105-110), take HushOS out of the file pickers, and with the decrypting handle leave no copy of our own.
- **We can't:** stop an app from copying what it was given, or make an older app show the unlock step. Google says such an app may treat it as a plain refusal.

### While App lock is on

Two choices, on the App lock page, as "HushOS in Files":

- **Off** (recommended as the default). Nothing of HushOS opens in the Files app or the file pickers. It comes in two steps:

    **With the lock itself: HushOS stays listed and refuses.** On Android it leaves the file pickers at once. On the iPhone it stays in Files, shows its files as read-only, opens nothing, and asks the system to remove the copies that are clean. Nothing is ever deleted that hasn't been uploaded, since HushOS doesn't leave. Turning the lock on waits for what Files still has to send. If an app saves a file it had open even so, Files keeps it, and the App lock page says "1 file in Files is waiting. Turn App lock off to send it." HushOS takes the copies away as the lock is turned on, at each start and each time it is opened again; Files keeps showing names, dates and sizes (E4).

    **Later, on its own: HushOS leaves the iPhone's Files app**, and with it goes everything the system kept. Only like this:
    1. The Files part takes no new writes, but finishes the ones it has.
    2. **HushOS waits for the system to have handed over every change on disk** (`waitForChanges(below:)`, `NSFileProviderManager.h` 497-517), for each family's folder too. Neither the list of waiting items nor the count of uploads shows an edit made a moment ago: the list leaves out recent changes and is only refreshed now and then. If the wait fails, HushOS stays.
    3. Then it looks at both, the list and the count (`FilesDomain.swift` 236-242), and goes back to 2 until both are at zero right after a wait.
    4. Only then does it leave. Until then the page says "Waiting for 2 files to upload".

    A save could still arrive between 3 and 4. Whether 1 prevents that is E9. **If it can't be shown, HushOS stays listed and refuses, for good.** If it dies after leaving, it is out of Files with the lock on, which is what was asked for; turning the lock off puts it back.

- **Ask first.** Files asks for the check before it lists or opens anything, and stays open for the time chosen in "Ask again". At the lock we ask the iPhone to remove its copies.
    - **On Android** this is as strong as the app itself.
    - **On the iPhone** it means: between the check and the lock, and for any copy the system hasn't removed, files opened there are readable outside HushOS's lock.

**A third choice, leaving Files open without asking, is left out on purpose.** The extension would need the key without a check, and then so could anyone holding the phone, through Files. App lock would only hide HushOS's own screens while saying it guards the files. Someone who wants Files open all the time is better told the truth by leaving App lock off.

**How "Ask first" works on the iPhone.** The part that serves files has no screen. The sheet Files shows for a sign-in does (`FilesUI/FileProviderUIController.swift` 26-44), and can make the check. It then hands the lock key to the serving part in memory, over the private channel Apple provides between the two (`NSFileProviderServicing`). Nothing is written. When the system ends that part, Files asks again. Whether both halves of that work is E2. **Until it is shown to work, the iPhone ships with Off only**, and Android with it, so both say the same.

Families' folders in Files follow the same choice. The Mac is not part of this.

## 6. Before the recovery phrase is shown

Today one tap shows the 24 words to anyone holding the unlocked phone (`App/Account/AccountView.swift` 862-914; `ui/account/AccountScreen.kt` 585-608). They open the account anywhere, until the phrase or the account key is replaced.

- Opening Recovery phrase asks for Face ID, a fingerprint or the phone's passcode, every time, with App lock on or off, and whatever "Ask again" says.
- A phone with no passcode asks for the account's password instead. It is proved with the server by the same route as the web's; a server too old to have it answers 404, and the check on the phone counts.
- The words go when HushOS leaves the screen, and coming back asks.
- Right after sign-up, or after making a new phrase, it doesn't ask: the person has just proved who they are, and has to save the words. That holds only on that screen, while HushOS is in front. Words shown again because they were never checked, at a later start, ask like any others.
- New words with no session behind them are only in the phone's memory. They are never withheld for want of a passcode: that would lose the account.
- With App lock off this protects the screen, not the key. It stops the friend who borrowed the phone, not someone taking the phone's storage apart.
- The web asks for the account's password, every time, and only for that with two-step sign-in on. Words made in that tab a moment ago are shown at once, until they are saved or the tab locks or reloads. The password is proved with the server (`POST /api/auth/recovery-key`), since a check that never finishes there counts as a wrong password and warns the account's owner.

## 7. Android's retired storage library

Android keeps the session and the `device` item in an `EncryptedSharedPreferences` file. Google deprecated that class. It still works, and nothing about its encryption is known to be broken.

**The first version of this note moved everything to a new store. That is dropped.** It was a one-time move of the last way into some accounts, on every phone, with nobody watching. It needed two stores for a year, rules for which one counts, and a second copy of the key that App lock would have had to find. And a phone that skipped the year would have been locked out. There is nothing to gain from it: the lock doesn't need it, since it only changes the shape of one item.

**Instead we keep the file and take over the code that reads it.** The library is a thin layer over Tink, Google's maintained encryption library: one Keystore key, two sealed keysets in the same file, and a rule for turning a value into bytes. A class of our own does the same with the same names, in a few hundred lines. The file on disk doesn't change by one byte, no phone moves anything, and the old library leaves the build.

- **Proven on an emulator, both ways:** what the library wrote, ours reads; what ours wrote, the library reads, for all seven items. Kept in the test build only.
- **It stops swallowing errors.** Today a value that can't be read looks like a value that isn't there (`Shared.kt` 74-76, 126-128), so a phone whose store can't be opened looks signed out. Every reader answers: there, not there, can't be read. That includes the list of pushes waiting to be deleted, which isn't an object but a list.
- **When it can't be read:** nothing is deleted and nothing is written over. A Keystore that is busy is tried again. If it stays unreadable (a file restored without its Keystore key can never be opened), HushOS shows sign-in. The new sign-in starts a fresh file, and the old one is set aside under another name, not deleted.
- **An unreadable file looks empty to Android.** When the system can't read or parse a preferences file, it starts with an empty one and says nothing, and the next write would replace the old file. So ours looks at the file first. A file (or its backup) that has something in it but gives no keysets **can't be read**. It is never taken for a new phone.
- **Sign-out** removes the account's entries, as today, and anything set aside. What isn't the account's stays (`Shared.kt` 152-182): the server's address, what each server said of two-step, and the push registrations still to be deleted. Without that list, signing out with no connection would leave a registration at the relay for good.

| Step                                                             | On disk if HushOS dies here                                                                                                                                                          | The next start        |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- |
| The update itself                                                | the same file                                                                                                                                                                        | reads it              |
| The unreadable file set aside, before the new sign-in is written | the old file under its other name, no file in use                                                                                                                                    | sign-in again         |
| A value written                                                  | the old file or the new one, whole (`SharedPreferences` keeps a backup until the write is done). What must be on disk before the next step waits for the write and checks its answer | reads whichever it is |

The iPhone and the Mac need nothing here. Their item isn't split any more, so this plan doesn't touch the Mac.

## 8. In Settings

Settings, "Sign-in and security", the same on both phones, under Two-step sign-in:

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

- Turning it on asks for the password, then the second step if two-step is on, or three words of the recovery phrase if they were never checked, then the phone's check.
- One dialog first, on an iPhone where HushOS is in Files: "**Turn on App lock?**", and what will really happen: while HushOS stays listed, "HushOS files won't open in the Files app."; once it can leave, "HushOS leaves the Files app, and files you opened there are removed from it." Buttons Turn on and Cancel. The first doesn't speak of the copies Files had: HushOS takes them away (E4), and once the lock is off Files fetches them again, so nothing is lost by it. If another app holds some open past the last try, a notice says how many "can still be opened in the Files app", until it is read.
- Choosing Ask first on the iPhone is the one choice that can't be understood without a line. Under the row, only when chosen: "The Files app keeps a copy of what you open there."
- The lock screen: the mark, **Unlock**, and "Use your password". It asks by itself once when it appears, and once each time the person comes back to it. Signed out for certain, there is nothing to unlock, and sign-in comes instead.
- The system's prompt: "Unlock HushOS", "Show your recovery phrase".
- A phone with no passcode: the switch is off and says "Set a passcode on this iPhone first" (Android: "Set a screen lock on this phone first").

No row for sealed offline files. There is nothing to choose.

The security page's "On your phone" and its line that the apps have no lock of their own (`apps/web/src/content/security.mdx` 234-282 and 668) change in the PRs that make them untrue, with the limits of section 1 in the same words.

## 9. Experiments before the lock is built

Apple's and Google's documentation doesn't settle these. Each is a throwaway build, an hour or two of an agent's time, and most need **a real iPhone with Face ID**: the simulator is no proof for the keychain's checks. That is a step for the owner to allow or run.

| #   | Question                                                                                                                                                                                                                       | Settled when                                                          | If the answer is no                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Does the Files extension get a clean refusal (`errSecInteractionNotAllowed`) for the guarded item, and never a hang or a prompt?                                                                                               | it reads it in every state: phone locked, HushOS open, HushOS ended   | keep the item in a group the extension can't read                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| E2  | Can the sheet Files shows make the check, and pass the key to the serving part? An Apple engineer says these checks work only in the foreground                                                                                | a listing opens after Face ID, and asks again once the part was ended | the iPhone has Off only                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| E3  | Can the share sheet make the check? The same doubt                                                                                                                                                                             | 20 of 20 tries, from Photos, Safari and Mail                          | "Open HushOS and unlock it first."                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| E4  | While we refuse, does Files still open a copy it already has? After `evictItem`, and after removing HushOS from Files, what is left: the file, its thumbnail, its name in Recents and search?                                  | looked for after each, and after a restart                            | Answered on 26 December, in the simulator with iOS 27: Files opens a copy it already has without asking HushOS. `evictItem` takes it, and Files then says "App lock is on. Open this in HushOS." What stays is the name, the date and the size. One that is open just then is refused (`EBUSY`) and taken when HushOS is next opened; one with a change that waits stays until App lock is off, and is sent then. Recents and search on a real phone are still to be looked at (E8 list). |
| E5  | Do common Android apps read the decrypting handle (a player, a PDF reader, an Office app, a mail app), and what do they do at the lock?                                                                                        | a list of which work                                                  | a short-lived real file for the rest                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| E6  | Time to open 5,000 cards, and to seek in a 4 GB video, on the oldest phones we support; the largest PDF that is safe in memory                                                                                                 | cards under 300 ms, a seek under a second                             | a sealed list as a cache; a short-lived file above the limit                                                                                                                                                                                                                                                                                                                                                                                                                              |
| E7  | Does the iPhone's own Require Face ID also close HushOS in Files, and its notifications?                                                                                                                                       | tried both ways                                                       | nothing to build; it says what we may claim                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| E8  | If the item allows it, does turning the passcode off and on again bring it back instead of deleting it (`WhenUnlockedThisDeviceOnly` with `.userPresence`)?                                                                    | tried on a phone                                                      | as designed: a new sign-in                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| E9  | Can HushOS leave the iPhone's Files app without losing a save, waiting for changes as section 5 says? A file edited there offline, one still uploading, one saved in the moment of leaving, and one another app still has open | 20 of 20 tries with nothing lost, each kind                           | it stays listed, refuses, and removes only clean copies                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## 10. Tests that have to exist

Each fails without its change. "Stopped after each step" means the tables in sections 3, 4 and 7, row by row.

- **Core:** a card opens only for its own account, workspace, item and version. One changed byte in a card, or in the part of an object that holds the file, is refused. (A changed byte in the padding is not noticed by the reader, and holds nothing.) A read that comes back short is not called damage. A readable copy is let go only when the sealed file and its thumbnail both open. The reader over a kept file gives the same bytes as over the network, across pieces and padding, and doesn't stop at a limit made for the network.
- **The kept key, sealed under another settings key** than the server's: it is said not to open, never to be damaged. With a card on the phone, no answer and no error replaces `kept-key`. Stop keeping and signing out both work when nothing opens.
- **The kept key:** the account key replaced **on another device**, then the lock key lost, then a sign-in: kept files and waiting uploads open. The same with the rotating phone stopped right after the server's answer.
- **Two at once:** two processes making the kept key end with one, and both their files open. A first settings key stored beside a rotation is refused, or opens under the new account key.
- **Files kept readable before:** stopped at each step, every file opens with the same bytes, and the next start comes to the same end. A sealed pair damaged on the disk, or with other bytes, never takes the file's place. A list that can't be read, whether in clear, sealed or behind an owed wipe, lets nothing go. Files without a list are shown to nobody, also when this account has the same item and version. A removal, a rename or a sign-out in the middle; an entry without a drive; a full disk; two entries for one place. Cards and no list: nothing sealed is deleted, and the files are listed again. Remove stopped after each of its steps: the file doesn't come back.
- **Waiting uploads:** stopped after each step, the file arrives once, also when it stopped before the job was made. Added offline, locked, unlocked. A start while locked deletes nothing. Another app's save closed after the lock arrives.
- **Android's store:** the library's file read by ours and back. One unreadable item is reported as unreadable, the others still read, and nothing is deleted. A file without its Keystore key leads to sign-in, once. A cut-off or garbled file is reported as unreadable and stays on disk. Signing out offline keeps the server's address and the push registrations still to be deleted.
- **Sign-in:** a pair that decodes but doesn't open is replaced. A sign-in that fails leaves everything on the phone.
- **The lock:** stopped after each step of turning on and off, and with every write to disk failing in turn, the account key still opens and the state is one of the two. It can't be turned on without a way back: a wrong second step, a cancelled one, a phrase never checked. The key's owner gives no key while locked, from the app, the Files part, a job and the share sheet, and **a drive opened before the lock gives no result after it**. The clock moved back doesn't extend the wait.
- **Locking:** text typed a moment before is in the draft; changes to a picture are too, and open again without a connection after that version was deleted from the server; no room for the draft keeps the editor.
- **Short-lived copies:** none left after a viewer closes, after a lock, and after a start that follows a kill, in every short-lived folder section 2 lists. A photo taken while Android ended HushOS is still uploaded.
- **Recovery phrase:** no words are asked of the account before the check says yes, none are left after the app was away, and a later start asks.

## 11. Documentation read

- Apple: [keychain items behind Face ID or Touch ID](https://developer.apple.com/documentation/localauthentication/accessing-keychain-items-with-face-id-or-touch-id), [Data Protection classes](https://support.apple.com/guide/security/data-protection-classes-secb010e978a/web), [locking an app on iPhone](https://support.apple.com/guide/iphone/lock-or-hide-an-app-iph00f208d05/ios), and the headers of the iOS 27.3 SDK: `SecAccessControl.h` (what a changed finger or face does), `SecItem.h` (what turning the passcode off does), `LAContext.h`, `NSFileProviderReplicatedExtension.h` (`fetchContents`, who owns the file), `NSFileProviderManager.h` (eviction, removal), `NSFileProviderService.h`, `FPUIActionExtensionViewController.h`.
- Apple's forums, for what the documentation leaves out: [checks only in the foreground](https://developer.apple.com/forums/thread/776747) (an Apple engineer), [a guarded item refused inside an extension](https://developer.apple.com/forums/thread/766494) (a developer's report, not confirmed by Apple).
- Google: [`KeyGenParameterSpec.Builder`](https://developer.android.com/reference/android/security/keystore/KeyGenParameterSpec.Builder) (what invalidates a key), [Keystore](https://developer.android.com/privacy-and-security/keystore), [biometric sign-in](https://developer.android.com/identity/sign-in/biometric-auth), [`BiometricPrompt`](https://developer.android.com/reference/androidx/biometric/BiometricPrompt) (a PIN with a crypto object from Android 11), [`EncryptedSharedPreferences`](https://developer.android.com/reference/androidx/security/crypto/EncryptedSharedPreferences), [`AuthenticationRequiredException`](https://developer.android.com/reference/android/app/AuthenticationRequiredException), [`openProxyFileDescriptor`](<https://developer.android.com/reference/android/os/storage/StorageManager#openProxyFileDescriptor(int,%20android.os.ProxyFileDescriptorCallback,%20android.os.Handler)>).
- Android's own app lock: only [press reports](https://www.privacyguides.org/news/2026/08/18/android-will-allow-you-to-lock-any-app-behind-your-fingerprint-or-pin/) of betas. Google's release notes for that beta don't mention it.

Google's biometric guide contradicts itself on using a PIN with a crypto object: one note says no, its section on per-use keys says yes. The class's own reference says yes from Android 11, and that is what this plan uses.

## 12. The owner's decisions

Answered on 2026-12-22: 1 to 11 as recommended, except 10. The reviews change one of them, 5, and split 6 in two steps; both are marked. **12 is open**: no build goes on a real iPhone until it is answered.

1. **Seal files kept on the phone, for everyone, with no setting?** Recommended: yes. Nothing stops working, in Files either. It adds little until the lock is on, and we say so.
2. **Delete opened copies when the viewer closes and at every start, instead of after a day?** Recommended: yes. Reopening a file that isn't kept downloads it again.
3. **App lock, off by default, with the phone's passcode as the fallback?** Recommended: yes. Someone who knows the passcode can open HushOS. Without the fallback, a broken sensor would mean signing in again.
4. **When it asks, unless changed: after 1 minute?** Recommended: yes. "At once" asks after every glance at another app, and people turn such a lock off.
5. **Ask for the password once when App lock is turned on?** Recommended: yes. If the phone's passcode is ever turned off, the password is the only way back. This makes sure the person has it. **Changed by the reviews:** with two-step on it asks for the second step too, like a sign-in; with it off, for three words of the recovery phrase if they were never checked.
6. **HushOS in Files while the lock is on: Off, unless the person chooses Ask first?** Recommended: yes. On the iPhone, Files keeps readable copies, which is what the lock is meant to prevent. **Changed by the reviews:** on the iPhone, HushOS first stays listed in Files and opens nothing there. It leaves Files only in a later step, and only if E9 shows that no save can be lost.
7. **Leave out "open without asking"?** Recommended: yes. It would make App lock a curtain. The choice is then: lock with Files off, lock with Files asking, or no lock.
8. **If the iPhone can't do Ask first (E2), ship Off only on both phones?** Recommended: yes, and add it on Android alone only if you prefer the choice there over the two being the same.
9. **Ask before showing the recovery phrase, always, lock or not?** Recommended: yes, and first, since it is small and stands alone. The web to ask for the password, after it.
10. **No App lock on Android 10?** Recommended: yes. Decided otherwise: HushOS drops Android 10 (`minSdk` 30) instead of keeping it without a lock. See section 13.
11. **With App lock on, notifications name nobody and no file?** Recommended: yes. Otherwise the lock hides names that the lock screen shows.
12. **A real iPhone for the experiments.** Open. Needed before PR 6 (App lock) and PR 8 (Files): either you allow a test build on yours for an hour, or a spare one is used.

## 13. Order of the work

Each PR covers the iPhone and Android together unless it says why not, can ship alone, and gets its own review against the code. The rows of the crash tables in sections 3, 4, 5 and 7 are its tests. The order puts first what costs least if it is wrong: kept downloads, which can come down again. "Answers" names the findings of section 14 a PR has to settle.

| PR  | What                                                                                                                                                  | Answers                             | Waits for          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------ |
| 1   | Ask before the recovery phrase. Nothing on disk changes                                                                                               | 18                                  |                    |
| 2   | Core: the kept key, cards, sealing on the phone, the reader over a file. Rust only, no app calls it yet                                               | 17                                  |                    |
| 3   | **Kept downloads sealed.** New ones, and those already kept. The kept list too, and the way out by hand. Android 10 is dropped just before it, below  | 4, 5, 16, C, F, G                   |                    |
| 4   | Short-lived copies in one folder, gone at close (at start: PR 3); PDFs, video and Open with without a whole copy                                      | 14, H                               | E5, E6             |
| 5   | Android's stored sign-in read by our own code, nothing moved; on both phones a sign-in replaces a pair that doesn't open                              | 1, 2, 15, L, M                      |                    |
| 6   | **App lock**, with HushOS refusing in Files; editors' drafts at the lock; searches and folder names sealed. The security page and the roadmap with it | 3, 6, 11, 12, 13, 19, B, D, I, J, N | E1, E3, E4, E7, E8 |
| 7   | **Waiting uploads and other apps' saves sealed** until the server has them; their names too; records that say "can't tell"                            | 8, 9, 10, E, K                      |                    |
| 8   | **HushOS in Files:** leaving it on the iPhone, and Ask first                                                                                          | 7, A                                | E2, E9             |
| 9   | The web asks for the password before the phrase. Any time after 1                                                                                     |                                     |                    |

**What people have after each.** After 3: files kept on the phone are sealed. After 6: the lock. It closes the app, kept files, names and Files. What waits to upload is still readable on the phone's storage, as today, and the security page says so until 7.

**The riskiest step is PR 7**, which is why it comes late. It changes how the phone holds files that exist nowhere else yet: photos waiting for a connection, and documents another app has just saved. A mistake there loses them with no copy to fall back on. So a file already waiting when the update arrives is sent the old way and never converted, the new way is only for files added after it, and Play gets it for a small share of people first.

Second is leaving the iPhone's Files app in PR 8, which can be left out for good without losing the lock. Third is App lock itself, which only reaches people who turn it on and have just proven their way back.

### Dropping Android 10

**Done, in the release after 1.16.0:** `minSdk` is 30, and 1.16.0 is the last version for Android 10. It went in as a small PR of its own just before PR 3. A phone on Android 10 keeps for good the last version it can install, and a fault found in it later can never be fixed there. So that version should be one that doesn't touch how the sign-in is read or how files are stored, which PRs 3, 5 and 7 do.

**What a phone on Android 10 sees.**

- The version it has keeps working, and Play offers it no newer one. It can't be installed from Play on a new Android 10 phone, since our release holds one bundle (`apps/android/scripts/play-publish.sh` 178). The APK on that GitHub release still installs.
- hushos.com in the phone's browser goes on working.
- **Does the server refuse the old version?** Not for its age, unless whoever runs the server sets `DRIVE_CLIENT_MINIMUMS` (`packages/drive/src/protocol.ts` 285-306). The setting is optional and empty by default. What hushos.com has set was not looked at.
- If a minimum is set above it, every Drive and family request gets a 426, while sign-in still works, since only those routes check (`apps/web/src/lib/api/drive.server.ts` 304, `groups.server.ts` 69). What 1.16.0 says then is below.
- A new format shows "Update HushOS … Update the app to open it." (`data/drive/NodeCache.kt` 196), which can't be done on Android 10 either.
- **So 1.16.0 says it first:** a 426 says to update, with a button to the store; on Android 10 it says that newer versions need Android 11, with a button to the browser. Later versions no longer hold those words, since they never run there.
- **Files waiting to upload** on such a phone can then never be sent by it. Whoever raises the minimum should know that, and `docs/self-hosting.md` says it.

**At the release:** the bundle check stops on a changed `minSdk`, on purpose. Run it again with `-f accept-device-change=true` (`docs/release/google-play-ci.md` 30).

## 14. What the review found, and what became of it

Codex reviewed the note twice on 2026-12-22. Every finding was checked against the code. Section 13 says which PR settles which.

**The first review** would have blocked the parts that move keys.

| #   | Finding                                                                                                         | Now                                                                                                                                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Android's move could miss the stored account key                                                                | Right. There is no move (section 7), and unreadable is no longer read as absent                                                                                                                                     |
| 2   | The old store would keep an unguarded copy; which store counts was undefined; the year's limit shuts people out | Right. One store, one item, no limit in time                                                                                                                                                                        |
| 3   | Splitting the pair loses the one-step replacement; sign-in keeps a pair that doesn't open                       | Right, both. Never split (section 4); PR 5 repairs the pair at sign-in                                                                                                                                              |
| 4   | An account key replaced elsewhere strands the kept key                                                          | Right. It is under the settings key now, which outlives rotations (section 3)                                                                                                                                       |
| 5   | Converting could overwrite its own source                                                                       | Right. A new folder, and nothing of ours in the old one                                                                                                                                                             |
| 6   | The password doesn't prove a way back                                                                           | Right. A second step, or three words of the phrase, as well                                                                                                                                                         |
| 7   | Leaving the iPhone's Files app can delete unsent edits                                                          | Right, and worse than it said: the iPhone has no way to keep them. The lock ships without leaving; E9 decides whether HushOS ever does                                                                              |
| 8   | Waiting uploads can stay readable or be lost                                                                    | Right for the iPhone. **Not for Android:** an upload whose reservation ran out starts again from its copy, which stays until the file has landed (`data/TransferQueue.kt` 109, 518-536). Both get the sealed source |
| 9   | A start while locked could delete what is waiting                                                               | Right. "Can't tell" stops every cleanup                                                                                                                                                                             |
| 10  | Another app's save can arrive after the lock                                                                    | Right. That file's key is made when it is opened and kept until it is closed                                                                                                                                        |
| 11  | Closing the viewers throws unsaved work away                                                                    | Right. Locking has its own path                                                                                                                                                                                     |
| 12  | A timer in the app doesn't lock its other parts                                                                 | Right. One counter, checked before and after                                                                                                                                                                        |
| 13  | Finishing a keep needs more than moving a file                                                                  | Right. It is finished at the next unlock                                                                                                                                                                            |
| 14  | Readable copies the list missed                                                                                 | Right. Added to section 2                                                                                                                                                                                           |
| 15  | Restoring a backup                                                                                              | Right. A row of its own. The store that can't be opened leads to sign-in, not to trying for ever                                                                                                                    |
| 16  | Old entries without a drive                                                                                     | Right. From the tree, or they wait                                                                                                                                                                                  |
| 17  | The reader doesn't notice changed padding, and has a limit                                                      | The limit: right, it goes for files on the phone. The padding: **no whole-file check is added.** It holds nothing of the file, and every byte that does is checked as it is read. The test says so now              |
| 18  | The words could be shown again at a later start without asking                                                  | Right. Part of PR 1                                                                                                                                                                                                 |
| 19  | The session alone can do more harm than said                                                                    | Right. Section 1's table                                                                                                                                                                                            |

**The second review** found the shape sound, and these holes in it.

| #   | Finding                                                                          | Now                                                                                |
| --- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| A   | An edit made a moment ago shows in neither the waiting list nor the upload count | Right (the header says so). It waits for the system's own barrier first, section 5 |
| B   | A list of changes can't restore a picture whose source is gone                   | Right. The source is sealed with it                                                |
| C   | Two processes can each make a kept key                                           | Right. Made under the shared lock, which looks again                               |
| D   | Android can report a write that never reached the disk                           | Right. A lock key is only deleted by a later start                                 |
| E   | A sealed source without a job is swept                                           | Right. The source names its job, and a start makes it before sweeping              |
| F   | Two shares can hold the same ids                                                 | Right. The drive's id is in the path                                               |
| G   | A first settings key can be stored beside a rotation                             | Right. One transaction, and read back before use                                   |
| H   | The camera's photo is swept while the camera is in front                         | Right. A folder of its own                                                         |
| I   | A listed second step isn't one the person still has                              | Right. It is answered when the lock is turned on                                   |
| J   | The phrase replaces a password only with the mailbox                             | Right. Said                                                                        |
| K   | Android's saves and failed lists were missing                                    | Right. In section 2                                                                |
| L   | Android shows an unreadable file as an empty one                                 | Right. The file is looked at first                                                 |
| M   | Signing out would clear what isn't the account's                                 | Right. By entry, as today                                                          |
| N   | The warning about Files must fit what happens                                    | Right. Two texts                                                                   |
