# Photos: backup, a timeline, places and cleaning

A design, with no code behind it yet. It covers six things on the web, the iPhone and Android:

- automatic photo backup from both phones;
- a Photos page: every photo by date, and albums;
- finding photos by place, on the device, offline;
- a map of where photos were taken;
- cleaning what a photo gives away;
- faces and object search, which are not in this round.

Asked for by the owner on 2026-12-22. It reverses "Photos tab and photo backup: not planned" in `docs/proposed.md`. Read against the code at `0e23a1387` and against Apple's, Google's and the map projects' own pages the same week (section 15). Corrected the same day after two reviews (section 16). What no page confirmed is marked **unverified**. Figures marked **estimate** were worked out, not measured.

## 1. The short answers

- **Can an iPhone back up photos by itself?** Yes, but not promptly, and never as reliably as iCloud. Apple gives apps short, unpredictable runs in the background. Its new backup extension sends each original to a server exactly as it is, unencrypted, so we can't use it that way. What we can promise: **"HushOS backs up when your iPhone allows it, most often while it charges on Wi-Fi. Opening HushOS speeds it up."**
- **Android?** Yes, usually soon after a photo is taken on Wi-Fi. Reading the whole photo library needs Google's approval, which can take several weeks and holds up every other update meanwhile. The person can pick the Camera folder instead, which needs no approval, and the first release should start there if a test shows it gives the untouched file.
- **Will it send photos twice, or delete a backup?** Deleting a photo on the phone never touches the backup. Repeats are found on the phone, by comparing contents inside sealed details. One narrow case can still send a photo twice (section 3.5); the Photos page then shows it once.
- **Can HushOS remove photos from the phone to make room?** Later, on Android only, under one rule (section 3.7). Not on the iPhone: an app can't tell there whether it would delete a photo for other people too.
- **What are albums?** Folders. No new kind of thing.
- **Does search by place or the map send a location anywhere?** No. Names come from a table on the device, and the map is drawn from a file on the device. A location leaves only when someone presses Open in Maps.
- **What new does the server learn?** No place, date, album name or camera. It does learn how many photos sit in each folder, and when a phone backs up. Section 9 lists it all.
- **The weakest points:** the first backup on an iPhone takes days and needs the app open for much of it; Free's 2 GB holds roughly 700 photos (estimate, 3 MB each); our map is far plainer than Google's or Apple's.

## 2. What exists today, and what is in the way

| What                                                                                                    | Where                                                                    | Why it matters                                                                                         |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| The iPhone's picker gives a file under a made-up name, possibly converted, without a Live Photo's video | `apps/ios/App/Transfers/Uploads.swift`                                   | It isn't the original. Backup must not go through it                                                   |
| Neither phone makes a thumbnail for a video                                                             | `Thumbnails.swift`, `Vault.kt` `makeThumbnail`                           | A timeline would have holes                                                                            |
| Phones keep every sealed thumbnail with no limit; the web keeps none past the session                   | `apps/web/src/lib/viewers/thumbnails.ts`                                 | 50,000 at the 64 KiB limit is 3.2 GB on a phone; the web would fetch the same ones again on each visit |
| Photo details are read from the file each time Info opens                                               | `crates/hushos-core/src/tools/photo_info.rs`, `lib/images/photo-info.ts` | Search and the map can't download 50,000 photos to learn where they were taken                         |
| An upload's part addresses last 1 hour and an upload 24 hours                                           | `PART_URL_TTL_SECONDS`, `UPLOAD_TTL_HOURS`                               | An iPhone may send tonight what was encrypted this morning                                             |
| At least three requests per file                                                                        | begin, send, complete                                                    | 150,000 for a first backup                                                                             |
| Changing a file's sealed details counts as changing the file                                            | `renameNode` sets `updatedAt`; Recent sorts by it                        | Adding places to old photos would fill Recent with them                                                |
| A copy costs its full size, though no bytes are stored again                                            | `docs/drive-design.md`, Copy within a workspace                          | An album would charge for every photo a second time                                                    |
| Replaced versions are kept for 30 days                                                                  | `drive.purge`                                                            | An edited photo must not be saved over its original, or the original is lost after a month             |
| Attributes are carried unchanged onto a new version                                                     | `apps/web/src/lib/drive/transfers.ts` 1641, 2695, and both phones        | A place written there would survive cleaning (section 5.2 answers it)                                  |

What carries over as it is: the change feed and the tree kept on each device, on-device search, sealed thumbnails, the phones' upload queues, the image editor, and cleaned copies for shares.

## 3. Backup

### 3.1 What to promise

**iPhone.** Apple offers these, and each has a catch:

| Way                                                          | What it gives                                                                                                                                                                   | Use                                                              |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| HushOS open on screen                                        | Everything, at full speed                                                                                                                                                       | The first backup                                                 |
| Background transfer session                                  | The system sends files already encrypted on disk, with HushOS closed. Transfers begun in the background wait for good conditions, and each new batch started there waits longer | Encrypt 100 to 200 photos ahead and hand them over together      |
| Continued task (iOS 26)                                      | Goes on after HushOS leaves the screen, with progress shown by the system. Only after a press; the person or the system can stop it                                             | "Back up now"                                                    |
| Processing task and refresh                                  | Minutes, chosen by the system, typically while charging and unused                                                                                                              | Encrypt the next batch                                           |
| Photos background upload extension (iOS 26.1, changed in 27) | The system uploads originals by itself, **unencrypted**, to one address fixed in the app                                                                                        | Not for sending. Perhaps as a wake-up when a photo is taken (E1) |

The extension needs full library access, and its fixed address can't follow a self-hosted server. Developers also report that it is never run when iCloud Photos is on (Apple's forum, April 2026; Apple's engineers called that unintended, and we saw no fix). **So nothing in the first release depends on it.**

- **Swiping HushOS away in the app switcher cancels its transfers, and the system won't start it again until the person opens it.** Backup screens say so when it has happened: "Backup stopped because HushOS was closed. Open it now and then to keep going."
- **A quiet backup must not look like a working one.** Backup shows "Last backed up" and how many are waiting. If seven days pass with no finished run, the phone itself shows "Photos haven't been backed up for a week. Open HushOS." It is set on the phone after each run and moved forward by the next, so it needs neither the background nor our server.
- Never write "instantly", "in real time" or "always" about the iPhone, on any page. Proton tells its own users the same: background time of roughly 30 seconds to 4 minutes, and to open the app for the fastest backup.

**Android.** WorkManager wakes HushOS when the photo library changes and runs under the conditions chosen (Wi-Fi, battery not low, room on the phone).

- "Back up now" and the first backup use a user-started transfer job on Android 14 and later. It must be started with the app on screen, and isn't held to the background quotas.
- Earlier versions use the foreground service we have. Android 15 and later limit that kind to six hours in 24.
- Some makers stop background apps harder than Android does. The same seven-day notice covers it.

**The first backup.** 50,000 photos at 3 MB are 150 GB: about 17 hours at a steady 20 Mbit/s (estimate), so several evenings in practice. The newest go first, so what matters most is safe on the first evening.

### 3.2 Turning it on

Neither phone lets an app count photos or list albums before it is allowed to see them. So it takes three steps:

1. **What it does,** with one button, Continue. Nothing is counted yet, and nothing is asked before the person knows why.
2. **The phone's own question:** access to all photos on the iPhone; on Android the Camera folder, or the photo permission once Google has approved it.
3. **The choices, with the real size,** below. **Allowing access starts nothing.** Backup begins at Turn on, and leaving here leaves it off.

> **Back up photos**
>
> New photos and videos on this phone are saved to HushOS, encrypted. Only you can see them, not the rest of your family.
>
> What to back up: **Everything** (iPhone) / **Camera** (Android)
> Start from: **All photos** / Today
> Videos: **On**
> Use mobile data: **Off**
>
> 41,210 photos and videos, about 130 GB. You have 712 GB left.
>
> **Turn on**

