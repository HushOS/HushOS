# Photos: backup, a timeline, places and cleaning

A design, with no code behind it yet. It covers six things on the web, the iPhone and Android:

- automatic photo backup from both phones;
- a Photos page: every photo by date, and albums;
- finding photos by place, on the device, offline;
- a map of where photos were taken;
- cleaning what a photo gives away;
- faces and object search, which are not in this round.

Asked for by the owner on 2026-12-22. It reverses "Photos tab and photo backup: not planned" in `docs/proposed.md`. Read against the code at `0e23a1387` and against Apple's, Google's and the map projects' own pages the same week (section 15). What no page confirmed is marked **unverified**. Figures marked **estimate** were worked out, not measured.

## 1. The short answers

- **Can an iPhone back up photos by itself?** Yes, but not promptly, and never as reliably as iCloud. Apple gives apps short, unpredictable runs in the background. Its new backup extension sends each original to a server exactly as it is, unencrypted, so we can't use it that way. What we can promise: **"HushOS backs up when your iPhone allows it, most often while it charges on Wi-Fi. Opening HushOS speeds it up."**
- **Android?** Yes, usually soon after a photo is taken on Wi-Fi. The risk there is Google's approval: the permission is meant for gallery apps, and its policy doesn't mention backup.
- **Will it send photos twice, or delete a backup?** Deleting a photo on the phone never touches the backup. Repeats are found on the phone, by comparing contents inside sealed details. One narrow case can still send a photo twice (section 3.5); the Photos page then shows it once.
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

One screen, the same on both phones:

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
- **What to back up** lists the phone's albums or folders. On the iPhone, Everything leaves out Hidden. On Android, Camera is on; Screenshots, WhatsApp Images and the rest are listed, off.
- The system's permission question comes after Turn on, never before.

**Permission for only some photos.** Automatic backup can't work with it: Apple shows us only the chosen photos, and Android's grant is temporary. HushOS accepts the choice, backs up those, and says "HushOS can see only the photos you chose. New photos won't be backed up." with **Allow all photos**. Uploading by hand goes on working with no permission at all, as both stores require.

### 3.3 Where the photos go

**My files → Photos → the phone's name → a folder per year.** For example Photos / Jamie's iPhone / 2026.

- They are ordinary files and folders. They show in Files, on the web, in Finder on the Mac, and in an export. Nobody is locked into the Photos page.
- Each phone has its own folder, so two phones never fight over one. The folder is followed by its id: rename it or move it, and the backup follows. Delete it, and backup stops and asks.
- **Why years:** one folder of 50,000 is slow everywhere. The Mac took about 1.8 seconds to list 500 items. The cost is that the server, which can't read the folder's name, sees how many files each holds (decision 4).
- The year is the year taken, by the photo's own clock. With no date in the file, it is the date the phone's library gives.
- **Always the person's own space, never a family folder.** Family folders are read by everyone in the family, and a camera roll holds things nobody meant to show.

### 3.4 Originals, whole

What goes up is the file the phone holds, byte for byte: HEIC stays HEIC, RAW stays RAW, the name stays IMG_4021.HEIC. Nothing is converted or shrunk.

- **Live Photos (iPhone)** are two files, a picture and a video. Both go up, each sealed details naming the other, and the Photos page shows one.
- **Motion photos (Android)** are one file already.
- **RAW with JPEG** is two files, shown as one the same way.
- **Edited photos.** The original goes up, and the edited picture beside it as "IMG_4021 (edited).HEIC". A later edit makes a new version of the edited file only. **The original is never replaced**, since replaced versions go after 30 days. Android edits a file in place: when the bytes of a photo already backed up change, the changed one goes up as the "(edited)" file.
- **What isn't kept:** the steps of an edit. In Apple's Photos, Revert works on the phone, not on what comes back from HushOS.
- **Photos that are only in iCloud** ("Optimise iPhone Storage"). HushOS asks Photos for each, which downloads it. One at a time, only under the chosen network, and the sealed copy leaves the phone as soon as it is sent. This may be the slowest part of a first backup. How fast Apple gives them out is **unverified** (E2).
- **iCloud Shared Library:** two family members can both back up the same photo, each to their own space, counted twice. The two copies are sealed with different keys, so nothing can merge them, and we don't try.
- **Android hides a photo's place** from an app without a separate permission. Backup asks for it in the same question, and reads the untouched original. Without it, the file is backed up with the place blanked, and Backup says "Your phone is hiding where photos were taken." with a way to allow it.