- The family sentence shows only to family members.
- **The size against the space left is shown before turning it on.** If it doesn't fit, the screen says so and offers Today, or a larger plan where one is sold. Finding out after 700 photos would be the worst first impression we could give.
- iOS 27 gives each file's size directly. On iOS 26 the total is an estimate, and says "about".
- **What to back up** lists the phone's albums or folders. On the iPhone, Everything leaves out Hidden. On Android it is the Camera folder the person picked, with **Add a folder** for more. With the photo permission the phone's other folders are listed too, off.

**Permission for only some photos.** Automatic backup can't work with it: Apple shows us only the chosen photos, and Android's grant is temporary. HushOS accepts the choice, backs up those, and says "HushOS can see only the photos you chose. New photos won't be backed up." with **Allow all photos**. Uploading by hand goes on working with no permission at all, as both stores require.

### 3.3 Where the photos go

**My files → Photos → the phone's name → a folder per year.** For example Photos / Jamie's iPhone / 2026.

- They are ordinary files and folders. They show in Files, on the web, in Finder on the Mac, and in an export. Nobody is locked into the Photos page.
- Each phone has its own folder, so two phones never fight over one. The folder is followed by its id: rename it or move it, and the backup follows. Delete it, and backup stops and asks.
- **Why years:** one folder of 50,000 is slow everywhere. The Mac took about 1.8 seconds to list 500 items. The cost is that the server, which can't read the folder's name, sees how many files each holds (decision 4).
- The year is the year taken, by the photo's own clock. With no date in the file, it is the date the phone's library gives.
- **Backup only ever goes into a folder nobody else can open.** Sharing a folder, or making a link to it, opens everything below it, and what is added later (`accessFor` and `authorizeLink` in `packages/db/src/drive.ts` look at every folder above a file). So a backup folder that is shared, or moved into a shared one, would show others each new photo without anyone deciding it.
    - Before each upload starts **and again when it finishes**, nothing may be shared: not the folder it lands in, not any folder above it, **and not the file itself, when the upload is a new version of one**. An upload marked as backup is refused by the server otherwise, in the same transaction that would publish it, since an iPhone may finish one hours after the check on the phone.
    - **A shared file never gets an automatic new version.** Someone may share one "(edited)" photo while its folder stays private. The next edit then goes up as a new private file, "IMG_4021 (edited 2).HEIC", and backup goes on. The people it was shared with keep seeing the edit they were given.
    - When a folder is shared, backup pauses, keeps its place, and says: "Backup stopped. The folder Photos is shared, so new photos would be shared too." with **Use a private folder**. It doesn't start again by itself.
    - Sharing such a folder says so first: "Jamie's iPhone backs up here. Sharing this folder shares the 41,210 photos in it and stops the backup."
    - The server is trusted for the timing only. It can't share a folder by itself, since a share needs the folder's key, sealed by one of the person's own devices. It could hide from the phone a share that the person made on another device. Then the people the person chose would see new photos until the phone learns of it.
- **Always the person's own space, never a family folder.** Family folders are read by everyone in the family, and a camera roll holds things nobody meant to show.

### 3.4 Originals, whole

What goes up is the file the phone holds, byte for byte: HEIC stays HEIC, RAW stays RAW, the name stays IMG_4021.HEIC. Nothing is converted or shrunk.

- **Live Photos (iPhone)** are two files, a picture and a video. Both go up, each sealed details naming the other, and the Photos page shows one.
- **Motion photos (Android)** are one file already.
- **RAW with JPEG** is two files, shown as one the same way.
- **Edited photos.** The original goes up, and the edited picture beside it as "IMG_4021 (edited).HEIC". A later edit makes a new version of the edited file only, unless that file is shared (section 3.3). **The original is never replaced**, since replaced versions go after 30 days. Android edits a file in place: when the bytes of a photo already backed up change, the changed one goes up as the "(edited)" file.
- **What isn't kept:** the steps of an edit. In Apple's Photos, Revert works on the phone, not on what comes back from HushOS.
- **Photos that are only in iCloud** ("Optimise iPhone Storage"). HushOS asks Photos for each, which downloads it. One at a time, only under the chosen network, and the sealed copy leaves the phone as soon as it is sent. This may be the slowest part of a first backup. How fast Apple gives them out is **unverified** (E2).
- **iCloud Shared Library:** two family members can both back up the same photo, each to their own space, counted twice. The two copies are sealed with different keys, so nothing can merge them, and we don't try.
- **Android hides a photo's place** from an app without a separate permission. Backup asks for it in the same question, and reads the untouched original (`setRequireOriginal`, which fails rather than hand over an altered file). Android can also hand an app a converted video instead of the one stored; backup asks for the stored one. Without the permission, the file is backed up with the place blanked, and Backup says "Your phone is hiding where photos were taken." with a way to allow it. **The phone's list marks each photo sent blanked.** Allowing the place changes nothing in Android's own library, so nothing else would tell HushOS to look again. Once it is allowed, every marked photo is read again and its original goes up as a new version of the blanked one, not as an edit. If the blanked one is shared, it goes up as a new private file instead, so a place never reaches people who were given a photo without one.

### 3.5 Never twice, without telling the server

Each file's sealed details hold a fingerprint of its whole contents (SHA-256; section 5.2). The phone compares it with its own photos. The server never sees it, and two identical photos look unrelated to it.

1. **This phone's list** of what it sent answers most cases without reading a file. **The library's id alone is not enough:** an edited photo keeps its id. The list holds the id, the library's change mark (`GENERATION_MODIFIED` on Android, the date the photo was last modified on the iPhone) and the fingerprint. When the mark has moved, the file is read and compared again; a new favourite changes the mark and not the picture, so nothing is sent. A folder picked in Android's folder picker has no such mark, only a size and a date, and Android allows both to be missing. If either is missing or has moved, the file is read again. **An edit can also keep both**, so once a month, while charging, every photo in the folder is read and compared again. Until then such an edit isn't noticed. With the photo permission this gap closes. When the mark can't be trusted, because Android's library version changed or Apple's change history has expired, every photo is compared again.
2. **Another phone, or this one after a reinstall:** it brings the tree up to date first, then compares fingerprints.
3. **No fingerprint yet**, as with files uploaded before this existed, even after their place has been read (section 5.3). Their exact size is sealed with each file and known to the device. A photo of the same size is compared by reading the file from HushOS once, and its fingerprint is then stored.
4. **A copy that isn't the same file** is not a duplicate. The iPhone's picker may have converted it, and Android's picker may have blanked the place. The original goes up, and the older upload stays. We don't guess, and we never delete one.

**A match only counts if the copy is really there.** A fingerprint in the tree proves that HushOS had the file once. The nightly check can find a stored file missing and mark it so (`recordObjectAudit`), and that mark doesn't reach the phones' copy of the tree. So before a photo is skipped because of a match (2 and 3), the server is asked about that very copy, many at a time:

- It must be the current version, complete, and its stored file not missing.
- It must be in the person's own space, not in Trash, and shared with nobody. A copy in a family album, or in a folder someone else can edit, can be deleted by others, so the photo goes up again to a private place.
- If the answer is no, or there is no answer, the photo isn't skipped. It waits or goes up. A photo the person deleted in HushOS is the one exception (section 3.6).
- **Photos on this phone's list (1) are asked about once a month.** If a stored file has gone missing and the phone still has the photo, it goes up again. That repairs a loss nobody had noticed.

This proves less than Free up space asks for: the server's word, not the bytes. It is enough to skip an upload, because the phone keeps its copy. It is never enough to remove one.