### 3.5 Never twice, without telling the server

Each file's sealed details hold a fingerprint of its whole contents (SHA-256; section 5.2). The phone compares it with its own photos. The server never sees it, and two identical photos look unrelated to it.

1. **This phone's list** of what it sent, by the library's own id, answers most cases without reading a file.
2. **Another phone, or this one after a reinstall:** it brings the tree up to date first, then compares fingerprints.
3. **Uploaded by hand before this existed:** those files have no fingerprint. Their exact size is sealed with each file and known to the device. A photo of the same size is compared by reading the file from HushOS once, and its fingerprint is then stored.
4. **A copy that isn't the same file** is not a duplicate. The iPhone's picker may have converted it, and Android's picker may have blanked the place. The original goes up, and the older upload stays. We don't guess, and we never delete one.

**The gap left:** two phones sending the same photo in the same minute. Each checks again just before starting, and the timeline shows two equal photos as one. A lock on the server would need something it can compare, so there is none.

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

The only part of this design that deletes anything, so it is the strictest, and it isn't in the first release. A photo is offered only when **all** of these hold, checked at that moment:

1. It is in the person's own space and not in Trash. A copy in a family folder doesn't count: someone else can delete it.
2. HushOS has **downloaded the stored file, opened it whole, and found its fingerprint equal** to the original on the phone now. "The server said it arrived" is not proof.
3. For a Live Photo, RAW pair or edited photo, every part passed.
4. It was backed up at least 30 days ago, and isn't a favourite.

- Checking means downloading the photo again: 20 GB freed is 20 GB fetched. The screen says so, on Wi-Fi only.
- HushOS then asks the phone to delete. **The phone shows its own question** and moves the photos to its own Recently Deleted or bin. Apple's keeps them 30 days. HushOS never asks to delete for good.
- **With iCloud Photos on, deleting removes them from iCloud and from every device on that Apple Account.** We know of no way for an app to tell whether it is on (**unverified**), so the iPhone's screen always says: "If you use iCloud Photos, they are also removed from iCloud and your other Apple devices."
- Afterwards HushOS may hold the only copy. Deleting such a photo in HushOS then says "This may be the only copy." The mark is kept in the photo's sealed details, so every device says it.
- What it can't protect against: losing the password and the recovery phrase. Nobody can open the photos then. The screen asks for a checked recovery phrase first.

### 3.8 Everything else that can interrupt it

| Case                           | What happens                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The phone is locked            | Goes on. Keys and the queue are readable after the first unlock since the phone started                                                                                                                                                                                                                       |
| **App lock is on, and locked** | What is already encrypted goes on; the rest waits (`docs/phone-lock-design.md`, in pull request 685). So App lock slows backup, on the iPhone a lot. Backup says "Waiting until you unlock HushOS", and App lock says so before it is turned on. Leaving a key outside the lock would undo what it is for     |
| Low battery, Low Power Mode    | Waits. The iPhone turns background refresh off by itself. Back up now still works                                                                                                                                                                                                                             |
| Wi-Fi lost, or mobile data off | Waits. "Waiting for Wi-Fi"                                                                                                                                                                                                                                                                                    |
| HushOS is full                 | Stops, says it once, and starts again by itself when there is room. Backup never deletes to make room. In a family it uses the shared pool, so one member's camera can fill everyone's space: the organizer's page shows the amount per member, as it does now                                                |
| The phone is nearly full       | Encrypted copies waiting to go are held to 500 MB. A larger video is encrypted and sent in pieces                                                                                                                                                                                                             |
| Sign-out                       | Stops, wipes the queue, the encrypted copies waiting, the list and the photo index. What is in HushOS stays                                                                                                                                                                                                   |
| A family key change            | Doesn't touch backup, which is in the person's own space                                                                                                                                                                                                                                                      |
| **Reinstall, or a new phone**  | Everything in HushOS survives. The setting, the permission and this phone's list don't. The person signs in and turns it on again. HushOS compares fingerprints, and then asks once: "1,204 photos on this phone aren't in HushOS. Some may be photos you deleted there." **Back up all** / **Only new ones** |

A new phone that already holds the old one's photos (Quick Start, iCloud) finds their fingerprints and sends only what is missing, into a folder of its own.

### 3.9 Families

- **Each member backs up to their own space.** Other members see nothing of it, organizer included, except the rounded amount used.
- **A family album is a choice, made photo by photo.** Select photos, press Add to album, choose one in the family's folders. A family has its own keys, so the photo is encrypted again and uploaded again, from the phone's own original where it is still there. It counts a second time in the pool, and the button says how much.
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
- **It should cost no space either.** Today a copy counts in full. Change: in one space, a stored file counts once however many entries point at it, and is given back when the last goes. This is quota code, so it comes with tests for copy, delete, Trash, purge and two at the same moment (decision 5).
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
- latitude and longitude, or none;
- picture or video, and a video's length;
- the file it belongs with (a Live Photo's video, a RAW's JPEG);
- the fingerprint from section 3.5;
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

- A phone or browser reads each photo's beginning, not the whole file, and writes the value. Where the details sit elsewhere (some HEIC, most videos) it reads that part, and gives up after a few MB.
- It runs on Wi-Fi, on a charging phone or with the web page open, a few hundred at a time. Search says "12,300 of 41,000 photos checked for places" until it is done.
- **A new, quiet kind of write:** it changes only sealed details and leaves the file's changed date alone, so Recent stays as it was.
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

- For many: "38 of 52 photos show where they were taken. 3 can't be cleaned." with the three listed and why.
- **Only the place** keeps date and camera. The editor already keeps a fixed list of details and leaves out the rest, so this uses it without the location.
- **Replace** makes the clean one and then deletes the original for good, after asking, as today. Without that, the place would stay in the file's earlier versions. For a backed-up photo the question adds: "The original is still on your phone." or "This is the only copy with its details."
- A replaced photo isn't sent again by backup, because this phone's list remembers sending it. After a reinstall that list is gone, the original on the phone matches nothing in HushOS, and it is among the photos HushOS asks about (section 3.8).
- **The name** is offered too. IMG_4021 says little; "Grandma's flat Lisbon.jpg" says a lot. Suggested: "Photo 1.jpg".

### 7.2 Without losing quality

Today cleaning encodes the picture again, except for some JPEGs on the web. Better: write a new file with the same picture data and only the parts needed to show it, on every client, in the core. `docs/editing-design.md` gives the rule to keep: **kept never means copied**. Camera files hide previews and private blocks, so it lists what may stay and never what must go. What it can't take apart is encoded again, as now. HEIC still becomes JPEG, and in Chrome and Firefox it still can't be cleaned; keeping HEIC needs its own look (E5).

### 7.3 Automatically, when sending

One setting, in Settings → Photos: **Clean photos you send: Links and copies / Never**. Recommended: on, for links and for copies sent to other apps.

- The sheet shows what will happen before it does: "Place and camera details are removed from 12 photos." with a switch for this time.
- A link to one photo or a few points at clean copies, as cleaned shares do now.
- **A link to a folder or album doesn't clean by itself.** The folder is live, and what is added later would go out as it is. The sheet says how many of its photos show a place and offers **Make a clean album**: a new folder of clean copies.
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