**The gap left:** two phones sending the same photo in the same minute. Each checks again just before starting, and the timeline shows two equal photos as one, always the one whose file is there. A lock on the server would need something it can compare, so there is none.

A blurred match, "looks the same", is not offered: a wrong match would leave a photo without a backup.

### 3.6 Deleting

| What happens                                             | Result                                                                                       |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| A photo is deleted on the phone                          | Nothing in HushOS changes, ever                                                              |
| It is deleted before it was backed up                    | It can't be backed up. Nothing is said                                                       |
| A photo is deleted in HushOS                             | It goes to HushOS's Trash for 30 days. The phone keeps its own, and **isn't sent again**     |
| Backup is turned off                                     | What is in HushOS stays. What was waiting is dropped                                         |
| The library's permission is taken back, or iCloud is off | Photos that vanish from the phone's list are treated as gone from the phone: nothing changes |

There is no code path from "gone from the phone" to "delete in HushOS", and a test holds that (section 11).

### 3.7 Free up space on this phone

The only part of this design that deletes anything outside HushOS, so it is the strictest. It isn't in the first release, and it is for Android only.

**The one rule**

> **A photo is offered for removal only if, in this same run, HushOS has read every byte the phone would lose, has downloaded the stored copy and opened it, and the two are identical; the stored copy is where only its owner can delete it; and what the phone removes stays where HushOS can read it and have it put back.**

If any part can't be checked, the photo isn't offered. "Can't tell" is a no.

**What proves it, and when.** The person presses Check photos. The proof is made then, before anything is offered, and is never written down:

| What must be true                   | What proves it, now                                                                                                                                       | What doesn't                                                                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| We read what the phone really holds | The original read with `setRequireOriginal`, and for a video the stored format, not a converted one. If Android refuses, the photo isn't offered          | An ordinary read. With the place hidden, the backup and the read are blanked alike, so they match, and the place would be lost with the photo |
| HushOS holds the same bytes         | The current version downloaded whole from the server in this run, every part opened, and its fingerprint equal to the one just made from the phone's file | The list of what was sent, a stored fingerprint, "upload complete", a copy kept on the phone, an earlier check                                |
| Nobody else can delete it           | The server's answer now: in My files, not in Trash, no share or link on it or on any folder above                                                         | A copy in a family album, or in a folder someone else can edit                                                                                |
| It is all of the photo              | A RAW's JPEG and an "(edited)" file each pass by themselves                                                                                               | One half passing for both                                                                                                                     |
| It can be undone                    | Android's own bin (`createTrashRequest`, Android 11 and later), on an Android version where HushOS has been shown to read what is in it (E6)              | `createDeleteRequest`, or deleting through the folder picker. Both are for good, and are never used                                           |

- **The offer comes after the proof:** "214 photos are safe in HushOS. Remove them from this phone? 1.9 GB". Photos that didn't pass are counted, with the reason.
- **At the press, once more:** each photo's change mark is the same, and the server still has the same version, live and private. Anything that changed is left out. If HushOS left the screen, or 10 minutes passed, the proof is void and the check starts over.
- **The phone then shows its own question.** The photos go to its bin and are deleted for good after a time the phone decides.
- **Then the bin is read.** An edit can land while the phone is showing its question, and Android is given only the photos' names, not what we checked. Its change mark can't tell us, since binning may move it too. So when the phone reports that it is done, HushOS reads each photo in the bin, untouched and whole, and compares it with the proof.
    - **The same:** done.
    - **Different, or it can't be read:** the bytes in the bin are backed up at once if they can be read, and HushOS asks for the photo to be put back. The phone asks the person again; an app can't put it back silently. If they say no, it stays in the bin, about 30 days on most phones.
    - What is about to be binned is written down before the phone asks. If HushOS is stopped in between, it finishes the comparison at its next start, before anything else is offered.
    - **The first time on a phone, one photo goes alone.** If the bin can't be read there, that photo is asked back and the feature is not offered on that phone again.
- **And the server is asked again.** If a stored copy has gone meanwhile, on another device or otherwise, HushOS asks for that photo to be put back too.
- A photo replaced by a cleaned one doesn't match the phone's original, so it is never offered. That is right: the original's details exist only on the phone.
- Checking downloads the photos again: 20 GB freed is 20 GB fetched, on Wi-Fi, a few hundred at a time. **That is the price of the rule, and there is no quick mode.**
- What goes with the phone's copy and isn't in the file: favourites, and which of the phone's albums it was in. The screen says so.

**What the rule can't promise.** The server had the file at that moment. It could still lose or withhold it tomorrow, or hide a share made on another device, and no check on a phone can rule that out. Nor can it help someone who loses both the password and the recovery phrase, so the screen asks for a checked recovery phrase first. Afterwards HushOS may hold the only copy. Deleting such a photo in HushOS says "This may be the only copy.", from a mark in its sealed details that every device reads.

**Why not on the iPhone.** Two facts, either of which would be enough:

- **In an iCloud Shared Library, any member can delete a photo, and it goes for everyone.** A copy in one person's private HushOS space is no use to the others. Nothing in Apple's photo framework tells an app that a photo is in one: there is no such property in the iOS 27.3 headers. So we can't leave those photos out, and a warning isn't a proof.
- With iCloud Photos on, deleting removes a photo from iCloud and every other device on that Apple Account. We found no way for an app to ask whether it is on either.

Asking the person "do you use a Shared Library?" would rest other people's photos on one tap. The iPhone already has its own answer, Optimise iPhone Storage. HushOS leaves the iPhone's library alone until Apple gives a way to tell.

### 3.8 Everything else that can interrupt it

| Case                             | What happens                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The phone is locked              | Goes on. Keys and the queue are readable after the first unlock since the phone started                                                                                                                                                                                                                       |
| **App lock is on, and locked**   | What is already encrypted goes on; the rest waits (`docs/phone-lock-design.md`, in pull request 685). So App lock slows backup, on the iPhone a lot. Backup says "Waiting until you unlock HushOS", and App lock says so before it is turned on. Leaving a key outside the lock would undo what it is for     |
| Low battery, Low Power Mode      | Waits. The iPhone turns background refresh off by itself. Back up now still works                                                                                                                                                                                                                             |
| Wi-Fi lost, or mobile data off   | Waits. "Waiting for Wi-Fi"                                                                                                                                                                                                                                                                                    |
| HushOS is full                   | Stops, says it once, and starts again by itself when there is room. Backup never deletes to make room. In a family it uses the shared pool, so one member's camera can fill everyone's space: the organizer's page shows the amount per member, as it does now                                                |
| The phone is nearly full         | Encrypted copies waiting to go are held to 500 MB. A larger video is encrypted and sent in pieces                                                                                                                                                                                                             |
| The backup folder becomes shared | Backup stops, and what was on its way isn't published (section 3.3)                                                                                                                                                                                                                                           |
| Sign-out                         | Stops, wipes the queue, the encrypted copies waiting, the list and the photo index. What is in HushOS stays                                                                                                                                                                                                   |
| A family key change              | Doesn't touch backup, which is in the person's own space                                                                                                                                                                                                                                                      |
| **Reinstall, or a new phone**    | Everything in HushOS survives. The setting, the permission and this phone's list don't. The person signs in and turns it on again. HushOS compares fingerprints, and then asks once: "1,204 photos on this phone aren't in HushOS. Some may be photos you deleted there." **Back up all** / **Only new ones** |

A new phone that already holds the old one's photos (Quick Start, iCloud) finds their fingerprints and sends only what is missing, into a folder of its own.

### 3.9 Families