| Part     | It learns                                                                                                                                                                                                                                                                                              | It doesn't                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Backup   | When a phone sends, how many files and how large; from the pattern, that it is a camera backup; that two files sent together, one small and one larger, may be a Live Photo. How many files each year folder holds. A photo's upload time is close to when it was taken, once the first backup is done | Names, dates inside, places, albums, whether two are the same |
| Looking  | Which thumbnails are asked for, so roughly which photos are on screen, as today. Less than today on the web, which now keeps them                                                                                                                                                                      | What is in them                                               |
| Albums   | That a folder holds entries pointing at files stored elsewhere in the space                                                                                                                                                                                                                            | That it is an album, its name                                 |
| Places   | That details were added to a set of old files, so likely photos                                                                                                                                                                                                                                        | Any place, or which photos have one                           |
| Map      | That a browser fetched the map and names once. Phones: nothing                                                                                                                                                                                                                                         | Any area                                                      |
| Cleaning | That a new file or version was made, and an old one deleted                                                                                                                                                                                                                                            | That it was cleaning, or what was removed                     |

It can also refuse, delay or lose files; it can always do that. "Backed up" means the server said it has the file. Only Free up space proves it, by reading it back. A changed or swapped file fails to open and is never counted as good.

**Other members of a shared folder or family album** see each photo they can open with its date, place and camera, on their own map and in their own search. The file always held that; it is now easy to see. They don't see the library, the backup, other albums or a private photo's details. Someone who can edit can put the album's photos in the Trash. A former member keeps what they saved.

**A link visitor** sees the same for what the link opens. With Clean photos you send on, photos sent by link carry no place, date or camera, inside the file or in its sealed details. An older app's leftover value can't be opened (section 5.2).

**Someone holding the unlocked phone** sees a map of the person's life, which is new. App lock covers it.

**Apple and Google** see that HushOS has access to the library. Photos never pass through them because of us. Whoever makes the phone's keyboard or its map app is outside this.

## 10. The first release

**Backup on both phones, the timeline on all three, albums, and a family album.** That is what makes a family switch: photos leave the phone by themselves, everyone finds theirs again, and there is one place for the shared ones.

Places, the map and the new cleaning come right after, in one release: "find that photo from Lisbon" is what would make people prefer it, but nobody moves without backup. **Their sealed details have to be written from the very first backed-up photo**, or 50,000 photos would be read again a month later. Free up space comes last, once backup has run for months without a lost photo.

## 11. Order of the work

Web, iPhone and Android go in the same pull request unless the row says why not. Sizes are against what this project has shipped: **S** a settings row, **M** photo details in Info, **L** the image editor's first round.

| PR  | What                                                                                                                                                                                    | Size | Notes                                                                                                                                                                             |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Experiments E1 to E4, and Google's declaration on a closed test track                                                                                                                   | S    | No code to merge. **Before PR 4**, or it is built on guesses                                                                                                                      |
| 1   | The sealed `photo` value: core and web, written on every upload; originals and Live Photos from the iPhone's picker; video thumbnails on both phones                                    | L    | Cryptographic review. Useful alone: better uploads by hand                                                                                                                        |
| 2   | Server: begin and complete for up to 50 files in one request; part addresses for 12 hours and uploads for 72 for queued files; quiet detail writes; a stored file counts once per space | M    | Quota code, tests required. Clients use it from PR 4 and 5; the lower charge shows at once, and the pricing page gets a sentence on it                                            |
| 3   | Photos: index, timeline, thumbnail store with a limit                                                                                                                                   | L    | Works at once on what people uploaded by hand                                                                                                                                     |
| 4   | Backup: turn on, run, status, the seven-day notice                                                                                                                                      | L    | **The phones only; a browser can't read a camera roll.** The web shows each phone's folder and when it last received a photo. Store forms, privacy policy, security page, roadmap |
| 5   | Albums, and adding to a family album                                                                                                                                                    | M    | **First release ends here**                                                                                                                                                       |
| 6   | Places: table, search, older photos                                                                                                                                                     | L    |                                                                                                                                                                                   |
| 7   | The map, and Open in Maps' one-time sentence                                                                                                                                            | M    | One drawing plan in the core; SwiftUI, Compose and canvas each paint it                                                                                                           |
| 8   | Cleaning: the screen, only the place, many at once, no loss of quality, clean what you send                                                                                             | L    | Needs only PR 1 and, for its small map, 7. **Second release ends here**                                                                                                           |
| 9   | Free up space                                                                                                                                                                           | M    | The phones only. Alone in its release                                                                                                                                             |