- **Each member backs up to their own space.** Other members see nothing of it, organizer included, except the rounded amount used.
- **A family album is a choice, made photo by photo.** Select photos, press Add to album, choose one in the family's folders. A family has its own keys, so the photo is encrypted again and uploaded again. **What is sent is the version chosen in HushOS.** The phone's own file is used, to save the download, only if its fingerprint equals that version's. A photo cleaned in HushOS often still has its original on the phone, place included, and sending that one would undo the cleaning in front of the family. If the fingerprint is missing or differs, the stored version is downloaded and sent. It counts a second time in the pool, and the button says how much space it takes.
- Everyone in the family who can open that folder can see those photos and their details, and save them. Taking one out later doesn't take back a copy someone saved.
- **"Add new photos to a family album by itself" is not in this round.** It is asked for (a child's photos, a holiday). It is also how a private photo ends up in front of a family. If it comes: one chosen phone album at a time, never the whole camera.

## 4. Looking

### 4.1 The timeline

A **Photos** tab on both phones and a Photos item in the web's sidebar. Months, newest first, a square grid, and a handle at the side to jump by year.

**What is in it:** every JPEG, HEIC, RAW and video in My files, and everything in a backup folder. Other pictures (PNG, WebP, GIF) appear only if they hold a date taken, so icons and artwork stay out. Until a photo's date has been read (section 5.3), it sits at the date its file was last changed. A family's photos are a separate choice at the top, not mixed in, so nobody mistakes a private photo for a shared one.

### 4.2 Fast at 50,000

Today the whole tree is on the device, sealed, and is opened in the background. 10,000 files took an iPhone 16 Pro 0.7 seconds, the web about 2 and an Android emulator 2.4. Five times that, on an old phone, is too long to wait for a first screen.

- **A photo index** on the device: for each photo its id, version, date, place, kind and length. About 50 bytes each, 2.5 MB for 50,000 (estimate). It is encrypted, written after each change, and read in one go. The grid draws from it before the tree is open.
- It is a copy of what the tree holds. If it is missing, damaged or from another version, it is thrown away and built again. Fast open's plan said "not now" to a sealed snapshot of the whole tree; this is a small part of one, for one page, and settles nothing about the rest.
- The grid keeps only the rows on screen. Months are counted in the index, so jumping to 2014 reads nothing in between.

**Thumbnails**

- They exist, sealed inside each file, at most 64 KiB, and are fetched by range, 100 addresses at a time. A phone's screen needs about 40.
- What is on screen comes first, and a fast scroll drops what it passed. A photo not yet loaded shows a plain tile, never a spinner each.
- They are kept on the device still sealed, up to **500 MB on a phone and 200 MB in a browser**, the longest unseen going first. Sign-out deletes them.
- The phones start making thumbnails for videos.
- **HEIC and RAW:** the thumbnail is made by the phone that has the photo, so the grid works everywhere. Opening a HEIC in Chrome or Firefox shows the thumbnail and Download, as today. RAW does the same everywhere the system can't show it.

**Budgets** (to be measured on the oldest phone each app supports, E4): first rows from the index within 1 second at 50,000; no dropped rows while scrolling by hand; a jump of ten years shows its months at once and its pictures within a second on Wi-Fi.

### 4.3 Albums are folders

| Choice        | For                                                                                                                 | Against                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Folders**   | Sharing, links, families, roles, Trash, export and Finder all work already. Any folder of photos can be seen as one | A photo in two albums is two entries                                                                                           |
| Tags          | One photo in many, nothing copied                                                                                   | Private to one person and can't be shared; the whole list is one sealed document of at most 1 MiB, too small for 50,000 photos |
| Something new | Made to fit                                                                                                         | New keys, new sharing rules, new family rules, four clients. Months, to arrive where folders are                               |

**Recommended: folders**, with a mark in their sealed details that says to show them as an album. Tags stay what they are.

- **Add to album** puts a copy in the folder. Within one's own space a copy stores no bytes again.
- **It should cost no space either.** Today a copy counts in full. Change: in one space, a stored file counts once however many entries point at it, and is given back when the last goes. This is quota code, and it reaches further than the copy (decision 5):
    - **Giving space back.** `purgeVersion` gives back a version's size each time; it must do so only for the last one that points at the stored file, whichever way that goes: purge, an old version, a deleted account's rows.
    - **Moving to a family folder.** A move in a full pool is allowed because removing the source gives its bytes back, and `bytesFreedBy` adds up every version of the source. With a second entry left behind, removing it frees nothing, and the move would put new bytes into a full pool. It must count only files whose last entry is going, when the move begins and again when it finishes, under the space's lock. A copy made or removed in between makes the move start over.
    - **Copies that exist already** were charged in full. A migration works out every space again, each under its lock, once no server with the old rule is running. Without it those people stay overcharged for good, and giving space back would go wrong.
    - **The nightly check** (`auditUsage`) adds up every version today, and would report each such space as wrong. It changes with the rule, in the same release.
    - **What can be freed.** `getStorageBreakdown` adds up every version in Trash and in history, and the "storage full" dialog promises that much. An album entry in Trash frees nothing while the photo is still in the library. It must count only files whose last entry would go with that very step: emptying Trash, deleting old versions, or both together, which can free more than the two apart. Everything that shows these numbers changes with it, on all three apps.
- The timeline shows such a photo once. Info names the albums it is in.
- **Remove from album** removes that entry only. **Delete** in the timeline says "Also in Lisbon 2024 and Family. Delete everywhere?" and offers both.
- **Sharing an album is sharing the folder.** Someone who can edit it can remove photos from the album; the originals in the library are separate entries they can't reach. That is why adding copies and doesn't move.
- **Adding to an album that is already shared** encrypts the photo again as a new stored file, as `docs/drive-design.md` requires, and that one does count.
- Order inside an album is by date taken. An order by hand is left out.

## 5. Places

### 5.1 Finding "Lisbon"

Typing "Lisbon", "Goa 2024" or "videos Portugal" in the search that exists finds photos, offline. The words are matched on the device against place, region, country, year, month and kind.

- **The table:** GeoNames' places of more than 1,000 people, about 130,000, with regions and countries. Their download is 11 MB zipped, most of it columns we don't need. Ours holds the name, region, country and position: 3 to 4 MB (estimate).
- **Villages and wilderness:** the nearest place within 50 km, "near Sintra". Farther out, only the region or country, from the map's outlines.
- **Size against detail:** places over 500 people are 185,000 rows and add little but length. Places over 5,000 (50,000 rows) would name a village after the town next to it.
- **Languages:** the apps are in English. The table holds the English name, the local one and a plain-letter form, so Lisbon, Lisboa, Köln, Koln and Cologne all find it. GeoNames' names in every language are 196 MB zipped; more come language by language when the apps are translated.
- **Licence:** CC BY 4.0. It must be credited: "Place names from GeoNames" in About and on the licences page.
- **How it arrives:** inside both phone apps. In the browser it is fetched whole, from our own server, the first time Photos opens, and kept. That tells the server Photos was opened, never a place. It is never asked for in parts, since a part would name an area.
- It is built by a script in the repository from a file with a recorded checksum, and updated about once a year with a release.

### 5.2 Where the coordinates are kept

In the file's own sealed details, so every device has them after one sync. One value, `photo`, holding:

- the date and time taken, with its time zone;
- the place, as one of three: latitude and longitude; **looked for and none found; not known**. The last is for a file that wasn't read far enough, or that holds something we can't read, as `PhotoPlace` already tells `unread` from none;
- picture or video, and a video's length;
- the file it belongs with (a Live Photo's video, a RAW's JPEG);
- the fingerprint from section 3.5, **or a mark that it isn't known**;
- marks: edited, only copy.

**The danger: a place that outlives the photo it described.** A cleaned photo is a new version of the file, and every app already in people's hands copies attributes onto new versions unchanged. A plain value would then tell a link visitor where the photo was taken after its owner removed it.

**So the value is encrypted under a key made from that version's own content key**, and bound to the stored file it describes. Whoever can open the photo can read its details, and nobody else:

- A new version has a new key. A value left behind by an older app can't be opened by someone who has only the new version, and our apps treat it as absent.
- A copy inside one space shares the key and the stored file, so its details still open.
- A cleaned copy gets a value of its own with no place in it.
- The server can't swap one photo's details for another's.

It costs one more opening per file, which the photo index then saves. It needs its own cryptographic review and test vectors shared by the core and the web, before anything writes it.

**Its length is always the same, and every new upload has one, photo or not.** Otherwise the size of the sealed details would tell the server which files are photos, or which photos have a place. It is about 150 characters (estimate), which usually takes a file's sealed details from 256 bytes to 512: 13 MB more for 50,000 files, on every device.

### 5.3 Photos already in HushOS

- A phone or browser reads each photo's beginning, not the whole file, and writes the value. Where the details sit elsewhere (some HEIC, most videos) it reads that part, and gives up after a few MB. Then the place is "not known", never "none".
- It runs on Wi-Fi, on a charging phone or with the web page open, a few hundred at a time. Search says "12,300 of 41,000 photos checked for places" until it is done.
- **A new, quiet kind of write:** it changes only sealed details and leaves the file's changed date alone, so Recent stays as it was.
- **Reading part of a file can't give its fingerprint**, so this pass marks it as not known, and never guesses. A known place with an unknown fingerprint is a normal state. The fingerprint is filled in when something reads the whole file anyway: a duplicate check (section 3.5), a download, or a phone that has the same file.
- One device does each photo: the write carries the version of the details it replaces, and the second is refused.
- **What the server sees:** a run of small reads and detail writes over a set of files. That tells it which files our apps think are photos. It could guess most already, from sizes and from thumbnails being asked for together. This is the one thing here that is close to new, so it is written down, and it starts only when the person opens Photos or turns backup on.
- Photos others shared are not written to. Their places are read when opened, and kept on that device only.

## 6. Maps

Drawing a map usually means asking a company for squares of it. The squares asked for are where the photos are.

| Way                                    | Who learns what                                                                                                                                                                                                                     | Detail                            | Size                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------- |
| **A file on the device, drawn by us**  | Nobody, anything                                                                                                                                                                                                                    | Coasts, countries, regions, towns | A few MB (estimate)                                              |
| A larger file on the device            | Nobody, anything                                                                                                                                                                                                                    | Main roads too                    | About 60 MB to zoom 6; the whole world to street level is 120 GB |
| Our server gives parts of a large file | **Our server learns the area looked at**, tied to an account                                                                                                                                                                        | Streets                           | 120 GB on the server, and for every self-hosted copy             |
| Apple's map on the iPhone              | Apple gets the area shown, the time and the device's model, under an identifier it says changes several times an hour and isn't tied to the Apple Account. The page describes Maps; it doesn't mention other apps that show its map | Streets                           | None                                                             |
| Google's map on Android                | Google's SDK collects the IP address, an identifier, and how the map is moved                                                                                                                                                       | Streets                           | None                                                             |
| An outside map service in the browser  | That service gets the area and the IP address. OpenStreetMap's own servers forbid sending them private data and may block an app                                                                                                    | Streets                           | None                                                             |

**Recommended, for all three apps: the file on the device.** One map, drawn the same everywhere from Natural Earth's outlines, with photos gathered into numbered groups that split as you zoom in, down to towns.

- **What it can't do:** no streets. Ten photos across one city sit in one group; pressing it shows them in the grid. Next to Google Photos it looks plain. In exchange, the sentence under it is true with no exceptions: **"This map is drawn on your device. Nobody is told where your photos are."**
- **Open in Maps** stays on a single photo, for the street: Apple Maps, the phone's map app, or OpenStreetMap on the web. The first time, it says: "This sends the photo's place to Apple Maps." (or the app or site it opens). Once per device, then never again.
- The browser fetches the outlines whole, with the place table. The security policy that limits which servers the page can reach (`apps/web/server/csp.ts`) needs no change, which is a good test of the promise.
- Natural Earth is public domain and needs no credit; we give one.
- **Borders.** Natural Earth draws lines as they are held in practice and offers 31 national views. Some countries, India among them, have rules about how their borders are drawn (**unverified** here). Recommended: disputed borders dashed and unnamed, for everyone. We can't know who is looking, and won't ask.
- **If people ask for streets:** let them download a region, whole, by choice. Later, if at all. Streets fetched as you look are ruled out.

## 7. Cleaning

### 7.1 One screen: what this photo gives away

From Info, from the share sheet, and from a selection:

> A small map with a dot. **Alfama, Lisbon, Portugal**
> **Taken** 14 June 2024, 18:42
> **Camera** iPhone 16 Pro, back camera
> **Name** IMG_4021.HEIC
>
> Remove: **Everything** / Only the place
> **Save a clean copy** · **Replace the original**

- For many: "38 of 52 photos show where they were taken. 4 may. 3 can't be cleaned." with those listed and why. "May" is every photo whose place is not known. They are cleaned with the rest, and never counted as safe.
- **Only the place** keeps date and camera. The editor already keeps a fixed list of details and leaves out the rest, so this uses it without the location.
- **Replace** makes the clean one and then deletes the original for good, after asking, as today. Without that, the place would stay in the file's earlier versions. **It replaces this one entry and says so.** An album holds an entry of its own, which keeps the original with its place, and an album may be shared. So the question names the other copies HushOS can see: "Also in Lisbon 2024 and Family. Only this one is cleaned." with a choice to clean those too, where the person may. It never says that no other copy is left, since a copy can be on a phone, in Trash, in a place that isn't loaded, or with someone else.
- A replaced photo isn't sent again by backup, because this phone's list remembers sending it. After a reinstall that list is gone, the original on the phone matches nothing in HushOS, and it is among the photos HushOS asks about (section 3.8).
- **The name** is offered too. IMG_4021 says little; "Grandma's flat Lisbon.jpg" says a lot. Suggested: "Photo 1.jpg".

### 7.2 Without losing quality

Today cleaning encodes the picture again, except for some JPEGs on the web. Better: write a new file with the same picture data and only the parts needed to show it, on every client, in the core. `docs/editing-design.md` gives the rule to keep: **kept never means copied**. Camera files hide previews and private blocks, so it lists what may stay and never what must go. What it can't take apart is encoded again, as now. HEIC still becomes JPEG, and in Chrome and Firefox it still can't be cleaned; keeping HEIC needs its own look (E5).

### 7.3 Automatically, when sending

One setting, in Settings → Photos: **Clean photos you send: Links and copies / Never**. Recommended: on, for links and for copies sent to other apps.

- The sheet shows what will happen before it does: "Place and camera details are removed from 12 photos." with a switch for this time.
- A link to one photo or a few points at clean copies, as cleaned shares do now.
- **A link to a folder or album doesn't clean by itself.** The folder is live, and what is added later would go out as it is. The sheet says how many of its photos show a place, how many may, and offers **Make a clean album**: a new folder of clean copies.
- Sharing with a person, family included, doesn't clean by default. People who share an album usually want the dates.
- If a photo can't be cleaned, nothing is sent until the person decides: leave it out, or send it as it is.

### 7.4 What is never cleaned

- **What can be seen.** A street sign, a school badge, a face, a view from a window. The screen says "HushOS can't remove what the picture itself shows."
- **What was sent before.** Cleaning doesn't reach copies people already have.
- **What HushOS knows about the file:** when it was uploaded, and its size.
- **Formats:** videos, GIF and other moving pictures, Live and motion photos' video, RAW, AVIF, BMP, and pictures over 64 MB or 100 megapixels. Videos matter most, since phones write the place into them. HushOS says "This video may hold where it was filmed. HushOS can't remove that." Cleaning MP4 and MOV is the first thing to add after this round.

## 8. Faces and objects

Not in this round. Finding "dog" or grouping faces means running a model over every photo, and for end-to-end encrypted photos that can only be on a person's own device. It could come later: phones have the hardware, and the results would be sealed like places are. Three things have to be settled first. A face template is sensitive data, with laws of its own in several countries. A web browser would have to download the model and every photo. And the results must be the same on two devices, or search would answer differently on each. Until then, no page should hint at it.

## 9. Who learns what

**A server that wants to know**

| Part     | It learns                                                                                                                                                                                                                                                                                                                                      | It doesn't                                                    |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Backup   | When a phone sends, how many files and how large; that it is a camera backup, since those uploads ask to be refused in a shared folder; that two files sent together, one small and one larger, may be a Live Photo. How many files each year folder holds. A photo's upload time is close to when it was taken, once the first backup is done | Names, dates inside, places, albums, whether two are the same |
| Looking  | Which thumbnails are asked for, so roughly which photos are on screen, as today. Less than today on the web, which now keeps them                                                                                                                                                                                                              | What is in them                                               |
| Albums   | That a folder holds entries pointing at files stored elsewhere in the space                                                                                                                                                                                                                                                                    | That it is an album, its name                                 |
| Places   | That details were added to a set of old files, so likely photos                                                                                                                                                                                                                                                                                | Any place, or which photos have one                           |
| Map      | That a browser fetched the map and names once. Phones: nothing                                                                                                                                                                                                                                                                                 | Any area                                                      |
| Cleaning | That a new file or version was made, and an old one deleted. **When a cleaned photo is shared or linked, that it was cleaned:** those requests name the version (`/versions/:versionId/shares` and `/links`), and ordinary ones don't. The security page says so today                                                                         | What was removed, or where the photo was taken                |

It can also refuse, delay or lose files; it can always do that. "Backed up" means the server said it has the file. Only Free up space proves it, by reading it back. A changed or swapped file fails to open and is never counted as good.

**Other members of a shared folder or family album** see each photo they can open with its date, place and camera, on their own map and in their own search. The file always held that; it is now easy to see. They don't see the library, the backup, other albums or a private photo's details. Someone who can edit can put the album's photos in the Trash. A former member keeps what they saved.

**A link visitor** sees the same for what the link opens. **A clean copy** carries no place, date or camera, inside the file or in its sealed details. **A link to a folder or album is not cleaned**, even with Clean photos you send on: it is live, and shows the originals with everything in them, photos added later included, unless a clean album was made and linked instead. Nor is a photo that couldn't be cleaned and was sent anyway. The security page has to say this too, not only the first sentence. An older app's leftover value can't be opened (section 5.2).

**Someone holding the unlocked phone** sees a map of the person's life, which is new. App lock covers it.

**Apple and Google** see that HushOS has access to the library. Photos never pass through them because of us. Whoever makes the phone's keyboard or its map app is outside this.

## 10. The first release, cut to the bone

**What a family gets:**

1. **Backup:** each person's phone saves its photos and videos to their own private space in HushOS by itself, untouched originals and all.
2. **Photos:** everyone sees all their own photos by date, on their phone and in a browser, and can jump to any year.
3. **A family album:** anyone picks photos and adds them to an album the whole family can open.

That is what makes a family switch: photos leave the phone by themselves, everyone finds theirs again, and there is one place for the shared ones.

**Left out of it, on purpose:** albums of one's own and the change to what a copy costs, search by place, the map, new cleaning, clean-as-you-send, freeing up space, and anything automatic into a family album. Today's folders, search and cleaning stay. The one thing under the surface that can't wait is the sealed details: **they are written from the first backed-up photo**, or 50,000 photos would have to be read again a month later.

**The slowest thing outside us is Google's photo permission: up to several weeks**, in Google's words. It gives no time for photos in particular, and a refusal starts it again. It is worse than a wait:

- The form belongs to an uploaded app that asks for the permission. It can't be sent before that app exists.
- It covers the test tracks as well. **While it is pending, no change to the app can be published, the store page included.** So trying it on a closed track, as this document first said, would have stopped every Android update.
- The way out, if a fix can't wait: a release without the permission. Google says such a release is out within several hours. Replacing the one that is waiting can delay the permission's review further.

**So the first release should not depend on it.** Android's folder picker lets the person choose the Camera folder once. It needs no permission and no form, and lasts across restarts. That release waits for Google only as long as any update does: usually short, up to seven days or more in rare cases. The permission follows in a release of its own, right after a normal one, and the owner sends the form. This holds only if E3 shows that a photo read this way is untouched, place included. If it isn't, the first Android release waits for Google. **The iPhone has no such form;** full photo access is judged in the normal review.

**The second release:** places, the map, cleaning, and albums of one's own. "Find that photo from Lisbon" is what would make people prefer HushOS. Free up space comes last, once backup has run for months without a lost photo.

## 11. Order of the work

Web, iPhone and Android go in the same pull request unless the row says why not. Sizes are against what this project has shipped: **S** a settings row, **M** photo details in Info, **L** the image editor's first round.

| PR  | What                                                                                                                                                                                                                                                        | Size | Notes                                                                                                                                                                                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Experiments E1 to E4                                                                                                                                                                                                                                        | S    | No code to merge. **Before PR 4**, or it is built on guesses                                                                                                                          |
| 1   | The sealed `photo` value: core and web twin, written on every upload by all three apps                                                                                                                                                                      | M    | Cryptographic review. The place is written once decision 8 is answered, and is "not known" until then                                                                                 |
| 1b  | Better uploads by hand: originals and Live Photos from the iPhone's picker; video thumbnails on both phones                                                                                                                                                 | M    | Useful alone                                                                                                                                                                          |
| 2   | Server: begin and complete for up to 50 files in one request; part addresses for 12 hours and uploads for 72 for queued files; backup uploads refused where a folder or the file is shared; "is this copy really there" for many files; quiet detail writes | M    | Used from PR 4. Transaction tests                                                                                                                                                     |
| 3   | Photos: index, timeline, thumbnail store with a limit                                                                                                                                                                                                       | L    | Works at once on what people uploaded by hand                                                                                                                                         |
| 4   | Backup: turn on, run, status, the seven-day notice; on Android through the Camera folder                                                                                                                                                                    | L    | **The phones only; a browser can't read a camera roll.** The web shows each phone's folder and when it last received a photo. Privacy answers, privacy policy, security page, roadmap |
| 5   | Adding photos to a family album                                                                                                                                                                                                                             | M    | **First release ends here**                                                                                                                                                           |
| 5a  | Android's photo permission, in a release of its own                                                                                                                                                                                                         | S    | Android only. The owner sends the form. Nothing waits for it                                                                                                                          |
| 6   | Albums of one's own; a stored file counts once per space                                                                                                                                                                                                    | M    | Quota code: last-entry accounting, moves, the migration, the nightly check, the pricing page's sentence                                                                               |
| 7   | Places: table, search, older photos                                                                                                                                                                                                                         | L    |                                                                                                                                                                                       |
| 8   | The map, and Open in Maps' one-time sentence                                                                                                                                                                                                                | M    | One drawing plan in the core; SwiftUI, Compose and canvas each paint it                                                                                                               |
| 9   | Cleaning: the screen, only the place, many at once, no loss of quality, clean what you send                                                                                                                                                                 | L    | Needs PR 1 and, for its small map, 8. **Second release ends here**                                                                                                                    |
| 10  | Free up space                                                                                                                                                                                                                                               | M    | Android only (section 3.7), and after 5a. Alone in its release                                                                                                                        |

PRs 1, 1b and 2 can go side by side, as can 6, 7 and the cleaning engine of 9.

### The first release: what each needs from the owner

| PR  | Can start now                                                                                                                                                   | Waits for                                                                                                        | The owner's own iPhone                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 1   | **All of it:** fingerprint, date, kind, pairs, with the place left "not known"                                                                                  | Decision 8, only to write the place. It should come before PR 4 ships, or photos are read twice                  | No                                                                                |
| 1b  | **Video thumbnails**                                                                                                                                            | Decision 3 for whole originals and Live Photos                                                                   | No                                                                                |
| 2   | **All of it,** "a match must be a copy that's really there" included. The refusal in shared folders follows decision 7, and harms nothing if the answer changes | Nothing                                                                                                          | No                                                                                |
| 3   | **The index, the thumbnail limit and the measurements (E4)**                                                                                                    | Decision 12, and drawing 3 for the page                                                                          | No                                                                                |
| 4   | **E3 on an emulator, and the parts that find and compare photos**                                                                                               | Decisions 1, 2, 3, 4, 7, 13, 14 and 15; drawings 1 and 2; the owner sees the new privacy answers for both stores | **Yes, or a spare one: E1 and E2, a week.** Nothing else in this release needs it |
| 5   | Sending the chosen version into a family folder                                                                                                                 | Decisions 6 and 7; drawing 4                                                                                     | No                                                                                |

Decisions 5, 9, 10 and 11 hold up nothing in the first release. Nor does Google's form, if E3 passes.

### Experiments first

- **E1, a real iPhone:** does Apple's Photos extension wake HushOS when a photo is taken, with iCloud Photos on, for long enough to encrypt one? If yes, backup gets much quicker. If no, nothing is lost.
- **E2, a real iPhone for a week:** how many photos a day get through with HushOS opened once a day, and with it never opened; how fast originals come down from iCloud. The words on the turn-on screen follow from this. Neither can be done in the Simulator. It is the same open question about a real iPhone as decision 12 of `docs/phone-lock-design.md`.
- **E3, Android's folder picker, on an emulator, and on a real phone if one is offered:** choose the Camera folder, restart, and check that new photos are still found, how soon, and that photos and videos **with a place** come through byte for byte. Then edit photos in place, some keeping the same size and date, and with either one missing, and check that each edit is found, at the latest by the monthly reading. Android refuses a storage's top folder and Download; the Camera folder isn't on that list. It needs nothing from Google. If a place comes through blanked, backup must not use this way, since nobody would notice for years.
- **E4, the oldest supported phones:** 50,000 made-up photos through the index and the grid.
- **E5:** rebuilding a HEIC without encoding it again.
- **E6, before PR 10, on Android 11 and every version since:** can an app read, untouched and whole, a photo it didn't make once that photo is in the bin, and ask for it back? Android's pages say trashed items can be asked for, and not who may read them. Where the answer is no, Free up space isn't offered.

### Tests that have to exist

- **Never deletes:** for every way a photo can leave the phone's list (deleted, permission cut, album off, library replaced), nothing in HushOS is removed.
- **Never into a shared folder:** a share or a link on the backup folder, on a year folder, or on any folder above, made before an upload starts, while it is on its way, and just before it finishes. Nothing is published, and backup stops. The same for a share or link on the "(edited)" file itself: the next edit becomes a new private file, and the people it was shared with see no change.
- **Changed photos are seen:** an edit that keeps the library's id is sent; a new favourite is not; a reset of the library's change marks compares everything again. In a picked folder: an edit with the same size and date is found by the monthly reading, and one with no date at the next run. Allowing the place sends every blanked photo's original, and never into a shared file.
- **The version chosen:** adding a cleaned photo to a family album while the phone still has the original sends the cleaned one.
- **Never twice:** same bytes from two phones, after a reinstall, after a hand upload; and never skipped for a file with the same size and other contents.
- **Never skipped for a copy that isn't there:** a match whose stored file is missing, whose upload never finished, that is in Trash, in a family album or in a folder someone can edit; and no answer from the server. A stored file lost later goes up again from the phone.
- **Originals:** the bytes that come back equal the phone's, for HEIC, RAW, both halves of a Live Photo and a motion photo; an edit never replaces the original.
- **The sealed value:** it doesn't open under another version's key, for another stored file or after any byte changes; its length is the same with and without a place; an older client's new version leaves nothing readable. Core and web on the same vectors. A fingerprint that isn't known never counts as equal.
- **Cleaning:** a canary place in every known block is gone from the file, the thumbnail and the sealed value; "only the place" keeps the date; an uncleanable file stops the send. A place that isn't known is counted as "may", never as none. Replacing one entry leaves the album's as it was, and the question names it.
- **Quota:** copy, delete, Trash, purge, two at once; the last entry gives the space back exactly once; a move from a full pool with a copy left behind is refused, and one whose copy goes meanwhile starts over; a space with copies from before the change comes out right after the migration and at zero when emptied; the nightly check agrees. What Trash and old versions promise to free is exactly what is freed.
- **Free up space**, each of these keeps a photo on the phone: one wrong byte; the place hidden by Android; a video handed over converted; the stored copy in Trash, in a shared folder or only in a family album; a photo edited, or a stored copy deleted, between the check and the press; a proof older than 10 minutes; an Android version where the bin can't be read; no bin on the phone; the server not answering. **And while the phone is asking:** a photo edited then is found in the bin, backed up as it is there and asked back; the same after HushOS is stopped at that moment.
- **Nothing leaves:** opening the map and searching places make no request beyond our own server's fixed files.
- **Sign-out** leaves no index, thumbnails, list or waiting copies.

### What else changes with it

- Apple's privacy answers and Google's data-safety form (`docs/release/privacy-answers.md`, `docs/release/google.md`): the library is now read, still sealed before it leaves. The iPhone's permission sentence is new. Before PR 5a the Play listing has to lead with photos, since the permission is granted for what the listing says the app is for.
- The privacy policy ("only when you choose photos to upload"), the security page (section 9 in plain words) and the roadmap, each with the PR that makes it true.
- Self-hosted servers: the map and names come from their own copy, and the longer upload times are a setting.

## 12. The riskiest part

**The iPhone's background, because it decides whether people believe us.** Everything else here is work; this isn't in our hands. If E2 shows that a phone whose owner never opens HushOS falls weeks behind, then "automatic" is too strong a word on the iPhone, and the page must say "Backs up when you open HushOS, and in the background when your iPhone allows it."

Second is Free up space, the one place a mistake loses a photo for good. That is why it has one rule, no quick mode, no iPhone version, and a release of its own. Third is Google's photo permission. It is only a delay if the Camera folder way works (E3), and a wait of weeks before the first Android release if it doesn't.

## 13. Decisions for the owner

1. **Say plainly that the iPhone backs up when it can, and faster when HushOS is open?** Recommended: yes. Any stronger promise would be broken within a week.
2. **Wi-Fi only, videos included, everything on the iPhone and only Camera on Android, unless changed?** Recommended: yes.
3. **Keep originals exactly as they are, with no smaller-size choice?** Recommended: yes. It uses more space, and it is what makes it a backup.
4. **A folder for each year?** Recommended: yes. Folders stay quick and sensible in Files. The server can count photos per folder, not read which year it is.
5. **Stop charging twice for a copy inside one's own space?** Recommended: yes, with albums of one's own in the second release. Without it, every album photo costs double. We sell a little less storage.
6. **Albums are folders?** Recommended: yes. Sharing and families then work from the first day.
7. **Backup always private, and a family album only by choosing photos?** Recommended: yes. Automatic family albums can come later, for one chosen album.
8. **Keep place and date sealed with each photo, so every device can search?** Recommended: yes. Our server can't read them. People you share a photo with can, as they can today by opening it.
9. **A plain map drawn on the device, with no streets, instead of Apple's or Google's?** Recommended: yes. It is less pretty, and nobody is told anything.
10. **Clean photos sent by link or to another app, unless turned off?** Recommended: yes, with the sheet always saying so. Not for sharing with people in HushOS.
11. **Free up space: later, and on Android only?** Recommended: yes. On the iPhone we can't tell whether a photo would also disappear for others in an iCloud Shared Library.
12. **First release: backup, Photos by date, and a family album. Second: places, map, cleaning, albums of one's own?** Recommended: yes. Three things done well are easier to explain than seven.
13. **A real iPhone for a week?** Recommended: yes. A spare one is better than yours: the test needs a library that can be lost. PR 4 waits for this.
14. **Start Android with the Camera folder, and ask Google for the photo permission afterwards?** Recommended: yes, if E3 passes. The first release then doesn't wait for Google, and no other update gets stuck behind the form. You send the form when you choose. The cost: the person picks a folder once instead of pressing Allow.
15. **What Free gets.** 2 GB fills after roughly 700 photos. Recommended: leave it, show the size before turning on, and offer Today. A larger Free plan is a business decision, not one for this document.

## 14. Screens to draw first

1. Turning on backup in its three steps, with the size against the space left; and the version for "only some photos".
2. Backup's status: working, waiting for Wi-Fi, stopped, full, stopped because the folder is shared.
3. Photos on a phone and in a browser: months, the year handle, the switch to a family.
4. Add to a family album, and the album itself.
5. The map with groups, and search results for "Goa 2024".
6. What this photo gives away, for one and for many.
7. The share sheet with cleaning on.
8. Free up space on Android, last.

The words in this document say what a person must understand, not how much to print. The owner wants fewer words in the apps (2026-12-22), so the drawings cut them, and never the meaning of a warning.

The first three decide whether it feels simpler than Proton's. The map needs a drawing before it is built: the recommendation rests on a plain map looking intended, not unfinished.

## 15. Documentation read

**Apple**

- [Uploading asset resources in the background](https://developer.apple.com/documentation/photokit/uploading-asset-resources-in-the-background), and the iOS 27.3 SDK's headers for it; [forum thread 822256](https://developer.apple.com/forums/thread/822256) on iCloud Photos
- [Downloading files in the background](https://developer.apple.com/documentation/foundation/downloading-files-in-the-background) and [background sessions](<https://developer.apple.com/documentation/foundation/urlsessionconfiguration/background(withidentifier:)>): delays, and what closing the app cancels
- [Long-running tasks](https://developer.apple.com/documentation/backgroundtasks/performing-long-running-tasks-on-ios-and-ipados)
- [Asset resources](https://developer.apple.com/documentation/photos/phassetresource) and [fetching from iCloud](https://developer.apple.com/documentation/photos/phassetresourcerequestoptions/isnetworkaccessallowed)
- [Deleting photos](https://support.apple.com/en-us/104967), [who can delete from an iCloud Shared Library](https://support.apple.com/en-uz/guide/icloud/mm544e1bd039/icloud), the Photos framework's headers in the iOS 27.3 SDK, [App Review 5.1.1](https://developer.apple.com/app-store/review/guidelines/), and Apple's privacy page for Maps

**Google**

- Play's [photo and video permissions policy](https://support.google.com/googleplay/android-developer/answer/14115180) and [its details](https://support.google.com/googleplay/android-developer/answer/16935362)
- [Declaring permissions](https://support.google.com/googleplay/android-developer/answer/9214102?hl=en): how long it takes and what it blocks; [review times](https://support.google.com/googleplay/android-developer/answer/9859751?hl=en)
- [MediaStore](https://developer.android.com/reference/android/provider/MediaStore) and [media files](https://developer.android.com/training/data-storage/shared/media): originals, change marks, the bin
- [Work constraints](https://developer.android.com/reference/androidx/work/Constraints.Builder), [folder access](https://developer.android.com/training/data-storage/shared/documents-files), [motion photos](https://developer.android.com/media/platform/motion-photo-format); and the pages on partial access, media location, foreground service limits, user-started transfers and what the Maps SDK collects

**Maps and names**

- [GeoNames' downloads](https://download.geonames.org/export/dump/), [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/) and its [borders policy](https://www.naturalearthdata.com/about/disputed-boundaries-policy/), [Protomaps](https://docs.protomaps.com/), [OpenStreetMap's tile policy](https://operations.osmfoundation.org/policies/tiles/)

**Others:** Proton's [page on the iPhone's limits](https://proton.me/support/drive-ios-background-uploads) says what it tells its users; what its apps do beyond that wasn't tested.

**Not settled by any page read:** whether an app can read other apps' photos in Android's bin; whether an app can tell that iCloud Photos is on; how much time Apple's extension gets; whether Google accepts backup as a reason; whether the folder picker gives a photo with its place; rules on drawing borders by country.

## 16. What the review found, and what became of it

Codex reviewed the note twice on 2026-12-22. Every finding was checked against the code and the platforms' pages, and all twenty were right. There is no third round on the note: each pull request gets its own review.

**The first round**

| #   | Finding                                                                     | Now                                                                                                  |
| --- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 1   | Backup would go on into a folder that has become shared                     | Checked at the start and at the finish of each upload, by the server too; backup stops (section 3.3) |
| 2   | An Android original with its place hidden could count as safe to remove     | Only an untouched read counts (section 3.7)                                                          |
| 3   | Removing an iCloud Shared Library photo removes it for others               | An app can't tell which photos those are, so there is no Free up space on the iPhone                 |
| 4   | A family album could get the phone's original instead of the cleaned photo  | The version chosen in HushOS is what is sent (section 3.9)                                           |
| 5   | The size can't be known before access is allowed                            | Three steps (section 3.2)                                                                            |
| 6   | The library's id doesn't show that a photo changed                          | Id, change mark and fingerprint (section 3.5)                                                        |
| 7   | Reading part of a file can't give its fingerprint                           | "Not known" is a state of its own (sections 5.2 and 5.3)                                             |
| 8   | A move could overfill a pool when a copy stays behind                       | Only the last entry frees space, at begin and at finish (section 4.3)                                |
| 9   | Existing copies would stay overcharged                                      | A migration, and the nightly check with it (section 4.3)                                             |
| 10  | Android 10 has no bin                                                       | Only the bin is ever used; no bin, no offer (section 3.7)                                            |
| 11  | Links to folders aren't cleaned, but section 9 said photos sent by link are | Section 9 says which are and which aren't                                                            |

**The second round**

| #   | Finding                                                                    | Now                                                                                                                                                       |
| --- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 12  | The next edit would be published to people a file was shared with directly | The file itself is checked too, at both moments; a shared file never gets an automatic version (section 3.3)                                              |
| 13  | A photo can be edited while Android asks about removing it                 | The bin is read and compared afterwards, and a different photo is backed up and asked back; where the bin can't be read, nothing is offered (section 3.7) |
| 14  | A fingerprint can match a copy whose stored file is missing                | The server is asked about that copy before a photo is skipped, and again every month (section 3.5)                                                        |
| 15  | Allowing the place later wouldn't send the originals                       | Blanked photos are marked and sent again (section 3.4)                                                                                                    |
| 16  | A picked folder's size and date can miss an edit                           | Missing means read again, and everything is read again monthly (section 3.5)                                                                              |
| 17  | "No place found" and "not read" were the same                              | Three states, and "may" in the counts (sections 5.2 and 7.1)                                                                                              |
| 18  | "No copy with these details will be left" can be false                     | Only this entry is claimed, and the others are named (section 7.1)                                                                                        |
| 19  | "What can be freed" would promise too much                                 | It counts last entries only, in the same change (section 4.3)                                                                                             |
| 20  | The server can tell that a shared photo was cleaned                        | Section 9 says so                                                                                                                                         |

Found while checking them: Google's form also covers test tracks and blocks every other update while it is pending (section 10), and Android can hand an app a converted video in place of the original (section 3.4).