PRs 1 and 2 can go side by side, as can 6 and 8's cleaning engine.

### Experiments first

- **E1, a real iPhone:** does Apple's Photos extension wake HushOS when a photo is taken, with iCloud Photos on, for long enough to encrypt one? If yes, backup gets much quicker. If no, nothing is lost.
- **E2, a real iPhone for a week:** how many photos a day get through with HushOS opened once a day, and with it never opened; how fast originals come down from iCloud. The words on the turn-on screen follow from this. Neither can be done in the Simulator. It is the same open question as decision 12 of `docs/phone-lock-design.md`.
- **E3, Google Play:** hand in the photo permission's declaration on a closed track, with a build that shows backup. **An app update with the permission is refused as a whole**, so it must not first be tried on a release that carries fixes. **If refused:** the person picks the Camera folder in Android's own folder picker, which needs no permission and lasts across restarts. Android 11 and later refuse a storage's top folder and Download; the Camera folder isn't on that list. Whether the place comes through whole that way has to be tried. Backup is then a folder at a time, but automatic.
- **E4, the oldest supported phones:** 50,000 made-up photos through the index and the grid.
- **E5:** rebuilding a HEIC without encoding it again.

### Tests that have to exist

- **Never deletes:** for every way a photo can leave the phone's list (deleted, permission cut, album off, library replaced), nothing in HushOS is removed.
- **Never twice:** same bytes from two phones, after a reinstall, after a hand upload; and never skipped for a file with the same size and other contents.
- **Originals:** the bytes that come back equal the phone's, for HEIC, RAW, both halves of a Live Photo and a motion photo; an edit never replaces the original.
- **The sealed value:** it doesn't open under another version's key, for another stored file or after any byte changes; its length is the same with and without a place; an older client's new version leaves nothing readable. Core and web on the same vectors.
- **Cleaning:** a canary place in every known block is gone from the file, the thumbnail and the sealed value; "only the place" keeps the date; an uncleanable file stops the send.
- **Quota:** copy, delete, Trash, purge, two at once; the last entry gives the space back exactly once.
- **Free up space:** one wrong byte, a missing Live video, a photo in Trash, or in a family folder only, each keeps it on the phone.
- **Nothing leaves:** opening the map and searching places make no request beyond our own server's fixed files.
- **Sign-out** leaves no index, thumbnails, list or waiting copies.

### What else changes with it

- Apple's privacy answers and Google's data-safety form (`docs/release/privacy-answers.md`, `docs/release/google.md`): the library is now read, still sealed before it leaves. The iPhone's permission sentence is new. The Play listing has to lead with photos, since the permission is granted for what the listing says the app is for.
- The privacy policy ("only when you choose photos to upload"), the security page (section 9 in plain words) and the roadmap, each with the PR that makes it true.
- Self-hosted servers: the map and names come from their own copy, and the longer upload times are a setting.

## 12. The riskiest part

**The iPhone's background, because it decides whether people believe us.** Everything else here is work; this isn't in our hands. If E2 shows that a phone whose owner never opens HushOS falls weeks behind, then "automatic" is too strong a word on the iPhone, and the page must say "Backs up when you open HushOS, and in the background when your iPhone allows it."

Second is Google's yes to the photo permission, with a real fallback. Third is Free up space: the one place a mistake loses a photo for good, which is why it is last and alone.

## 13. Decisions for the owner

1. **Say plainly that the iPhone backs up when it can, and faster when HushOS is open?** Recommended: yes. Any stronger promise would be broken within a week.
2. **Wi-Fi only, videos included, everything on the iPhone and only Camera on Android, unless changed?** Recommended: yes.
3. **Keep originals exactly as they are, with no smaller-size choice?** Recommended: yes. It uses more space, and it is what makes it a backup.
4. **A folder for each year?** Recommended: yes. Folders stay quick and sensible in Files. The server can count photos per folder, not read which year it is.
5. **Stop charging twice for a copy inside one's own space?** Recommended: yes. Without it, every album photo costs double. We sell a little less storage.
6. **Albums are folders?** Recommended: yes. Sharing and families then work from the first day.
7. **Backup always private, and a family album only by choosing photos?** Recommended: yes. Automatic family albums can come later, for one chosen album.
8. **Keep place and date sealed with each photo, so every device can search?** Recommended: yes. Our server can't read them. People you share a photo with can, as they can today by opening it.
9. **A plain map drawn on the device, with no streets, instead of Apple's or Google's?** Recommended: yes. It is less pretty, and nobody is told anything.
10. **Clean photos sent by link or to another app, unless turned off?** Recommended: yes, with the sheet always saying so. Not for sharing with people in HushOS.
11. **Leave Free up space for a later release?** Recommended: yes.
12. **First release: backup, timeline, albums, family album. Second: places, map, cleaning?** Recommended: yes. The other way round is quicker to ship and gives nobody a reason to switch.
13. **A real iPhone for a week, and Google's form now?** Recommended: yes to both. A spare iPhone is better than yours: the test needs a library that can be lost. PR 4 waits for this.
14. **What Free gets.** 2 GB fills after roughly 700 photos. Recommended: leave it, show the size before turning on, and offer Today. A larger Free plan is a business decision, not one for this document.

## 14. Screens to draw first

1. Turning on backup, with the size against the space left; and the version for "only some photos".
2. Backup's status: working, waiting for Wi-Fi, stopped, full.
3. Photos on a phone and in a browser: months, the year handle, the switch to a family.
4. Albums, and Add to album with a family album in the list.
5. The map with groups, and search results for "Goa 2024".
6. What this photo gives away, for one and for many.
7. The share sheet with cleaning on.
8. Free up space, last.

The first three decide whether it feels simpler than Proton's. The map needs a drawing before it is built: the recommendation rests on a plain map looking intended, not unfinished.

## 15. Documentation read

**Apple**

- [Uploading asset resources in the background](https://developer.apple.com/documentation/photokit/uploading-asset-resources-in-the-background), and the iOS 27.3 SDK's headers for it; [forum thread 822256](https://developer.apple.com/forums/thread/822256) on iCloud Photos
- [Downloading files in the background](https://developer.apple.com/documentation/foundation/downloading-files-in-the-background) and [background sessions](<https://developer.apple.com/documentation/foundation/urlsessionconfiguration/background(withidentifier:)>): delays, and what closing the app cancels
- [Long-running tasks](https://developer.apple.com/documentation/backgroundtasks/performing-long-running-tasks-on-ios-and-ipados)
- [Asset resources](https://developer.apple.com/documentation/photos/phassetresource) and [fetching from iCloud](https://developer.apple.com/documentation/photos/phassetresourcerequestoptions/isnetworkaccessallowed)
- [Deleting photos](https://support.apple.com/en-us/104967), [App Review 5.1.1](https://developer.apple.com/app-store/review/guidelines/), and Apple's privacy page for Maps

**Google**

- Play's [photo and video permissions policy](https://support.google.com/googleplay/android-developer/answer/14115180) and [its details](https://support.google.com/googleplay/android-developer/answer/16935362)
- [Work constraints](https://developer.android.com/reference/androidx/work/Constraints.Builder), [folder access](https://developer.android.com/training/data-storage/shared/documents-files), [motion photos](https://developer.android.com/media/platform/motion-photo-format); and the pages on partial access, media location, foreground service limits, user-started transfers and what the Maps SDK collects

**Maps and names**

- [GeoNames' downloads](https://download.geonames.org/export/dump/), [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/) and its [borders policy](https://www.naturalearthdata.com/about/disputed-boundaries-policy/), [Protomaps](https://docs.protomaps.com/), [OpenStreetMap's tile policy](https://operations.osmfoundation.org/policies/tiles/)

**Others:** Proton's [page on the iPhone's limits](https://proton.me/support/drive-ios-background-uploads) says what it tells its users; what its apps do beyond that wasn't tested.

**Not settled by any page read:** whether an app can tell that iCloud Photos is on; how much time Apple's extension gets; whether Google accepts backup as a reason; rules on drawing borders by country.
