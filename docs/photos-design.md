# Photos: backup, a timeline, places and cleaning

A design, with no code behind it yet. It covers six things on the web, the iPhone and Android:

- automatic photo backup from both phones;
- a Photos page: every photo by date, and albums;
- finding photos by place, on the device, offline;
- a map of where photos were taken;
- cleaning what a photo gives away;
- faces and object search, which are not in this round.

Asked for by the owner on 2026-12-22. It reverses "Photos tab and photo backup: not planned" in `docs/proposed.md`. Read against the code at `0e23a1387` and against Apple's, Google's and the map projects' own pages the same week (section 15). Corrected the same day after two reviews (section 16). **The owner then saw the drawings and approved them with changes**; section 17 lists what changed and why, and the sections below already say it. What no page confirmed is marked **unverified**. Figures marked **estimate** were worked out, not measured.

## 1. The short answers

- **Can an iPhone back up photos by itself?** Yes, but not promptly, and never as reliably as iCloud. Apple gives apps short, unpredictable runs in the background. Its new backup extension sends each original to a server exactly as it is, unencrypted, so we can't use it that way. What we can promise: **"HushOS backs up when your iPhone allows it, most often while it charges on Wi-Fi. Opening HushOS speeds it up."**
- **Android?** Yes, usually soon after a photo is taken on Wi-Fi. Reading the whole photo library needs Google's approval, which can take several weeks and holds up every other update meanwhile. The person can pick the Camera folder instead, which needs no approval, and the first release should start there if a test shows it gives the untouched file.
- **Will it send photos twice, or delete a backup?** Deleting a photo on the phone never touches the backup. Repeats are found on the phone, by comparing contents inside sealed details. One narrow case can still send a photo twice (section 3.5); the Photos page then shows it once.
- **Can HushOS remove photos from the phone to make room?** Later, on Android only, under one rule (section 3.7). Not on the iPhone: an app can't tell there whether it would delete a photo for other people too.
- **Where do backed-up photos go?** Into any folder the person picks: their own, however deep, or a family's. Phones can share one. If others can open it, HushOS says who. It asks again before anyone else sees new photos, except people who join the family it goes to: that gets a notice (section 3.3).
- **Can photos be shared without their details?** Yes, one photo, many, or an album. The people get a clean copy, which takes space, and HushOS never claims to have cleaned what it can't (section 7.3).
- **What are albums?** Folders. No new kind of thing.
- **Does search by place or the map send a location anywhere?** No. Names come from a table on the device, and the map is drawn from a file on the device. A location leaves only when someone presses Open in Maps.
- **What new does the server learn?** No place, date, album name or camera. It does learn how many photos sit in each folder, and when a phone backs up. Section 9 lists it all.
- **The weakest points:** the first backup on an iPhone takes days and needs the app open for much of it; Free's 2 GB holds roughly 700 photos (estimate, 3 MB each); our map is far plainer than Google's or Apple's.

## 2. What exists today, and what is in the way

| What                                                                                  | Where                                                                    | Why it matters                                                                                         |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Neither phone makes a thumbnail for a video                                           | `Thumbnails.swift`, `Vault.kt` `makeThumbnail`                           | A timeline would have holes                                                                            |
| Phones keep every sealed thumbnail with no limit; the web keeps none past the session | `apps/web/src/lib/viewers/thumbnails.ts`                                 | 50,000 at the 64 KiB limit is 3.2 GB on a phone; the web would fetch the same ones again on each visit |
| Photo details are read from the file each time Info opens                             | `crates/hushos-core/src/tools/photo_info.rs`, `lib/images/photo-info.ts` | Search and the map can't download 50,000 photos to learn where they were taken                         |
| An upload's part addresses last 1 hour and an upload 24 hours                         | `PART_URL_TTL_SECONDS`, `UPLOAD_TTL_HOURS`                               | An iPhone may send tonight what was encrypted this morning                                             |
| At least three requests per file                                                      | begin, send, complete                                                    | 150,000 for a first backup                                                                             |
| Changing a file's sealed details counts as changing the file                          | `renameNode` sets `updatedAt`; Recent sorts by it                        | Adding places to old photos would fill Recent with them                                                |
| A copy costs its full size, though no bytes are stored again                          | `docs/drive-design.md`, Copy within a workspace                          | An album would charge for every photo a second time                                                    |
| Replaced versions are kept for 30 days                                                | `drive.purge`                                                            | An edited photo must not be saved over its original, or the original is lost after a month             |
| Attributes are carried unchanged onto a new version                                   | `apps/web/src/lib/drive/transfers.ts` 1641, 2695, and both phones        | A place written there would survive cleaning (section 5.2 answers it)                                  |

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
- **A quiet backup must not look like a working one.** Backup shows "Last backed up" and how many are waiting. If seven days pass with no finished run, the phone itself shows "Photos haven't been backed up for a week. Open HushOS." It is set on the phone as backup is turned on and after each run that got to its end, and moved forward by the next, so it needs neither the background nor our server. A run that waits for Wi-Fi, power or an answer moves nothing.
- Never write "instantly", "in real time" or "always" about the iPhone, on any page. Proton tells its own users the same: background time of roughly 30 seconds to 4 minutes, and to open the app for the fastest backup.
- **What starts a pass on the iPhone** (`BackupPasses`, while HushOS is unlocked): it opens or comes back to the screen; the photo library changes, ten seconds after the first change; the network, Wi-Fi or enough battery is back; the charger, where something waits for it (the monthly reading of a picked folder, the rest of the month's question, a file that broke off too often); another choice or folder; and iOS, once it has sent what it had. Then the next photos are encrypted and handed over before iOS is told that HushOS is through, within the half minute it gives. What a pass leaves is tried again after 5 seconds, 30 seconds, 2 minutes, and then every 10 minutes while HushOS runs.
- Not built yet: the continued task and the processing task above. An iPhone whose HushOS was closed for good, or that iOS has nothing left to send for, goes on when it is opened.

**Android.** WorkManager wakes HushOS when the photo library changes and runs under the conditions chosen (Wi-Fi, battery not low, room on the phone).

- "Back up now" and the first backup use a user-started transfer job on Android 14 and later. It must be started with the app on screen, and isn't held to the background quotas.
- Earlier versions use the foreground service we have. Android 15 and later limit that kind to six hours in 24.
- The hourly look and the one at once are ordinary jobs so far (`PhotoBackup.kt`): Android stops each after about ten minutes, and the next goes on. The longer kinds above are still to come.
- Some makers stop background apps harder than Android does. The same seven-day notice covers it.

**The first backup.** 50,000 photos at 3 MB are 150 GB: about 17 hours at a steady 20 Mbit/s (estimate), so several evenings in practice. The newest go first, so what matters most is safe on the first evening.

### 3.2 Turning it on

Neither phone lets an app count photos or list albums before it is allowed to see them. So it takes three steps:

1. **What it does,** with one button, Continue. Nothing is counted yet, and nothing is asked before the person knows why.
2. **The phone's own question:** access to all photos on the iPhone; on Android the Camera folder, or the photo permission once Google has approved it.
3. **The choices, with the real size,** below. **Allowing access starts nothing.** Backup begins at Turn on, and leaving here leaves it off.

_Written on both phones 2026-12-26 and still closed: nothing in the apps leads to it. As built:_

- The folder the person's other phones use is suggested first, else Photos in My files. That one is made only at Turn on.
- Who can open the folder is read again if it couldn't be read before Turn on. If it can't be read then either, backup stays off.
- **The question about older photos** comes only where the account has backed up before, or when another folder is chosen. On the first phone of an account they simply go up.
- "Only new ones" and Today are remembered as a list of the photos that were on the phone then, by their ids. If the phone loses the key of that list, it can't tell any more which those were, and they are treated as new.
- **That list goes with the folder it was said for.** It is written with "this folder is next" before the server is asked, so it still holds where no answer came and the choice went through all the same. If another device moves the folder, the list goes along, once also that of a choice nobody heard the end of. A choice on its way keeps its own list until its answer is in, whatever else happens: nothing but the next choice takes it away. So a choice that was cut off, as the app ended, leaves both on the phone: the old folder with its list, by which photos go on, and the new one's. If the record turns out to name the new folder, its list holds from then on. "Leave it out" then wins over "ask me", and Photos in Settings goes on saying how many older photos aren't in HushOS. A pass that read the record before the person chose reads it again, twice at most, and then leaves it to the next one.
- A phone turned off without a connection takes itself out of the record as soon as it has one.
- **Off is the last word.** A folder that was chosen before, and whose answer comes only after backup was turned off or the session ended, turns nothing on again: the choice is dropped, and the phone takes itself out of the record.

> **Back up photos**
>
> New photos and videos on this phone are saved to HushOS, encrypted.
>
> Where: **Photos** · Only you can see them
> What to back up: **Everything** (iPhone) / **Camera** (Android)
> Start from: **All photos** / Today
> Videos: **On**
> Use mobile data: **Off**
>
> 41,210 photos and videos, about 130 GB. You have 712 GB left.
>
> **Turn on**

- **Where** says who can see the photos, always: "Only you can see them", or for a family's folder "Everyone in Lindqvist family, now or later, will see new photos, with location and time." Section 3.3 has the rest.
- **The size against the space left is shown before turning it on.** If it doesn't fit, the screen says so and offers Today, or a larger plan where one is sold. Finding out after 700 photos would be the worst first impression we could give.
- iOS 27 gives each file's size directly. On iOS 26 the total is an estimate, 3 MB for a photo and 60 MB for a video, and says "about". Android does the same where a folder doesn't say how large its files are.
- **What to back up** lists the phone's albums or folders. On the iPhone, Everything leaves out Hidden. On Android it is the Camera folder the person picked, with **Add a folder** for more. With the photo permission the phone's other folders are listed too, off.

**Permission for only some photos.** Automatic backup can't work with it: Apple shows us only the chosen photos, and Android's grant is temporary. HushOS accepts the choice, backs up those, and says "HushOS can see only the photos you chose. New photos won't be backed up." with **Allow all photos**. Uploading by hand goes on working with no permission at all, as both stores require.

### 3.3 Where the photos go

**Any folder the person picks, then a folder per year inside it.** If they pick nothing: My files → Photos → 2026.

- **Which folders:** any of theirs, however deep, a family folder they can add to, or a folder someone else shared with them that they can add to. That last one is on the other person's storage, and they can end the share at any time. A folder they may only look at is greyed, with "View only".
- They are ordinary files and folders. They show in Files, on the web, in Finder on the Mac, and in an export. Nobody is locked into the Photos page.
- **Why years:** one folder of 50,000 is slow everywhere. The Mac took about 1.8 seconds to list 500 items. The cost is that the server, which can't read the folder's name, sees how many files each holds (decision 4). The year is the year taken, by the photo's own clock; with no date in the file, the date the phone's library gives.
- **Phones that use one folder share its year folders.** There is no folder per phone. A phone keeps to the year folder it knows by id, or else finds one named "2026" after bringing its tree up to date. Two phones may both make one in the same minute. Both then stay, both are backup, and new photos go to the one with the lower id.

**Kept by the folder's id.** Renaming the folder, or moving it inside My files or inside the same family folder, changes nothing for backup.

Moving it **between My files and a family folder** is different: these have separate keys, so each file is encrypted and sent again, and the folder gets a new id. The app that makes the move writes the new place down for the person's other devices, and backup follows. The Move dialog says how much has to be sent again, and who will see them: "Everyone in Lindqvist family will see its photos, and new ones." It asks again who can open the folder as Move is pressed: with somebody new there, it names them and waits for another press. _Built on the web, with the record's `moved` change, written once every file landed and the old folder went to the Trash; also when nobody could be named, and then the phone asks. A move that fails partway, or whose tab was closed before the end, leaves the old folder and the record as they were (`removeWhenMoved` works in its own tab only), so the phone goes on backing up to the old one. Dragging a folder into another asks nothing in the browser, so the phone does._

**Each phone picks its own folder.** What each picked is kept in one sealed record for the person's own devices: a new kind, `backup`, of the sealed workspace documents Drive already has (`docs/drive-design.md`), in My files. It holds, per device, its name, its folder or folders, and who the person has agreed may see them. Nobody else can open it, the family included. The change feed doesn't carry it, so a phone reads it at the start of each run and before it asks anything. A device's entry goes when backup is turned off there, on sign-out, and when the device is removed. A new phone starts with the folder the others use: "Photos", with "Also used by Maya's Pixel" under it. If they use several, it starts with the one used last.

**Phone albums to folders of their own.** In What to back up, pressing an album opens the folder picker, with "Same as the rest" first. One folder for everything stays the simple case, and nobody has to open this. The rules:

| A photo                                                                 | Goes to                                                                                        |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| in no album with its own folder                                         | the main folder                                                                                |
| in an album with its own folder                                         | that folder, instead of the main one                                                           |
| in an album whose folder others can open, while the main one is private | both, so there is always one that nobody else can delete. It counts twice, and says so (below) |
| in two albums with private folders of their own                         | the first of them in the list. Once is enough                                                  |
| in two albums whose folders others can open                             | both. Each is there for its people                                                             |

- A photo put into such an album later is sent to that album's folder then, if others can open that folder. If it is private and the photo already is in a private folder, nothing is sent.
- **When one photo counts twice,** the picker says it: "Also kept in Photos. Counts twice.", and the album's row in the list says "To Birthdays and Photos". The Photos page shows the photo once, and Info names both folders.
- **Backup only ever adds.** Taking a photo out of an album, or choosing another folder, moves and removes nothing in HushOS. So a screenshot that already went to a family's folder stays there when Screenshots get a folder of their own later.
- On Android, until it has the photo permission, the "albums" are the phone folders the person picks, and no photo is in two of them.

#### A folder others can open

**Allowed, and backup goes on.** Sharing a folder, or making a link to it, opens everything below it and whatever is added later (`accessFor` and `authorizeLink` in `packages/db/src/drive.ts` look at every folder above a file). So the person is told who will see new photos, at the moment they decide it:

- **Choosing such a folder for backup:** "Sam will see new photos, with location and time." / "Anyone with the link will see new photos, with location and time." / "Everyone in Lindqvist family, now or later, will see new photos, with location and time."
- **Sharing or linking a folder that backup goes to,** or a folder above it, or moving it into a shared one: "Maya's iPhone backs up here. Sam will see new photos too."
- Settings, Photos shows who can see new photos for as long as others can.

Each yes is written into the sealed `backup` record: the people, the links, and the family. That record is what the phone goes by. _The server takes the new kind since 2026-12-22 (`PERSONAL_DOCUMENT_KINDS`), in someone's own drive only: a family folder refuses it, as every key change there would have to carry it. What is inside, and what an app makes of a record it can't read, is in `crates/hushos-core/fixtures/backup-record-cases.md`; both twins read it (`packages/crypto/src/drive/backup-record.ts`, `drive/backup_record.rs`). The web's share, move and leave dialogs read it, and write the yes for a new share or link, or for where a folder was moved (`packages/drive/src/backup.ts`); it says nothing until a phone has started one, and none does yet: the phones' side is built (`Vault+Backup.swift`, `Backup.kt`), and nothing calls it before backup itself. A server from before refuses the write, and backup into a folder others can open then waits._

**Choosing a family folder is a yes to the family, not to a list of its members.** Families gain people on purpose, by a manager's signed act, so someone new doesn't stop backup. The person gets one notice, on the phone and in Settings, Photos until they close it, titled with the folder's name:

> **Nora can now see Summer**
> New in Lindqvist family.
> **Choose another folder**

- The phone finds the new name by comparing the family's signed member list with the one it last told the person about. Several at once are named in one notice.
- It comes after the fact. Nora can open the old photos from the moment she is in, and a few new ones may land before the phone wakes. That is what "now or later" on the choices screen is for.

**The one rule for everyone else: if somebody can open the folder whom the person hasn't said yes to, new photos wait and the person decides.**

> **More people can see Summer**
> Erik shared it with Sam. New photos are waiting.
> **Keep backing up here** · **Choose another folder**

- For a link: "Anyone with the link can see new photos." For several people, two by name, then "Sam and 3 others"; Settings, Photos has them all. Where it isn't known who did it: "Someone shared it."
- It covers what others do: a share with somebody outside the family, a link to the folder or to one above it, a move of the folder to where more people can open it.
- It also covers **the person's own older app**, which shares without saying that backup goes there. This is why the rule doesn't ask "was it somebody else?". It asks whether there was a yes. A share made in an up-to-date app has one, so normally it never asks. (If that app ends before it has noted the share, the phone asks once.) The phone needn't believe the server about who did it.
- **A phone that has just met the record asks once,** whatever the record says: a new phone, one that signed in again, or one whose record was started again elsewhere. It can't tell yet whether the server showed it an old version, with a yes that was taken back since. It is one question for all its folders that others can open, and names everyone who can. Folders only the person can open go on at once.
- "Erik" can be named for a share or a link in a family folder, since its maker signs a record. Otherwise the card names only who was added.
- **People are named by their e-mail address,** contacts too. A contact's name is the one they gave themselves: it could be another's name or address, and this is where the person says yes to them.
- **A press answers what was on the screen.** If the folder or who can open it has changed since it was drawn, nothing is saved: "Who can see this folder has just changed. Check it and try again."
- Only that folder waits. Albums that go elsewhere go on. The phone shows a notification once for each question: "New photos are waiting. Backup needs your answer." It names no folder and no person, since anyone may read it on a locked phone. With HushOS on the screen, or notices off, none is shown, and a later pass shows it if the question still stands. Someone else who can see the folder makes it another question.
- **On a computer,** that phone's row under the cloud in Photos says "New photos are waiting". The browser needs no word from the phone: it reads the sealed record and compares it with who can open the folder now, and whether the folder is still there. It can't know about Wi-Fi, battery or a full phone, and says nothing of them.
- Fewer people, another role, a new end date for a link or someone new in the family never asks.
- **The phone doesn't take the server's list alone.** It adds whoever the account's own sealed sharing list names on that folder or above it. Someone only that list has (they left the share themselves, or the server leaves them out) has no share a yes could name, so the phone keeps that answer to itself. It asks again after any yes was taken back, on another record, or when they are given the folder anew.
- **What it doesn't do:** the new people can already open the photos that are there. The rule protects the ones to come.

**How the phone learns of it, and how the gap is closed.** A share or a link moves the folder's change number, so a phone that is awake sees it at its next sync. A sleeping iPhone may have 200 encrypted photos on their way. So the last word is the server's, in the same transaction that would make a photo visible:

1. Each backup upload names the set the person said yes to: a digest over the ids of the people and links that may open the folder it lands in. **A family is one entry, by its own id,** however many are in it.
2. The server works out the same from its own rows, for that folder and every one above it, when the upload begins **and again when it finishes**. If they differ, it publishes nothing and answers `audience-changed`. Sharing, linking and moving all take the folder's lock, as finishing an upload does (`nextChangeSeq`), so none can slip in between.
3. The refused upload is kept, not thrown away. The phone reads who can open the folder. Nobody new: it finishes with the smaller set. Somebody new: it reads the sealed record again, since another of the person's devices may just have written a yes, and then asks.
4. "Keep backing up here" finishes what was refused, with nothing sent twice. "Choose another folder" drops it and encrypts those photos for the new one.

_Built on the server 2026-12-22 (`audienceAt` and `settleCompletion` in `packages/db/src/drive.ts`; `docs/drive-design.md`, "Batches, and who may open the folder")._ What it settled:

- **Only the batch routes ask,** so a phone never sends a backup through the single ones, not even when a server doesn't know the batches yet. It waits and says that the server needs an update.
- **For the person's own files and a family's folders.** Someone who adds to another person's folder through a share isn't told who else can open it, not even by a yes or a no. Backing up into such a folder needs a rule of its own before it can be offered.
- A refused upload is kept for three days, and up to 10 GiB for one person. Past that the oldest go first, and are sent again from the phone.
- It is kept as well while the folder is in the Trash, and while a manager has paused the person.
- **All of it takes up space meanwhile,** in the storage of the folder it goes to. A paused person's kept uploads count against the family until their three days are over. An upload that was begun and never sent holds its place for 60 hours, where a single one holds it for 24. A large video that goes in several pieces holds it until 60 hours after the phone last asked where the next piece goes, and never longer than 7 days.

**What the family's entry holds through:**

- **A key change.** The family's id stays the same when its keys, its members or its managers change, so the yes stands. The waiting photos need new keys, not a new yes (section 3.9).
- **Someone who leaves or is removed** is no longer in the family. If the folder is then shared with them from outside, that is a new person, and new photos wait.
- **Another family is another id, so it needs a new yes.** Its folders are separate spaces, and a folder can only get there by being sent again (above). Whoever makes the move in an up-to-date app is asked in the Move dialog, and that is the yes. Otherwise the old folder is gone and the phone asks. The same goes for a family that ended and was started again.

A phone that shares its own backup folder writes the yes before it makes the share, since it would otherwise ask itself. If the share then fails, the yes is taken back. A browser sends no photos, so it writes the yes once, right after the share or link was made, with its id: nothing is left behind when the share fails, and when the yes can't be saved the phone asks. Before a move it names everyone who can open the new place: whoever the server answers for that folder and each one above it, and whoever the device's own sealed list has there too, which the server can't shorten (`packages/drive/src/openers.ts`). Somebody only the device's list has gets no yes. If the two don't settle it, the dialog says nothing and the phone asks. A yes also goes when a share it was seen to cover ends. Otherwise a family member could share with the same person again next year, and nobody would be asked.

**What this trusts the server for:** the timing. It could keep a new share from the phone, skip the check, serve an older record with a yes that was taken back, or hold back the family's newest member list, so the notice comes late. It can't add anyone to the family or open the folder for them by itself, since that needs a manager's signature or the folder's key from a device that has it. Whoever has that key could pass on the photos anyway.

**A file with people of its own never gets an automatic new version,** as no file does (section 3.4). Someone may share one "(edited)" photo directly. A yes for the folder isn't a yes for that. The next edit goes up as a new file, "IMG_4021 (edited 2).HEIC", without those people.

#### The folder is gone

| What happened                                                                                                                                           | What the phone says                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| It, or a folder above it, is in the Trash                                                                                                               | "Your backup folder is in the Trash. New photos are waiting." **Put it back** / **Choose another folder**               |
| It was deleted for good, or the person can't open it or add to it any more: the family folder was deleted, they left, were removed or may only look now | "Your backup folder is gone. New photos are waiting." **Choose another folder**                                         |
| No answer from the server                                                                                                                               | Not gone. It waits and tries again                                                                                      |
| The family, or who can open the folder, couldn't be checked                                                                                             | "HushOS couldn't check who can open this folder. New photos wait until it can." No red and no button; it goes by itself |
| Another manager paused this person's changes in the family                                                                                              | It waits. "Another manager paused your changes in this family for now.", as elsewhere                                   |

**HushOS never picks another folder by itself,** and never makes a new Photos folder in place of the lost one. The server already refuses to finish an upload into a folder that is in the Trash, deleted or no longer theirs, so nothing lands there meanwhile.

After choosing another folder, photos whose only copy was in the lost one count as not backed up. HushOS asks once: "1,204 photos on this phone aren't in HushOS." **Back up all** / **Only new ones**.

### 3.4 Originals, whole

What goes up is the file the phone holds, byte for byte: HEIC stays HEIC, RAW stays RAW, the name stays IMG_4021.HEIC. Nothing is converted or shrunk.

- **Live Photos (iPhone)** are two files, a picture and a video. Both go up, each sealed details naming the other, and the Photos page shows one.
    - **Upload photos on the iPhone does this (step 1b).** Both files get one name (`IMG_4021.HEIC`, `IMG_4021.mov`) and one answer to "already here", and go live together: the picture first, once its video is on the server too. While something can still work out (no network, full storage, signed out) both wait. A video that can never be sent (it can't be read, or is over the server's size limit) doesn't keep its picture out: the picture goes alone, and a notice counts it ("1 Live Photo was added without its video."). A video that couldn't be fetched when it was picked (no connection, iCloud) is not such a one: then the photo isn't added at all, and the person is told, so that adding it again brings it whole. The same where the picture has no place and the video names one, because then the place was taken out on the way (Options, in the picker) and the video would bring it back.
    - **Backup sends both or neither** (`BackupRun.swift`). If one half can't be read, has changed, may not go or is given up, both wait and are tried again together. The picture becomes a file first, once every byte of both is at the server, and the video right after. The server doesn't join the two: if it refuses the video in that moment, the picture is there without it until the next run. "1 Live Photo was added without its video." is only for one of which Photos itself holds no video. The phone counts them for each folder as they land, and the screen goes on saying how many. If one half is in HushOS already and only the other has changed, the changed one goes alone, but only where the server says plainly that the first is there. Right before every request that makes a file of a video, also a repeated one, the phone asks whether its picture is there. If the picture was deleted or lost meanwhile, the video is let go of, and the next look decides about both. **A video whose picture has one in HushOS already goes up as an item of its own,** as after an edit of only the video, with a number of its own: Photos then shows the edited video beside the Live Photo, not in it.
    - **A picture that names no place, beside a video that does,** isn't sent without asking: someone may have taken the place out of the picture and not known of the video's. It is remembered, so its files aren't read again at each run, and Backup says it: "1 Live Photo is waiting: its video says where it was taken, its picture doesn't." **Back up anyway** sends both as they are. If the video can't be read for a place: "1 Live Photo is waiting: HushOS can't tell whether its video says where it was taken." The yes is for that picture and that video, as they were when the person was told of them, also for a picture HushOS has already; if either changes, HushOS asks again.
    - **One half HushOS has already isn't sent again.** The other goes by itself, with the number of the first if that one has one in the same folder. If it has none, as a picture uploaded from a computer, the Photos page shows both. A half the person deleted in HushOS isn't sent again either: its video then stays behind, and an edited picture goes alone.
    - **Save to HushOS doesn't.** Photos' share sheet hands over the picture of a Live Photo without its video, and a video converted to H.264. HushOS keeps the picture's HEIC where Photos offers it, as edited there. So nothing we write may promise originals for the share sheet; Upload photos and backup keep them.
- **Motion photos (Android)** are one file already.
- **RAW with JPEG** is two files, shown as one the same way.
- **Edited photos.** The original goes up, and the edited picture beside it as "IMG_4021 (edited).HEIC". Each later edit goes up as a photo of its own too, "IMG_4021 (edited 2).HEIC". A Live Photo's edited picture and video get one name, and no other file in the folder has it, whatever its ending. **Backup never writes over, moves or deletes anything that is in HushOS** (decided by the owner, 2026-12-23): a replaced version is deleted after 30 days, and no phone can always tell that nobody needs it. The price is space: a photo edited five times is six files. Android edits a file in place: when the bytes of a photo already backed up change, the changed one goes up as an "(edited)" file. **The same picture is never sent a second time.** A favourite changes the phone's mark and not the bytes. An edit that is undone, or that another phone sent already, has bytes HushOS holds, and is found there by its fingerprint (section 3.5).
- **What isn't kept:** the steps of an edit. In Apple's Photos, Revert works on the phone, not on what comes back from HushOS.
- **Photos that are only in iCloud** ("Optimise iPhone Storage"). HushOS asks Photos for each, which downloads it. One at a time, only under the chosen network, and the sealed copy leaves the phone as soon as it is sent. This may be the slowest part of a first backup. How fast Apple gives them out is **unverified** (E2).
- **iCloud Shared Library:** two family members can both back up the same photo, each to their own space, counted twice. The two copies are sealed with different keys, so nothing can merge them, and we don't try. If both back up to the same family folder, the second is recognised and not sent.
- **Android hides a photo's place** from an app without a separate permission. Backup asks for it in the same question, and reads the untouched original (`setRequireOriginal`, which fails rather than hand over an altered file). Android can also hand an app a converted video instead of the one stored; backup asks for the stored one. Without the permission, the file is backed up with the place blanked, and Backup says "Your phone is hiding where photos were taken." with a way to allow it. **A photo sent without its place stays without it** (decided by the owner, 2026-12-23): when the place is allowed later, new photos go up with theirs, and nothing is sent again. The phone's list marks each photo that was read with its place blanked. Once places are shown, each of those is read once more on the phone, so that the list knows the photo's bytes as they read now. Otherwise the next favourite would look like an edit. That works only where the library's own change mark says that the photo wasn't changed since. If it was changed before the phone could read it again, nobody can tell an edit from the place, so it goes up beside, at worst one copy too many. **The other way round,** a photo sent whole and hidden since reads as other bytes whatever happened to it. One that had no place reads the same, and may have been given one since. If it is surely unedited, nothing is sent. If not, an edit can't be told from a new favourite: it waits until places are shown, and is counted as not backed up beside "Your phone is hiding where photos were taken." Sending it would add a blanked copy for every favourite, and for the whole library at once when Android's marks start over. The original is in HushOS already.

### 3.5 Never twice, without telling the server

Each file's sealed details hold a fingerprint of its whole contents (SHA-256; section 5.2). The phone compares it with its own photos. The server never sees it, and two identical photos look unrelated to it. **Only a fingerprint this account sealed itself counts** (section 5.2): anyone who can edit a file can write any fingerprint into its details, and a planted one would leave a photo without a backup.

1. **This phone's list** of what it sent answers most cases without reading a file. **The library's id alone is not enough:** an edited photo keeps its id. The list holds the id, the library's change mark from before the file was read (`GENERATION_MODIFIED` on Android, the date the photo was last modified on the iPhone) and the fingerprint. The fingerprint is kept only as a code under a random key made on this phone, which its Keychain or Keystore holds: the list alone can't tell anyone whether the phone once had a given file. The list and that key go at sign-out, and the key is made only for the account that is signed in. If only the key is lost, everything is read again and matched as in point 2. A lost photo that was edited since is then no longer said to be missing: without the key nobody could tell that its bytes are back. When the mark has moved, the file is read and compared again; a new favourite changes the mark and not the picture, so nothing is sent. Other bytes are an edit and go up beside what was sent, unless HushOS has them already (point 2): another phone of the same library may have sent the edit, or it was undone. A folder picked in Android's folder picker has no such mark, only a size and a date, and Android allows both to be missing. If either is missing or has moved, the file is read again. **An edit can also keep both**, so once a month, while charging, every photo in the folder is read and compared again. Until then such an edit isn't noticed. Two picked folders share one list, so a photo's id there is its whole path in the picker, never its name within the folder. With the photo permission this gap closes. When the mark can't be trusted, because Android's library version changed or Apple's change history has expired, every photo is compared again. When Android's library starts over, its marks begin again too, so the phone first takes the old ones off its whole list in one step: one that came up a second time would pass an edit for the photo that was sent. **If a photo changes while it is read,** nothing is decided from that reading, which may hold half of each. The list drops its mark, so the next look reads it again even if the mark is then the old one. That is written at once, whatever else is missing, as when there is no connection. A list that can't be written ends the run: nothing goes up that the list wouldn't know.
2. **Another phone, or this one after a reinstall:** it brings the tree up to date first, at every look, then compares fingerprints. A family's folder has a tree of its own, which is read once the family was checked. Without a whole tree as it is now, the photo waits. Whole means: brought up to date in this look, by keys this very process has open, with nothing missing that reading the feed from its beginning once would bring. **A file that doesn't open on this phone, or lies in a folder HushOS never named to it, may be the very photo.** It holds up only photos it could be by its stored length, and in a folder others can open only if this person put it there. Such a photo isn't sent, and that can last, so Backup says it. It ends when the file opens or is deleted for good, or when the person says **Back up anyway** below that sentence. That is a yes to the photos that were counted right then, with the bytes they had: one that was edited or came later is asked about anew. The phone remembers it until the photo is in HushOS. The same holds if the phone stopped after a photo was sent and before its list had it. A photo the library has twice goes up once.
3. **No fingerprint yet**, as with files uploaded before this existed, or over 64 MiB before PR 2, or an upload that was resumed, even after their place has been read (section 5.3). Their exact size is sealed with each file and known to the device. A photo of the same size is compared by reading the file from HushOS once, and its fingerprint is then kept beside this phone's list, the same way. **The phone keeps the fingerprint of what it sent, or found there, as well,** so its own files aren't fetched back after the account's key was replaced. Such an entry is for one version of the file: one that was changed since, on any device, has another version and is compared again. The bytes are compared as they arrive and never written to the phone's storage. One in the Trash is compared too, or a photo the person deleted would come back. If reading fails, the photo waits. It is another photo only if a piece came whole and doesn't open, if its bytes are others, or if HushOS says it has none. A file that is broken so is kept beside the list as well, by its version, or it would be fetched at every look and those behind it never. **These readings follow the rule for uploads:** only on the network that was chosen, and not on a low battery. They run a few at a time (64 MiB in one look, or one larger file), photos just taken before older ones, and each result is kept at once, so a stopped comparison goes on with the next file. **A file that broke off halfway starts from its beginning,** for how far its hash got can't be kept. So a long video on a Wi-Fi that comes and goes could be downloaded again and again and never be finished. The phone counts the tries of each file, and one that broke off three times waits for a night on power. Until then such a photo counts neither as backed up nor as waiting to upload: Backup says "Checking older photos" and how many are done. _The rule (`backup_held`) and the readings are built. Nothing asks them yet: that comes with the PR that runs backup._
4. **A copy that isn't the same file** is not a duplicate. The iPhone's picker may have converted it, and Android's picker may have blanked the place. The original goes up, and the older upload stays. We don't guess, and we never delete one.

**A match only counts if the copy is really there.** A fingerprint in the tree proves that HushOS had the file once. The nightly check can find a stored file missing and mark it so (`recordObjectAudit`), and that mark doesn't reach the phones' copy of the tree. So before a photo is skipped because of a match (2 and 3), the server is asked about that very copy, many at a time:

- It must be the current version, complete, and its stored file not missing.
- It must not be in the Trash, and it must be in the right place:
    - **For a folder only the person can open,** any copy in My files that nobody else can open. So two phones with two private folders keep a photo once, in the folder of whichever sent it first; the Photos page shows it either way. A copy in a family folder, an album others can open or a folder shared for backup doesn't count, since others may delete it, or may stop sharing it.
    - **For a folder others can open,** only a copy in that same folder. The photo is there for its people, and one kept elsewhere is no use to them. If someone else put the same photo there, this person's goes up too: only copies they put there themselves count, whether known by a fingerprint or by reading the file.
- _Built on the server 2026-12-22 (`checkCopies` in `packages/db/src/drive.ts`), up to 200 files at a time._ The phone asks about each file once and splits what is more. The phone names each file and the version it knows, and the folder if others can open it. For each it hears two things:
    - what became of it: there, missing, set aside, another version now, in the Trash, or gone. Missing is a stored file that is lost, or a version no key opens. Set aside is a file, or a folder above it, that a key change found nothing opens;
    - whether it is in the right place, by the two rules above. A share or a link counts until it is ended or past its end date, also one waiting to be sealed again after a key change. If the folder a member names isn't here, that simply means "not in the right place".
- **In a folder someone else shared,** the phone names that folder and hears only about what is in it. Anything else answers "gone", as if it had never been. It takes a share that lets the person add files; others are refused.
- If the answer is no, or there is no answer, the photo isn't skipped. It waits or goes up. A photo the person deleted in HushOS is the one exception (section 3.6). It counts last: with one copy in the Trash and another lost, the photo goes up, since only the second was thrown away. In a folder others can open nobody knows who threw it away, so it isn't sent again and is said to be no longer backed up at once.
- **Photos on this phone's list (1) are asked about once a month,** 200 at a time: the first at the start of a run, and the rest at its end while the phone charges and no new photo has come. One that can't be decided is asked about once in a run. If one is missing and the phone still has the photo, it goes up again. The list keeps saying that it is missing until the same bytes are back in HushOS, also when the photo was edited meanwhile: sent from this phone, or found there at a look, from another phone or out of the Trash. One the phone can't decide about stays due and holds up none of those behind it. If the tree has another version than was asked about, it is asked again first. Whether it is still in its folder the phone sees in its own tree, brought up to date for it: the server's "in the right place" is about who can open it, which a link changes too. One that was moved out and is missing isn't put back; it shows as not backed up. One that was moved out and is there counts as backed up: the server says so only to somebody who can still open it. That repairs a loss nobody had noticed. Only "missing" counts here:
    - **Set aside:** not sent again, as nothing can be added there. It shows as not backed up, and that HushOS can't put it right from this phone.
    - **In a folder others can open, or shared by itself with somebody to edit, and in the Trash or gone:** not sent again by itself. It shows as no longer backed up (section 3.6). "Gone" is also what the server says once someone emptied the Trash, moved the photo out of a folder shared with the person, or closed that folder to them. Neither answer says who did it, so the person's own deletion there shows too.
    - **The whole folder closed to the person:** the server then refuses the question itself (404), with no answer for each photo. It says the same when they may only look there now. The phone keeps which family a folder is of beside its list, so it can ask that family also after the person has left it. So the phone brings its shares and families up to date first and goes by what they say now, not by the folders it knew. If the folder isn't among them any more, each of its photos counts as gone. If it is, nothing is said of the photos, and Backup shows that it needs another folder (section 3.3). Any other failure is no answer: nothing changes, and it asks again.
    - **With another version now, in any folder:** the same, unless the person made that version themselves. The phone brings its tree up to date first; if it still knows only the version it asked about, it says nothing yet. The phone sees in its tree who did; after a key change that is who first wrote it, not who sealed it again. The original is only an earlier version then, and those are deleted after 30 days. Sending it again would put a copy beside every edit somebody makes.
    - Deleted where nobody else can change anything, or edited by the person: their own doing. It isn't sent again, and once it is deleted for good it is counted as deleted (section 3.6), not as lost.
    - **"They're still on this phone" is said only of photos the library holds at that moment,** with the bytes that were sent, and only those can be saved to My files. Somebody may have freed space on the phone since. The others are counted on their own, without that sentence: they may exist nowhere else, and a folder's Trash and a file's earlier versions keep them for 30 days at most. The same goes for a "missing" one the phone no longer has. Where the phone can't look, because the photo permission was taken back or covers only some photos, it doesn't say they are there.

This proves less than Free up space asks for: the server's word, not the bytes. It is enough to skip an upload, because the phone keeps its copy. It is never enough to remove one.

So, for the same photo on two phones: **one folder, sent once. Two private folders, kept once. A private and a family folder, or two families' folders, kept in each** and counted in each, because separate keys can't share a stored file.

**The gap left:** two phones sending the same photo in the same minute. Each checks again just before starting, and the timeline shows two equal photos as one, always the one whose file is there. A lock on the server would need something it can compare, so there is none.

A blurred match, "looks the same", is not offered: a wrong match would leave a photo without a backup.

**What the Backup screen says** the phone keeps on its own disk after every step: how many photos stand where, how many bytes wait, when the last one landed and how the run ended. So the screen can say it when no run goes on. These are only numbers, without a name or a photo. A photo that a run hasn't looked at yet counts as it stands on the phone's list, or the screen would begin at nothing every hour. One that others deleted or changed counts as not backed up, and so does one the person deleted for good that is still on the phone: "2 of 3 backed up", "1 deleted in HushOS". The screen says "Backed up" only if a run looked at every photo, all are there and none was lost since. A later run that finds nothing new takes that back at no moment, also where it ends early. **More to back up takes it back at once:** Videos turned on, or another folder picked. Then it is said again only by a run that listed the photos after that, never by one that was under way.

### 3.6 Deleting

| What happens                                                                     | Result                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A photo is deleted on the phone                                                  | Nothing in HushOS changes, ever                                                                                                                                                                                   |
| It is deleted before it was backed up                                            | It can't be backed up. Nothing is said                                                                                                                                                                            |
| A photo is deleted in HushOS                                                     | It goes to HushOS's Trash for 30 days. The phone keeps its own, and **isn't sent again**. Once it is deleted for good it isn't called backed up any more: "1 deleted in HushOS"                                   |
| Someone else deletes it from a folder they can edit, or puts other bytes over it | The same, and it isn't sent again: backup would only argue with them. Settings, Photos counts it, "3 backed-up photos were deleted or changed in Summer. They're still on this phone.", with **Save to my files** |
| Backup is turned off                                                             | What is in HushOS stays. What was waiting is dropped                                                                                                                                                              |
| The library's permission is taken back, or iCloud is off                         | Photos that vanish from the phone's list are treated as gone from the phone: nothing changes                                                                                                                      |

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
- A photo replaced by a cleaned one doesn't match the phone's original, so it is never offered. That is right: the original's details exist only on the phone. The same goes for one that was backed up without its place (section 3.4).
- Checking downloads the photos again: 20 GB freed is 20 GB fetched, on Wi-Fi, a few hundred at a time. **That is the price of the rule, and there is no quick mode.**
- What goes with the phone's copy and isn't in the file: favourites, and which of the phone's albums it was in. The screen says so.

**What the rule can't promise.** The server had the file at that moment. It could still lose or withhold it tomorrow, or hide a share made on another device, and no check on a phone can rule that out. Nor can it help someone who loses both the password and the recovery phrase, so the screen asks for a checked recovery phrase first. Afterwards HushOS may hold the only copy. Deleting such a photo in HushOS says "This may be the only copy.", from a mark in its sealed details that every device reads.

**Why not on the iPhone.** Two facts, either of which would be enough:

- **In an iCloud Shared Library, any member can delete a photo, and it goes for everyone.** A copy in one person's private HushOS space is no use to the others. Nothing in Apple's photo framework tells an app that a photo is in one: there is no such property in the iOS 27.3 headers. So we can't leave those photos out, and a warning isn't a proof.
- With iCloud Photos on, deleting removes a photo from iCloud and every other device on that Apple Account. We found no way for an app to ask whether it is on either.

Asking the person "do you use a Shared Library?" would rest other people's photos on one tap. The iPhone already has its own answer, Optimise iPhone Storage. HushOS leaves the iPhone's library alone until Apple gives a way to tell.

### 3.8 Everything else that can interrupt it

| Case                                   | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The phone is locked                    | Goes on. Keys and the queue are readable after the first unlock since the phone started                                                                                                                                                                                                                                                                                                                                                                                    |
| **App lock is on, and locked**         | What is already encrypted goes on where it was handed to the iPhone before the lock. For My files a part that failed is asked an address for and sent again; for a family folder that waits for the unlock, and so does everything else (`docs/phone-lock-design.md`). So App lock slows backup, on the iPhone a lot. Backup says "Waiting until you unlock HushOS", and App lock says so before it is turned on. Leaving a key outside the lock would undo what it is for |
| Low battery, Low Power Mode            | Waits. "Waiting for more battery". The iPhone turns background refresh off by itself. Back up now still works                                                                                                                                                                                                                                                                                                                                                              |
| Wi-Fi lost, or mobile data off         | Waits. "Waiting for Wi-Fi". No network at all, with mobile data allowed: "Waiting for a connection"                                                                                                                                                                                                                                                                                                                                                                        |
| HushOS is full                         | Stops, says it once, and starts again by itself when there is room. Backup never deletes to make room. In a family it uses the shared pool, wherever the photos go, so one member's camera can fill everyone's space: the organizer's page shows the amount per member, as it does now                                                                                                                                                                                     |
| The phone is nearly full               | Encrypted copies waiting to go are held to 500 MB, and 100 MB of the phone stay free. A photo or video there is no room for waits, and the ones after it go on. A video over 64 MB needs no copy of itself: it goes in parts (below)                                                                                                                                                                                                                                       |
| More people can open the backup folder | Photos for that folder wait, and what was on its way isn't published (section 3.3)                                                                                                                                                                                                                                                                                                                                                                                         |
| The backup folder is gone              | Photos wait. HushOS never picks another folder (section 3.3)                                                                                                                                                                                                                                                                                                                                                                                                               |
| Sign-out                               | Stops, wipes the queue, the encrypted copies waiting, the list and the photo index. What is in HushOS stays                                                                                                                                                                                                                                                                                                                                                                |
| A family key change                    | Doesn't touch backup into My files. Into a family folder, uploads wait for it and then finish without being sent again (section 3.9)                                                                                                                                                                                                                                                                                                                                       |
| **Reinstall, or a new phone**          | Everything in HushOS survives. The setting, the permission and this phone's list don't. The person signs in and turns it on again. HushOS compares fingerprints, and then asks once: "1,204 photos on this phone aren't in HushOS. Some may be photos you deleted there." **Back up all** / **Only new ones**                                                                                                                                                              |

**A video over 64 MB goes in parts of 8 MB, straight from the phone's library** (`crates/hushos-core/src/drive/backup_large.rs`). It is read once for its fingerprint, and then again part by part, some now and the rest perhaps on another day. Each is read right before it goes, and no other before that one is sent: a phone with many of them, stopped early each time, still sends one after another.

- **No part is ever encrypted with other bytes than the first time.** A part's nonce comes from its number, so two different contents under one number would use a key and nonce twice, and that can uncover both. The phone keeps the SHA-256 of every part from the first reading, encrypted under the account key, and encrypts nothing that differs from it. The small picture goes with the last part and is kept whole, since it could come out differently the next time it is made.
- **A video that was cut or edited in between** is let go of on the server and starts from its beginning, as it is now. A file made of an old half and a new one can't come about.
- **How much is encrypted ahead** depends on the free space: a quarter of it, at least 128 MB and at most 1 GB, and 100 MB stay free. Android encrypts one part at a time and sends it, so it needs less.
- **It goes on where it stopped.** The phone's own list says which parts are there, and only the others are sent, also after a wave of which some arrived and some didn't, and after "Use mobile data now": what is on its way over Wi-Fi goes on under the address it has. A video the library leaves out of one listing is looked for by itself before the phone lets go of what is there. The server gives more time each time it is asked where the next ones go: it keeps an unfinished video for 60 hours after it was last asked about it, and for 7 days at most. After that it starts from its beginning. Only the server's own word that it has the upload no longer makes the phone give up what is there; any other answer leaves it for the next run.
- **A first reading that broke off is never taken for the whole video.** It has to be as long as the library says, where the library says it, and before the last part is encrypted the phone looks whether the video goes on behind it.
- **A readable copy has no name.** A photo is copied out of the library to be read twice alike. Its name is taken from the disk once its small picture is made, before the server hears of it: only the run holds it then, and it is gone when the run ends, however it ends.
- **Room nobody knows of is given back.** Before photos are begun at the server the phone writes down which, and takes it off once each has an answer. Where none came, the next run asks with the very same request, but for an audience the folder can't have: the server names those it began, begins no other, and the phone lets go of them. No byte ever goes under their ids; the photos are begun anew under new ones. After 60 hours the server has let go of them by itself.
- **Photos go first.** Between its parts the phone looks for new photos and for whether the folder is still the chosen one. Who may open it is asked again before each wave on the iPhone, and every 128 MB on Android. While that waits for an answer, what is there stays.
- **Two picked folders:** a run lets go of a video as deleted only if it is from the folder it reads.
- **Several picked folders:** the new photos of all of them go before any folder's large videos and before older photos are compared. One that comes to another folder meanwhile interrupts the video, which goes on after it. Each pass begins with the folder after the one the last pass began with last, so one with thousands of photos never holds up the others for longer than its turn. A folder inside another picked one is looked at by itself, and left out of the other. **Taken off the list it stays left out of the other,** or taking it off would do nothing. Picking it again takes that back, and so does taking the outer one off and picking it anew.
- **A look at what is in HushOS already comes after the new photos and goes on where the last one was cut short:** one job may be too short for every photo of a large folder.
- **What can’t be read is no answer:** a choice, a session, a list or an upload the phone can’t read just now is asked for again later. Nothing is cancelled, let go of or called backed up for it.
- **Once a month a large video is read again like every other photo of a picked folder,** also one that is partly there, whose first reading then no longer counts. They come after the photos, one at a time, only while the phone charges, and the reading goes on from the last one that was read to its end. The month begins before the first of them is sent, since a first round can take many runs.
- **What doesn't go this way:** the two halves of a Live Photo, and on the iPhone a video Photos gives the app no file for. Each needs room for a copy.

**Every step of a photo is asked about right before it is taken,** by whoever takes it, so none can be taken without. Each phone has one gate for that (`BackupMay` on the iPhone, `BackupRun.may` on Android), and nothing beside it that asks less:

| Step                                                                                                           | The run goes on, the session too, App lock is open | The folder was chosen all the while | Videos is on, for a video | Network and battery allow it |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ----------------------------------- | ------------------------- | ---------------------------- |
| A photo is opened                                                                                              | yes                                                | yes                                 | yes                       | yes                          |
| Each piece of it is read, to compare it, to copy it or to send it                                              | yes                                                | yes                                 | yes                       | yes                          |
| A part of it is encrypted, once it is read                                                                     | yes                                                | yes                                 | yes                       | yes                          |
| A part is sent, or handed to the iPhone, also after an address was waited for                                  | yes                                                | yes                                 | yes                       | yes                          |
| A large video has all its parts there, and counts as whole from then on                                        | yes                                                | yes                                 | yes                       | no                           |
| Up to 50 photos get their room at the server in one request; each video among them is asked about at its bytes | yes                                                | yes                                 | no                        | yes                          |
| What is whole there becomes a file, each time that is tried                                                    | yes                                                | yes                                 | no                        | no                           |

The last two send no byte of a photo, so they don't ask about the network or the battery, and what is whole was chosen as it was sent. Three things are no step of a photo and don't go through the gate: which photos a round is about (Videos), whether a file is read back from HushOS to compare it (network and battery: it waits, and the round goes on), and letting go of an upload (session and App lock), which has to work for a folder that isn't chosen any more.

- **What is under way when the answer changes** is one request. On Android that is a part of 8 MB at most; on the iPhone, what the system already has (above).
- **Turning backup off, and signing out, stop what goes on at once,** before the server has heard of it.
- **On Android the small picture of a large video** is made by the system's own reader, which can't be stopped. It gets nothing more of the video once the answer is no, or once nobody waits for the picture.
- **Counting what backup would take** asks the same about the session and App lock: it goes through every name, size and date.

**Videos turned off** holds for what isn't encrypted yet, and a video of over 64 MB that isn't a file yet is let go of. A smaller one that is already with the system still arrives: it was chosen as it was handed over, and taking it back would send it a second time once Videos is on again.

A new phone that already holds the old one's photos (Quick Start, iCloud) finds their fingerprints and sends only what is missing, into the folder the person's other phones use unless they pick another.

### 3.9 Families

**Backup goes to the person's own files unless they pick a family folder.** Other members see nothing of it, organizer included, except the rounded amount used.

**Into a family folder**, if they pick one:

- **Storage:** the family's shared space, exactly as for their own files. Moving between the two costs nothing in the end.
- **Who sees it:** everyone in the family, with date, place and camera, on their own map and in their own search. Whoever joins later sees all of it, old photos too, and the person is told their name (section 3.3).
- **Who can delete:** everyone who can add to the folder, and for good from the family's Trash as well. That is how family folders work today. So such a photo is never offered by Free up space, and the choices screen says: "Anyone in the family can delete them."
- **Leaving, or being removed:** the photos stay with the family, and the person can't open them any more. Backup waits and asks for another folder. What is still on the phone can be sent there. The Leave dialog says so before: "Maya's iPhone backs up to Summer. Those photos stay with the family."
- **The family ends, or a manager deletes the folder:** the same, and the photos are deleted for good 30 days later.

**A phone that is locked can still encrypt for a family folder.** Checked in the code:

- What it takes is readable after the first unlock since the phone started: the account's keys (`Keychain.swift`), and the family's records and the tree (`completeUntilFirstUserAuthentication`). The queue already opens the family again after being woken in the background, both to encrypt and to finish (`FamilyUploads` on both phones).
- It costs a check of the family with the server, once for each batch of photos. A private folder needs none to finish. So a family folder needs a connection to encrypt, and a little more of the iPhone's short background time. Not measured; E2 now covers it.
- **App lock is another matter.** While HushOS itself is locked, nothing for a family folder is encrypted, asked an address for or finished, even what was encrypted before, because that needs the family opened. Only a part the iPhone already has, encrypted and with its address, still arrives: calling it back would have it sent twice, and it shows nobody anything until the photo is finished. The choices screen says it when App lock is on: "Backs up here only while HushOS is unlocked."

**The family's keys change while the phone sleeps.** Removing someone, somebody leaving, or ending a share changes the folder's keys, and up to 200 encrypted photos were made under the old ones.

- They can't land under old keys. The server refuses a new file wherever the change hasn't arrived yet (`underUnrotatedParent`, `rotating`), and refuses to finish one begun under the old key (`conflicted`).
- **Today a phone then throws the encrypted file away, encrypts it again and sends it all again.** For a photo that is bearable. For 200 of them at 3 AM it is 600 MB, and a video may never get through.
- The server can already take new keys for a file it holds, without the file (`attachUpload`), and the web uses it. The phones can't, because they keep no key between encrypting and finishing. **Backup has to:** each waiting file's own key is kept beside it, sealed like the rest of the queue, and goes with it. Then a key change costs one small request per photo, for up to 50 at once. That is new work in both phones' queues, with tests. _The server takes 50 at once since 2026-12-22 (`uploads/attach-batch`), each checked for itself. A waiting new file goes in as a new item, so the phone's list takes that item's id. Built on both phones, and called by nothing yet: the list keeps the file's own key and its name, sealed under the account's key (`crates/hushos-core/src/drive/backup_waiting.rs`). After "Rotate account key" that doesn't open, and the few photos waiting then are sent again._
- It never gives up for good. An upload by hand stops after half an hour of waiting; backup goes back in the line.
- Someone who was removed is served none of these photos: their access ends before the key change begins. What stays open is what the web leaves open today: a dishonest server that kept a waiting photo's old envelope could let them open that one photo. Encrypting it all again would close that, at the price of sending it all again.

**A family album is a choice, made photo by photo.** Select photos, press Add to album, choose one in the family's folders. A family has its own keys, so the photo is encrypted again and uploaded again. **What is sent is the version chosen in HushOS.** The phone's own file is used, to save the download, only if its fingerprint equals that version's. A photo cleaned in HushOS often still has its original on the phone, place included, and sending that one would undo the cleaning in front of the family. If the fingerprint is missing or differs, the stored version is downloaded and sent. It counts a second time in the pool, and the button says how much space it takes. Taking a photo out later doesn't take back a copy someone saved.

**Sending one phone album to the family by itself** (a child's photos, a holiday) is now simply that album with a family folder as its Where. It is never the default, and it is picked album by album.

## 4. Looking

### 4.1 The timeline

A **Photos** tab on both phones and a Photos item in the web's sidebar. Months, newest first, a square grid, and a handle at the side to jump by year. **The handle shows only while scrolling**, fades about a second after it stops, and stays while it is held. A screen reader gets it as a control of its own at all times ("Year, 2024", up and down), and the web's keyboard can reach it, since something that fades is no use to either. On the web two fingers make the photos larger or smaller on a trackpad and on a touch screen, over the photos only: the browser's own zoom keeps its keys and the rest of the page.

**How large they are.** Two fingers spread make the photos larger and fewer, pinched smaller and more: 2, 3 (as it comes), 5 or 8 in a row on a phone's width, and tiles of the same size, so more of them, where there is more room. What the fingers hold stays under them, and let go of, the page goes on to the nearest size; with reduced motion it only changes at a size. Between two sizes the rows are those of the smaller, reaching over the page's sides, so there is never a gap beside them. The page's menu has "Larger photos" and "Smaller photos" for one hand and for a screen reader. The size is kept on the device, for everybody's photos alike, and goes at sign-out. Below 64 points a tile says nothing of itself: no length, no marks. And while hundreds of small ones fly by, only the small pictures already on the device are drawn; the rest is fetched for what is on the screen once it rests.

**What is in it:** every JPEG, HEIC, RAW and video in My files, and everything in a backup folder. Other pictures (PNG, WebP, GIF) appear only if they hold a date taken, so icons and artwork stay out. Until a photo's date has been read (section 5.3), it sits at the date its file was last changed. A family's photos are a separate choice at the top, not mixed in, so nobody mistakes a private photo for a shared one. One exception: photos this person's own phones back up to a family folder are in their own timeline too, with the family's mark on them. Otherwise backing up to the family would leave Photos empty. Folders of clean copies (section 7.3) are left out, or every shared photo would show twice.

### 4.2 Fast at 50,000

Today the whole tree is on the device, sealed, and is opened in the background. 10,000 files took an iPhone 16 Pro 0.7 seconds, the web about 2 and an Android emulator 2.4. Five times that, on an old phone, is too long to wait for a first screen.

- **A photo index** on the device: for each photo its id, version, date, place, kind and length. 80 bytes each, 4 MB for 50,000. It is encrypted, written a few seconds after a change at most, and read in one go. The grid draws from it before the tree is open. The bytes, the seal and the rules every app keeps are in `crates/hushos-core/fixtures/photo-index-cases.md`.
- It is a copy of what the tree holds. If it is missing, damaged or from another version, it is thrown away and built again. Fast open's plan said "not now" to a sealed snapshot of the whole tree; this is a small part of one, for one page, and settles nothing about the rest.
- **It never brings anything back.** Until the tree is open a photo from it is only drawn. What the tree doesn't have goes from it then: deleted, in the Trash, or in a family's folder this person can't open any more.
- **The first time** the photos are read a few at a time, the newest first, and shown as they come.
- **A device that holds nothing yet** needs the whole list of files first, which takes seconds. So with the list's first page it also asks for the last 500 changes, and draws the photos among them whose folders it knows. They are checked like every other and only drawn: nothing is done with one until the list has it. A refusal of that request counts as one of the list's own, and it stops with a lock or once the list is in.
- **What comes in above moves nothing that is looked at, on every client.** At the very top with nothing begun, the page stays at the top and the new ones appear there. Once somebody has scrolled away from it, opened a photo (closing it again too), selected one, has the focus on one, or has a menu open or a finger or button down, the place is held: that of the photo pressed or with the focus, else of the first on the screen.
- The grid keeps only the rows on screen. Months are counted in the index, so jumping to 2014 reads nothing in between.

**Thumbnails**

- They exist, sealed inside each file, at most 64 KiB, and are fetched by range, 100 addresses at a time. A phone's screen needs about 40.
- What is on screen comes first, and a fast scroll drops what it passed. A photo not yet loaded shows a plain tile, never a spinner each.
- They are kept on the device still sealed, up to **500 MB on a phone and 200 MB in a browser**, the longest unseen going first. Sign-out deletes them.
- The phones make thumbnails for videos too, as the web does: the frame a second in, or halfway through a shorter one. A video the phone can't decode in 30 seconds goes up without one.
- **HEIC and RAW:** the thumbnail is made by the phone that has the photo, so the grid works everywhere. Opening a HEIC in Chrome or Firefox shows the thumbnail and Download, as today. RAW does the same everywhere the system can't show it.

**Budgets** (to be measured on the oldest phone each app supports, E4): first rows from the index within 1 second at 50,000; no dropped rows while scrolling by hand; a jump of ten years shows its months at once and its pictures within a second on Wi-Fi. For the web's index: the first photos within 2 seconds where there is no index yet, all 50,000 within 30, and no work of its own that holds the page for more than 100 ms with the processor slowed to a quarter.

Measured on the web's index, 23 December 2026: 50,000 photos and 5,000 other files in 500 folders, Chromium on a busy MacBook Pro, real keys and seals, the signature checks left out. "Slowed" is the page at a quarter of its speed, its workers at full speed.

|                                       | Full speed | Slowed |
| ------------------------------------- | ---------- | ------ |
| Timeline ready, from the kept index   | 0.04 s     | 0.09 s |
| First photos, no index yet            | 1.5 s      | 1.7 s  |
| Tree open, without the index          | 6.5 s      | 7.7 s  |
| All 50,000 read, no index yet         | 13 s       | 16 s   |
| Longest the index held the page       | 25 ms      | 110 ms |
| Opening the tree itself held the page | 120 ms     | 430 ms |

The web's page the same day, on the built app: 50,000 photos in the real database and mirror, a small picture 40 ms away.

|                                                                          |                                   |
| ------------------------------------------------------------------------ | --------------------------------- |
| First rows, from the kept index                                          | 0.4 s after the page is asked for |
| Every picture on the screen                                              | 1.4 s                             |
| Ten years on, by the handle: rows, then every picture                    | 0.02 s, 0.9 s                     |
| Frames while scrolling: half of them within, 95%, the longest            | 17, 21 and 47 ms                  |
| Photos in the page at once                                               | 115                               |
| Selecting one, then all 50,000                                           | 0.03 s, 0.07 s                    |
| Frames while dragging over photos: half of them within, 95%              | 17, 22 ms                         |
| **On a device that holds nothing yet:** the first photos, their pictures | 0.5 s, 0.9 s                      |
| The rest of them, of 5,000, 10,000 and 50,000                            | 2 to 3 s, 4 s, 17 s               |

The last two were measured together, from the first request for the list. Without asking for the newest beside it, the first photos came after 2 to 2.5 s at 5,000 and 10,000, and after 5.5 to 7 s at 50,000 (14 to 33 s on a busy computer).

The 17 seconds are the whole list, before anything else can be done with it: 5 s to fetch 114 MB in 101 requests one after the other, 9 s to open and check 50,000 files (5 s since their batches overlap, `docs/fast-open-design.md` rule 6), and 3 s to read what their records say of the photos. My files' search and Home's Recent wait for the first two as well.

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
- **Adding to an album that is already shared** is the same copy: within one space no photo is encrypted again, whoever can open the album (`docs/drive-design.md`, Copy within a workspace). It carries the photo's details, time and place included, as sharing the photo itself does. A copy without them is section 7.3's own path.
- Order inside an album is by date taken. An order by hand is left out.
- **The cover** is the newest photo until someone picks one: **Set as cover** on a photo in the album, or **Change cover** in the album's menu.
    - It is the photo's id in the album folder's own sealed details, beside its colour. So everyone who can open the album sees the same cover, and the server can't tell which photo it is, only that the folder's details changed. It is the quiet kind of write (section 5.3), so the album doesn't jump to the top of Recent.
    - Whoever can add to the album can change it, as with its name.
    - **If that photo is deleted, or leaves the album,** the newest one is the cover. If it comes back from the Trash, so does the cover. A new version of the photo stays the cover, in its new form.
    - Only a photo that is in the album counts. An id that points anywhere else is ignored.
    - Copying the album, or moving it to a family, gives every photo a new id. Our apps rewrite the cover with them; an older app doesn't, and the newest photo stands in.
    - **Older apps** keep the value through a rename, a move or a new colour, since every client carries details it doesn't know, and show the plain folder as today.

_As built on the web, 2026-12-28 (`packages/drive/src/album.ts`, its twin `crates/hushos-core/src/drive/album.rs`, and `fixtures/album-cases.json`):_

- The mark is `album` = "1" and the cover `cover` = the photo's id, two of the folder's sealed attributes.
- Only a family's albums, from Photos of that family. Albums of one's own wait until a stored file counts once: until then each would cost its photos a second time.
- A photo goes in as a copy, with its details: the choice of section 7.3 comes with PR 5c. Before anything goes, the last step says who can see the album and how much of the family's space it uses, for files from the device too ("About": their previews are made as they go up, and the largest there can be is counted). When the button is pressed, both are looked at again, and what changed is said first: who can see it, a photo somebody else has added meanwhile, or one that was saved again. A photo replaced between being picked and the first time this is said is told as such too. What goes in is the version that was said; one saved again while the others go in isn't added, and the dialog asks again.
- Photos encrypted again wait for each other, for minutes at times. So who can see the album is asked again before each one, a server copy too, but not twice within two seconds: hundreds copied in a row cost one question every two seconds. If somebody is new it stops there, says so, and goes on at the next press. What went in stays in. A photo that has to be read whole first is asked about once more when it is read, right before it is queued, and so are files from the device: from there on it goes up by itself, whoever is let in meanwhile.
- A photo counts as there only while nothing above it is in the Trash, for every copy and move between spaces. Its own row doesn't say so, and its bytes could still be read.
- The same photo picked twice (an original and its copy in another album) goes in once, by the same rule that tells what the album already has: the stored bytes, or a fingerprint this account sealed. After a try that failed, what went in counts by the version that went. The last step says how many were picked twice.
- What is said when it is done, or went wrong, belongs to the session it began in: after a lock or a sign-out nothing is said, and Open in the message leads nowhere.
- An album is a folder, and anything may be put in it from Files. Delete album asks first where it holds something Photos doesn't show, and names it: "“Tickets.pdf” and 2 other items in it go to the Trash too." Where that can't be read, or something in it doesn't open, it asks too. A photo's own video or RAW is nothing else, and each counts as shown only in the version Photos shows: one replaced since, or one that doesn't open, is asked about.
- From another space each photo is read whole, encrypted again and uploaded. At most 256 MB of such files are held in the tab at once, for every copy and move between spaces; the next is read when an upload is through. Copies that go on after a reload, or that a tab takes over from one that closed, aren't counted yet: until they are, those and new ones together can hold more than that. One that turns out larger once its turn comes waits again for that much, and one whose size isn't known goes alone.
- Only the covers in sight are fetched, with half a screen around them, and none once the list is left.
- The cover an album's copy starts with never replaces one somebody has chosen for the copy meanwhile.
- Nothing added to an album replaces a file in it, from Photos or from Files: it goes beside it under a free name, and nothing is asked. The file that is there may be shared by itself with others.
- One's own photo in an album isn't in Yours a second time (mark 16 of the photo index, `photo-index-cases.md`, rule 8). So one uploaded straight into an album is only among the family's.
- Two people choosing a cover at once: the last one has it, and whatever else was changed about the album meanwhile stays.

### 4.4 Selecting

Select shows as in Files: the iPhone's bar at the bottom, Android's at the top. New here is selecting many at once:

- **Drag across photos.** In Select, a finger that moves sideways first selects; one that moves up or down first scrolls, as always. Once selecting, it follows the finger in every direction. Going back over photos lets them go again. Photos that were selected before the drag stay as they were.
- **Press and hold, then drag** also works outside Select and starts it. On the iPhone, holding still opens the photo's menu, and moving away closes it and selects. Whether the system lets go of its own menu and drag cleanly has to be tried; if not, the iPhone drags in Select only.
- **At the top or bottom edge the grid scrolls by itself,** faster closer to the edge, and goes on selecting. It stops when the finger lifts or returns.
- **The system's gestures win.** A drag that starts in the strip at the screen's side that the system uses for Back is Back's, and we don't ask Android to give the strip up. iOS 26 also lets a swipe anywhere go back; that is off while Select is on, and the strip still works. The year handle isn't shown in Select unless the grid scrolls, and a drag that starts on it is the handle's.
- **On the web:** drag from a photo's corner or the space between, Shift and a click for a range, Shift and the arrows. A drag from a corner selects in My files, Recent, From others and the Trash too, and never moves what is dragged over.
- **Without dragging:** each photo is a switch that says "Selected". Every month's heading has **Select all** while selecting. A photo's menu has **Select up to here**, from the last one pressed. Both are actions a screen reader lists. Together they reach every selection a drag can.
- The count is said when a drag ends, not at every photo.
- **What goes along with a photo** that is moved, copied, downloaded or deleted: a Live Photo's video, a JPEG's RAW, and only what is certainly its own. A video left behind is a small thing; another photo's video in the Trash isn't. The rule, the same on every client:
    - A pair counts within one folder. One picture and one other half in it belong together, whatever they are called.
    - **A copy has the first one's pair number.** With more of either in the folder, two belong together by their name before its ending (case aside), and only where no other picture or half of the pair has that name. So copies made together get one name between them: "IMG_1 (copy 2)" for both, also where only one of them needed it.
    - The names decide as well while the index is still being read. Nothing goes along while a file of the pair isn't known on this device.
    - Both halves still have the version and details that the index read, and both are the server's word. One replaced elsewhere may be of no pair any more.
    - Not done: a pair number of its own for each copy, which would need no names. The copy's details are sealed anew anyway, but the number is inside the `photo` value. The worker would have to open that value, and seal it again under the account's code; for a value somebody else sealed, that turns their word into this account's. Both copies need the same new number, in the web's worker and in the phones' core. That is a change to the cryptography with a review of its own.

### 4.5 The row under an open photo

Under an open photo stands a row of small pictures, its neighbours, on all three apps. It is there from the Photos page, any folder, Recent, a share, a tag and search: the same files in the same order as a swipe goes through. On the web it comes with Photos (`PHOTOS_ENABLED`); without it the viewer has none.

- **Pictures and videos only.** Another kind of file in a folder is still gone past by a swipe and has no place in the row, and there is no row beside it. One picture alone has none either.
- **A tap** opens that one, without passing those between. **Slid along,** the photo changes as each comes to the middle; let go, the row rests on one. A swipe on the photo takes the row with it. The one in the middle is wider, with a gap on both sides.
- **While it slides, only small pictures are shown,** the ones the grid has. The photo itself is fetched for the one the row rests on, never for those it passed.
- **It never delays the first photo:** its place is kept, and its pictures are asked for once the photo is there. One that isn't on the device yet is a plain tile.
- **It isn't there** while the photo is zoomed in, in the editor, or on a low screen, where the photo needs the height.
- **50,000 photos:** the viewer goes through the timeline by position. It draws the pictures on the screen and opens the photo looked at with the ones beside it, nothing else.
- **A screen reader** has it as one thing to adjust, "Photo, 12 of 340". Without motion it doesn't slide after a tap.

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
- which half of a pair it is (a Live Photo's picture or video, a RAW or its JPEG), and a random number both halves share. **It pairs files of one folder only:** a number copied from another folder means nothing;
- the fingerprint from section 3.5, **or a mark that it isn't known**;
- a mark: edited.

**It never says more than the stored bytes do.** Time and place are read from the bytes that are sent, never from the phone's library or from another file's value. A photo whose place the phone or a cleaning removed has none here either. That a photo is no longer on the phone isn't here: album members and link visitors would read it. It stays in the phone's own list. One exception: a copy or a move to another drive may take the kind, the time, a video's length and the edited mark from the old value, where the new file wasn't read for them, and **only if the person sealed that value themselves**. From anyone else's it takes nothing: a shared video that says 1999, or a family member's, would otherwise say so under the person's own seal. A pair's number never goes along, because it only means something in its folder.

**The danger: a place that outlives the photo it described.** A cleaned photo is a new version of the file, and every app already in people's hands copies attributes onto new versions unchanged. A plain value would then tell a link visitor where the photo was taken after its owner removed it.

**So the value is encrypted under a key made from that version's own content key**, and bound to the stored file it describes. Whoever can open the photo can read its details, and nobody else:

- A new version has a new key. A value left behind by an older app can't be opened by someone who has only the new version, and our apps treat it as absent.
- A copy inside one space shares the key and the stored file, so its details still open.
- A cleaned copy gets a value of its own, written from nothing and not copied and blanked: no place, its time not known, no pair, no marks.
- The server can't swap one photo's details for another's.

**The fingerprint is of the bytes that were encrypted.** The file is read once for it before the upload starts, since its details are sealed then. Each part is compared with that reading as it is encrypted. If the file changed in between, the upload starts over once and its details say "not known"; it never fails for that. **In a browser, a file over 64 MiB isn't read ahead:** it would wait for its first byte, about 14 seconds for 4 GB (estimated from the hash's measured speed, not a timed upload). It starts at once, is hashed as it is encrypted, and its fingerprint is sealed when the last part is in (section 11).

**Who sealed it.** In it goes a short code only the account that wrote it can make or check: a MAC over the stored file's id and everything the value says, under a key made from the account's own key. With it the value reads as **one's own, which means "I sealed exactly this"**. Without it, an editor could seal any fingerprint, time or place. The record's signature isn't enough: when keys change, whoever runs the change signs every record again. A value without a fingerprint has the code too, so a match needs both: a value of one's own, and a fingerprint that is there. And filling in someone else's value never makes it one's own. **What it costs:** any change by somebody else ends the code, an honest correction of the time too. That photo is then compared again, by reading it, or sent again. After the account's key is replaced its old codes stop counting, on every device, and such photos are compared by their contents.

**Only a code under the account's present key counts, or the bytes themselves.** An account's key may be replaced because somebody else had it, and whoever did can still make codes under it. Nothing in HushOS tells theirs from one's own: they can write the details, and a version's signature covers its key and says nothing of the fingerprint. A planted code that counted would leave a photo without a backup. So where the present key made no code, a photo of the same size is compared by reading the file from HushOS once (section 3.5, point 3). A phone doesn't fetch what it sent itself or has compared already. **What it costs:** after the key is replaced, a new phone reads every file that is as long as one of its own photos, once.

The core can keep keys the codes were made with before in the sealed `backup` record, and check a code against them (`photo_keys`, `photo_tagged_before`, and the same for the web, #921). **Nothing uses that:** no app writes such a key or asks for one, and no photo counts as backed up by it.

It costs one more opening per file, which the photo index then saves. The bytes, the key and the test vectors are in `packages/crypto/src/drive/photo.ts` and `crates/hushos-core/fixtures/photo-cases.json`. When a record would be too long with it, the value is left out and the upload or rename goes on.

**Its length is always the same, and every new upload has one, photo or not.** Otherwise the size of the sealed details would tell the server which files are photos, or which photos have a place. It is 230 characters, which usually takes a file's sealed details from 256 bytes to 512: 13 MB more for 50,000 files, on every device.

### 5.3 Photos already in HushOS

- A phone or browser reads each photo's beginning, not the whole file, and writes the value. Where the details sit elsewhere (some HEIC, most videos) it reads that part, and gives up after a few MB. Then the place is "not known", never "none". The web reads a video's length before it is sent, along with its small picture: how long the whole file plays, the longest of its tracks, from its header or at most 8 MB of it, and else it is not known. Its time and place it doesn't read yet. The phones read all three from the header of an MP4, MOV or 3GP (`crates/hushos-core/src/tools/video_info.rs`): the length as the header says it, else not known; the time as Apple's clock there said it, else the header's moment, which a tool that made the file again may have set. An iPhone or Mac does that too when a video is trimmed in Photos or sent by an app, so in a file they wrote without the camera's own date the time is not known; and the place where Apple or Android writes it, an MP4 exported by an iPhone or Mac included. A video may name a place elsewhere, so none is ever said to have no place.
- It runs on Wi-Fi, on a charging phone or with the web page open, a few hundred at a time. Search says "12,300 of 41,000 photos checked for places" until it is done.
- **A new, quiet kind of write:** it changes only sealed details and leaves the file's changed date alone, so Recent stays as it was. _Built on the server 2026-12-22: a rename may say `quiet`. The other devices still hear of it. Someone the file was shared with can't write quietly, or they could rename it without its owner's Recent showing it. The server can't read what was changed, so it can't tell a quiet rename by a family member from added details._
- **Which files a device fills in:** its person's own, and in a family folder those they manage or whose name they sealed last. The server keeps every name anyone else replaces, for the owner to look into, and has room for a hundred per file.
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

### 7.3 With or without the details, whenever photos are shared

**One switch on every share screen: "Include location, time and camera".** For one photo, several, or an album; with people, by link, and to another app. It replaces today's "Remove location and camera details" in More, and the setting this note first proposed. A setting nobody sees when they press Share is what surprises people.

- **How it starts:** off for links and for copies to other apps, on for people in HushOS and for the family. A link can go anywhere; people who share an album usually want the dates. It starts that way every time and remembers nothing.
- **On,** it says what they'll see: "Sam will see where 9 were taken.", or for a link "Anyone with the link will see where 9 were taken." If some weren't read far enough: "and maybe 4 more".
- **Off,** the photos are cleaned on the device before anything is sent, and what is shared is the clean file.

**A shared file is the same bytes for everyone who can open it. So "without" is always another file.**

| Shared, without the details          | What is made                                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| One photo                            | A clean copy, shared by itself                                                                            |
| Several photos, or a link to several | A new folder of clean copies. A link opens one thing, so several photos need a folder either way          |
| An album or a folder                 | The same: a second, clean album                                                                           |
| Photos added to a family album       | The clean file goes straight into the album. Nothing extra is stored, and the album stays an ordinary one |
| Sent to another app                  | A clean file for that app. Nothing is stored                                                              |

- **Where the copies live:** in one folder, **Shared copies**, in My files, with a folder for each share. For photos in a family folder it is inside that family folder, because the family's managers decide what is shared from it. Not beside the original, where today's "(cleaned)" copies go. A year folder would show every photo twice, and if others can open that folder they would get the copy too.
- **Whose storage:** the owner's, or the family's for a family folder. A copy takes about as much as the photo. The sheet says so before, in a row "Space used" with "36 MB". When the last share or link to a copy ends, the copy goes to the Trash by itself. An ended link is noticed the next time one of the owner's devices is open.
- **People can only view a clean copy.** Someone who added photos to it would add them to a copy nobody else looks at.
- Shares and links name the clean version, as they do now, so a photo saved again meanwhile can't be what goes out.

**An album shared without details is a copy, not the live album.** It is said there: **"Photos added later aren't included."**

- Opening the share screen again shows "5 new photos aren't included" with **Add them**. That cleans and adds those five.
- **Taking a photo out of the album takes it out of the copy too, in the same step.** Someone who regrets a photo must not find it still shared. If an older app, the Mac or another person took it out, the share screen says "1 photo you removed is still shared" with **Remove it**, and the owner's next open Photos page says it too.
- Adding new photos by itself is left for later. It needs one of the owner's devices awake each time, and a photo that can't be cleaned would have to wait for an answer nobody is there to give.
- With the details on, an album is shared as today: live, later photos included.

**What can't be cleaned is never called clean.** If any photo in the choice can't be cleaned, nothing is sent until the person chooses **Leave it out** or **Send it as it is**, for each kind: "3 videos may show where they were filmed." After Send it as it is, the share screen keeps saying it: "Without location, time and camera, except 3 videos."

- **Videos** can't be cleaned today, and nearly every holiday album has some. So cleaning MP4 and MOV belongs in the same round, not after it: the same rule as for pictures, a new file that holds only a list of parts known to be needed.
- **Live Photos and motion photos** are sent as the still picture, without its video: "3 Live Photos are sent as still pictures." For an Android motion photo that means cutting off the video inside the file; until that is built it can't be cleaned, as today.
- **RAW, GIF, damaged files and very large pictures:** the question above.

**What the switch covers, exactly:** location, date and time, camera, and anything else written into the file or its sealed details, the small preview included. The file is named "Photo 1.jpg", since names say things too. The people still see when it was shared, and what the picture shows.

### 7.4 What is never cleaned

- **What can be seen.** A street sign, a school badge, a face, a view from a window. The screen says "HushOS can't remove what the picture itself shows."
- **What was sent before.** Cleaning doesn't reach copies people already have.
- **What HushOS knows about the file:** when it was uploaded, and its size.
- **Formats:** GIF and other moving pictures, the video of a Live or motion photo, RAW, AVIF, BMP, and pictures over 64 MB or 100 megapixels. Videos too, until MP4 and MOV can be cleaned (section 7.3); any other kind of video stays on this list.

## 8. Faces and objects

Not in this round. Finding "dog" or grouping faces means running a model over every photo, and for end-to-end encrypted photos that can only be on a person's own device. It could come later: phones have the hardware, and the results would be sealed like places are. Three things have to be settled first. A face template is sensitive data, with laws of its own in several countries. A web browser would have to download the model and every photo. And the results must be the same on two devices, or search would answer differently on each. Until then, no page should hint at it.

## 9. Who learns what

**A server that wants to know**

| Part     | It learns                                                                                                                                                                                                                                                                                                                                                                                        | It doesn't                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Backup   | When a phone sends, how many files and how large, and to which folder; that it is a camera backup, since those uploads name who may see them; that a person's phones use the same folder; that two files sent together, one small and one larger, may be a Live Photo. How many files each year folder holds. A photo's upload time is close to when it was taken, once the first backup is done | Names, dates inside, places, albums, whether two are the same, which phone album goes where |
| Looking  | Which thumbnails are asked for, so roughly which photos are on screen, as today. Less than today on the web, which now keeps them                                                                                                                                                                                                                                                                | What is in them                                                                             |
| Albums   | That a folder holds entries pointing at files stored elsewhere in the space                                                                                                                                                                                                                                                                                                                      | That it is an album, its name                                                               |
| Places   | That details were added to a set of old files, so likely photos                                                                                                                                                                                                                                                                                                                                  | Any place, or which photos have one                                                         |
| Map      | That a browser fetched the map and names once. Phones: nothing                                                                                                                                                                                                                                                                                                                                   | Any area                                                                                    |
| Cleaning | That a new file or version was made, and an old one deleted; that a folder was filled with new files and shared at once, so probably clean copies. **When one cleaned photo is shared or linked, that it was cleaned:** those requests name the version (`/versions/:versionId/shares` and `/links`), and ordinary ones don't. The security page says so today                                   | What was removed, or where the photo was taken                                              |

**What the people a file is shared with see now that they didn't:** when the upload of each version they can see began (`createdAt`). Until now they saw when it finished. Home's From others needs it (section 11). Someone who opens a link isn't told.

It can also refuse, delay or lose files; it can always do that. "Backed up" means the server said it has the file. Only Free up space proves it, by reading it back. A changed or swapped file fails to open and is never counted as good.

**Asking whether a copy is really there tells the server something new.** Before a photo is skipped, and once a month, the phone asks about the entry it matched (section 3.5). The server learns that this phone holds the same file as that entry. It learns nothing more of what the file is, and it can't try a file of its own: the comparison happens on the phone.

**Other members of a shared folder or family album** see each photo they can open with its date, place and camera, on their own map and in their own search. The file always held that; it is now easy to see. They don't see the library, a private backup, other albums or a private photo's details. **If the backup goes to a folder they can open, they see each new photo within the hour,** and so roughly where that person is. The turn-on screen's sentence about location and time is there for this. Someone who can edit can put the album's photos in the Trash. A former member keeps what they saved.

**A link visitor** sees the same for what the link opens. **A clean copy** carries no place, date or camera, inside the file or in its sealed details. **A link made with the details on** is live, and shows the originals with everything in them, photos added later included. So does every link made before this. A photo that couldn't be cleaned and was sent anyway keeps everything too. The security page has to say this too, not only the first sentence. An older app's leftover value can't be opened (section 5.2).

**Someone holding the unlocked phone** sees a map of the person's life, which is new. App lock covers it.

**A family member who means harm** can share the family's folder with an outsider or make a link. Backup then waits before the next photo, on an honest server. A manager can let someone in, and backup goes on: the person said yes to the family, and gets a notice with the name. They could always pass on what they can open; no rule stops that. They can also delete the family's photos for good, which is why the private folder is the default.

**Apple and Google** see that HushOS has access to the library. Photos never pass through them because of us. Whoever makes the phone's keyboard or its map app is outside this.

## 10. The first release, cut to the bone

**What a family gets:**

1. **Backup:** each person's phone saves its photos and videos to HushOS by itself, untouched originals and all, into a folder only they can open or one they choose, the family's included.
2. **Photos:** everyone sees all their own photos by date, on their phone and in a browser, and can jump to any year.
3. **A family album:** anyone picks photos and adds them to an album the whole family can open.

That is what makes a family switch: photos leave the phone by themselves, everyone finds theirs again, and there is one place for the shared ones.

**Left out of it, on purpose:** phone albums with folders of their own (they come right after), albums of one's own and the change to what a copy costs, search by place, the map, sharing many photos without details, freeing up space. Today's folders, search and cleaning stay. The one thing under the surface that can't wait is the sealed details: **they are written from the first backed-up photo**, or 50,000 photos would have to be read again a month later.

**The slowest thing outside us is Google's photo permission: up to several weeks**, in Google's words. It gives no time for photos in particular, and a refusal starts it again. It is worse than a wait:

- The form belongs to an uploaded app that asks for the permission. It can't be sent before that app exists.
- It covers the test tracks as well. **While it is pending, no change to the app can be published, the store page included.** So trying it on a closed track, as this document first said, would have stopped every Android update.
- The way out, if a fix can't wait: a release without the permission. Google says such a release is out within several hours. Replacing the one that is waiting can delay the permission's review further.

**So the first release should not depend on it.** Android's folder picker lets the person choose the Camera folder once. It needs no permission and no form, and lasts across restarts. That release waits for Google only as long as any update does: usually short, up to seven days or more in rare cases. The permission follows in a release of its own, right after a normal one, and the owner sends the form. This holds only if a photo read this way is untouched, place included. On an emulator it is (E3, section 11); a real phone still has to show it. If it isn't there, the first Android release waits for Google. **The iPhone has no such form;** full photo access is judged in the normal review.

**Right after it,** in ordinary updates: phone albums to folders of their own, and sharing without details.

**The second release:** places, the map, cleaning, and albums of one's own. "Find that photo from Lisbon" is what would make people prefer HushOS. Free up space comes last, once backup has run for months without a lost photo.

## 11. Order of the work

Web, iPhone and Android go in the same pull request unless the row says why not. Sizes are against what this project has shipped: **S** a settings row, **M** photo details in Info, **L** the image editor's first round.

| PR  | What                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Size | Notes                                                                                                                                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0   | Experiments E1 to E4                                                                                                                                                                                                                                                                                                                                                                                                                                         | S    | No code to merge. **Before PR 4**, or it is built on guesses                                                                                                                                                                                                       |
| 1   | The sealed `photo` value: core and web twin, written on every upload by the web, then by the phones. **Done**                                                                                                                                                                                                                                                                                                                                                | M    | Cryptographic review. The place is written once decision 8 is answered, and is "not known" until then                                                                                                                                                              |
| 1b  | Better uploads by hand: originals and Live Photos from the iPhone's picker; video thumbnails on both phones                                                                                                                                                                                                                                                                                                                                                  | M    | Useful alone                                                                                                                                                                                                                                                       |
| 2   | Server: begin and complete for up to 50 files in one request; part addresses for 12 hours and uploads for 60 for queued files; **who may open the folder checked at begin and at finish, and a refused upload kept** (section 3.3); **new keys for up to 50 waiting files at once** (section 3.9); the sealed `backup` record; "is this copy really there" for many files; quiet detail writes; the fingerprint of large files, sealed at completion (below) | L    | Used from PR 4. Starts once 1.16.0 is out. Transaction tests. Was M                                                                                                                                                                                                |
| 3   | Photos: index, timeline, thumbnail store with a limit, the handle that shows while scrolling, selecting by dragging                                                                                                                                                                                                                                                                                                                                          | L    | Works at once on what people uploaded by hand. Selecting is written so that Files can use it later                                                                                                                                                                 |
| 4   | Backup: turn on, run, status, the seven-day notice; into any folder of one's own that nobody else can open; two phones in one folder; folder moved or gone; on Android through the Camera folder                                                                                                                                                                                                                                                             | L    | **The phones only; a browser can't read a camera roll.** Until 4a, a folder others can open can't be picked, and sharing the backup folder makes it wait. The web shows when each phone last sent a photo. Privacy answers, privacy policy, security page, roadmap |
| 4a  | Backup into a shared folder or a family's: who will see it, the yes, the card when more people can, the notice for someone new in the family, keys that change while the phone sleeps, leaving                                                                                                                                                                                                                                                               | L    | Phones, and the web's share, link, move and leave dialogs. Ships in the same release as 4                                                                                                                                                                          |
| 5   | Adding photos to a family album; album covers                                                                                                                                                                                                                                                                                                                                                                                                                | M    | **First release ends here**                                                                                                                                                                                                                                        |
| 5b  | Phone albums to folders of their own                                                                                                                                                                                                                                                                                                                                                                                                                         | S    | The phones only. The `backup` record holds a list from the first day, so nothing is changed for it later                                                                                                                                                           |
| 5c  | Share with or without details: the switch, Shared copies, several photos and albums, the family album                                                                                                                                                                                                                                                                                                                                                        | L    | With today's cleaning. Needs PR 1. Before 6, a link to several photos **with** details stores them again and counts twice                                                                                                                                          |
| 5a  | Android's photo permission, in a release of its own                                                                                                                                                                                                                                                                                                                                                                                                          | S    | Android only. The owner sends the form. Nothing waits for it. A photo's id has to hold its storage volume: a phone and its SD card number their files each from one                                                                                                |
| 6   | Albums of one's own; a stored file counts once per space                                                                                                                                                                                                                                                                                                                                                                                                     | M    | Quota code: last-entry accounting, moves, the migration, the nightly check, the pricing page's sentence                                                                                                                                                            |
| 7   | Places: table, search, older photos                                                                                                                                                                                                                                                                                                                                                                                                                          | L    |                                                                                                                                                                                                                                                                    |
| 8   | The map, and Open in Maps' one-time sentence                                                                                                                                                                                                                                                                                                                                                                                                                 | M    | One drawing plan in the core; SwiftUI, Compose and canvas each paint it                                                                                                                                                                                            |
| 9   | Cleaning: the screen, only the place, many at once, no loss of quality, **MP4 and MOV**, the still of a motion photo                                                                                                                                                                                                                                                                                                                                         | L    | Needs 5c and, for its small map, 8. The engine can start any time. **Second release ends here**                                                                                                                                                                    |
| 10  | Free up space                                                                                                                                                                                                                                                                                                                                                                                                                                                | M    | Android only (section 3.7), and after 5a. Alone in its release                                                                                                                                                                                                     |

**PR 4 comes in two halves** (settled 2026-12-23): first the backup itself, off for everyone and without a screen, which the measurement above needs; then its screens, the notices and the privacy answers. The backup into folders others can open (4a) ships in the same release as the screens.

**Still open in the backup itself, before anything is switched on** (found in review, 2026-12-24):

- Reading a large video for its fingerprint isn't resumed: a run that ends before it is through begins it anew the next time. Android gives a run 10 minutes, so 5 GB need 8.5 MB a second, two hashes included. The iPhone promises no time at all. If phones turn out slower, the state of the hashes so far has to be kept, with the mark the library had then. That needs the hash in the core, since neither phone's own hash can be stored halfway, and a check that the video is still the same.
- When a picked folder is taken off the list, its large videos that are partly there have to be let go of, by the screen that takes it off: no run of another folder does it. Until then each holds its space at the server for up to 7 days.

PRs 1, 1b and 2 can go side by side, as can 5b, 5c, 6, 7 and the cleaning engine of 9.

**What the owner's changes cost:** one more pull request in the first release (4a) and a larger 2, then two right after it (5b and 5c). 5c used to be part of 9 and moves ahead of places and the map, because the owner asked for it and it needs neither.

### PR 2: the fingerprint of large files, sealed at completion

Settled 2026-12-22. Files up to 64 MiB, which is nearly every picture, keep the way of section 5.2: read once, then sent. A larger one is hashed as it is encrypted, and its details are sealed again when the last part is in.

1. **The server:** `complete` takes only parts today. It also takes one sealed name, with its version, key epoch and signature. These are checked when completing starts, kept with the upload, and published in the same transaction as the file. A job that finishes an interrupted completion then has them too. **The name's version and the key epoch are compared again inside the transaction that publishes,** under the same lock a rename takes: a rename or a key change can come between the start and the end of completing. _Built on the server 2026-12-22 (`startCompleting` and `nameToPublish` in `packages/db/src/drive.ts`; `docs/drive-design.md`, "Complete")._
2. **It is metadata version 2, never a second version 1.** The version is part of what is sealed and signed. Two valid records of version 1 would let the server show either one as the current name, and nothing in them would tell which came later. With version 2 the order is signed. A server can still hold version 2 back, as it can with any name today; the file then only says "not known", and is never skipped for it. An honest server shows nobody a new file before it is published, so version 1 isn't seen.
3. **When it can't be used:** if that comparison finds that either moved, the file is still published with "not known", or its name is sealed again through `attach`. A `complete` sent twice returns the first result and ignores the second name.
4. **Order:** SHA-256 needs the parts in the file's order, while several are on their way and failed ones are sent again. The hash runs beside the encryption in order, and a part encrypted again isn't counted twice. **A part read again for another try has to match the keyed check kept of it at its first reading,** the one PR 1 makes for smaller files. If it doesn't, the file changed, and the details say "not known". Today the upload starts over then, as it has to: the store may never get two different parts under one key and nonce. The second try says "not known" too. At most eight parts wait for an earlier one; more, and the fingerprint is "not known".
5. **Reload:** parts already sent aren't read again, so the hash so far would be lost. **An upload that was resumed publishes "not known".** Keeping the hash's state on disk would mean keeping up to 63 bytes of the file, sealed, after every part. The same goes for one that a lock interrupted.
6. **What goes away for these files:** a second reading, comparing every part, and starting over when the file changed. The hash is of the encrypted bytes, and only a part sent again is compared (point 4).
7. **Pictures keep today's way,** because their time and place have to come from the same bytes as the fingerprint. Reading 64 MiB takes under half a second (estimate).
8. **The phones:** both read a file whole before its upload begins, whatever its size, so its fingerprint is in the first name record. As the parts are encrypted the bytes are hashed again; if they differ, the upload starts over and says "not known". A new file needs no second name at completion there. A tool's new version sends one, with the version, as on the web (point 10). On the iPhone nobody waits for a first byte, since it encrypts a queued upload whole to disk before anything is sent. Android sends each part as it is encrypted, so a large file's first part waits for that reading.
9. **What it saves** is the wait before the first byte. The hashing doesn't go away; it runs beside an upload that is nearly always slower.
10. **New versions need the same field:** a replaced file's details and its bytes then change in one step, and the old value that no longer opens goes away. A quiet write after the upload was the other way. It is simpler, but the fingerprint would be missing whenever the page closes first. A new version of a picture up to 64 MiB is read ahead like a new file, so its time and place are of the same bytes.

**Built on the web 2026-12-22** (`recordAtEnd` in `packages/drive/src/transfers.ts`, `createSentHash` in `packages/crypto/src/drive/file-hash.ts`). What it settled:

- **Every new version saved by the drive's owner, by someone who manages the family, or by whoever sealed the file's present name, sends its details, whatever the file is.** If only pictures did, the server could tell which files are pictures. The exception is an editor's later saves within the same hour, which the server can already tell apart. They come every few seconds, and each would write a new name record. Their details are "not known" until the next new version.
- **Anyone else's new version sends none,** and the server ignores one that comes. It keeps a name someone else replaces, so the owner can look into it, and has room for a hundred per item. Two people taking turns at one file would use them up, and then neither could rename it. So the file keeps its name record. The value in it is of the version before and doesn't open: fingerprint, time and place are "not known" until one of the first three saves it, or the fill-in of section 5.3 comes. It is decided by who saves and who sealed the name, never by the file. A key change seals every name again, so from then on it is the one who ran it who sealed them.
- **What is still kept:** for someone who doesn't manage, the first of their own names under a key, once per file and key change. A new file's fingerprint keeps nothing, whoever uploads it: it replaces only its uploader's own first name, which nobody else has seen. If the keys change before it lands, it goes in as a new item instead, with the fingerprint in its first name.
- **A new file made by a tool sends none,** so one over 64 MiB says "not known". If its run is cancelled, the clean-up deletes only what is still as it was made, at metadata version 1. A small one that is hashed as it is made sends none either: the name record would tell the server that a tool made it. The server can see that a large file came without one. That can also be a phone's upload, an older app's, or one that was resumed.
- **Home's From others** lists what is still as it was made. A large file now lands at metadata version 2, so it also counts one whose second name was sealed by the uploader, for the version the file was made with. For that a version now says when its upload began (`createdAt`).
- **What a save that sends details changes for the name:** whoever saved has sealed and signed it, as after a rename. A rename prepared from the list as it was before is refused as out of date. The file leaves other people's From others, as it isn't as it was made any more. Any other save leaves the name as it was.

### The first release: what each needs from the owner

| PR  | Can start now                                                                            | Waits for                                                                                               | The owner's own iPhone                                                            |
| --- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 1   | **All of it:** fingerprint, date, kind, pairs, with the place left "not known"           | Decision 8, only to write the place. It should come before PR 4 ships, or photos are read twice         | No                                                                                |
| 1b  | **Video thumbnails**                                                                     | Decision 3 for whole originals and Live Photos                                                          | No                                                                                |
| 2   | **All of it,** "a match must be a copy that's really there" included                     | 1.16.0 being out                                                                                        | No                                                                                |
| 3   | **The index, the thumbnail limit and the measurements (E4)**                             | Decision 12, and drawing 3 for the page                                                                 | No                                                                                |
| 4   | **E3 on an emulator, and the parts that find and compare photos**                        | Decisions 1 to 4 and 13 to 15; drawings 1 and 2; the owner sees the new privacy answers for both stores | **Yes, or a spare one: E1 and E2, a week.** Nothing else in this release needs it |
| 4a  | **Keeping a waiting file's key and using it after a key change**, in both phones' queues | Its drawings                                                                                            | No                                                                                |
| 5   | Sending the chosen version into a family folder; the cover                               | Decision 6; drawing 4                                                                                   | No                                                                                |

Decisions 5 and 9 to 11 hold up nothing in the first release. Nor does Google's form, if E3 passes.

### Experiments first

- **E1, a real iPhone:** does Apple's Photos extension wake HushOS when a photo is taken, with iCloud Photos on, for long enough to encrypt one? If yes, backup gets much quicker. If no, nothing is lost.
- **E2, a real iPhone for a week:** how many photos a day get through with HushOS opened once a day, and with it never opened; how fast originals come down from iCloud; and the same into a family folder, with its extra check (section 3.9). The words on the turn-on screen follow from this. **How E1 and E2 are measured (settled 2026-12-23):** in the first TestFlight build that has the backup, before it is offered to anybody, since no iPhone can be counted on for a cable. The build writes down for itself when it was woken, for how long, and how many photos and bytes it sent, without names, and shows that on one hidden page. The list stays on the phone and goes at sign-out, and an app that came from the App Store neither keeps nor shows one. The app decides that by its own receipt, which says where it was installed from, never by a switch the server gives. The page also says how long reading a large file for its fingerprint took: that was measured only on a Mac so far. Whoever tests sends a picture of the page. Until those numbers are in, no screen, store text or page says more about the background than Apple documents. Neither can be done in the Simulator. It is the same open question about a real iPhone as decision 12 of `docs/phone-lock-design.md`.
- **E3, Android's folder picker, on an emulator, and on a real phone if one is offered:** choose the Camera folder, restart, and check that new photos are still found, how soon, and that photos and videos **with a place** come through byte for byte. Then edit photos in place, some keeping the same size and date, and with either one missing, and check that each edit is found, at the latest by the monthly reading. Android refuses a storage's top folder and Download; the Camera folder isn't on that list. It needs nothing from Google. If a place comes through blanked, backup must not use this way, since nobody would notice for years.
    - _Run 2026-12-23, **on an emulator only** (Android 16), with no permission and only the folder picked:_
        - **The picker keeps the place.** A JPEG, a HEIC and an MP4 with one came through byte for byte.
        - **An edit can leave size and date as they were,** and then only reading the photo finds it. So the monthly reading (section 3.5) is needed.
        - **An edit in place can take up to a minute** to wake HushOS; a new photo took about two seconds.
        - **After a restart the folder is still granted, but the wake-up on changes is gone.** HushOS sets it again when it first runs; a periodic job is kept across the restart and can do that.
    - **Still open before the release:** a real phone, an edit made by a photo app (here the bytes were changed directly), and a file with no size or date.
- **E4, the oldest supported phones:** 50,000 made-up photos through the index and the grid.
- **E5:** rebuilding a HEIC without encoding it again.
- **E6, before PR 10, on Android 11 and every version since:** can an app read, untouched and whole, a photo it didn't make once that photo is in the bin, and ask for it back? Android's pages say trashed items can be asked for, and not who may read them. Where the answer is no, Free up space isn't offered.

### Tests that have to exist

- **Never deletes:** for every way a photo can leave the phone's list (deleted, permission cut, album off, library replaced), nothing in HushOS is removed.
- **Nobody new without a yes:** each of these before an upload starts, while it is on its way and just before it finishes, on the folder, a year folder and a folder above: a share outside the family, a link, a move to where more people can open it. Nothing is published, that folder waits, others go on, and Keep backing up here finishes without sending a byte again. A yes from another device, someone leaving and a changed role never ask; a share from an app without the sentence does. A share or link on the "(edited)" file itself: the next edit is a new file, as every edit is, and the people it was shared with see no change. **Someone let into the family:** nothing waits, and one notice names them, once. The family's keys changing keeps the yes; a share to someone who was removed, and another family's folder, need a new one.
- **The right folder:** renamed, moved in the same space, moved to a family by this phone and by another; in the Trash, purged, the family folder deleted, left, removed, only viewing, paused, no answer. No photo ever lands in a folder nobody picked. Two phones in one folder send a photo once; every row of the table in section 3.3, with the photo put into the album before and after its first backup.
- **Keys that change while the phone sleeps:** a batch encrypted, someone removed, then finished: every photo opens for the members who stay and not with the old keys, and no part is sent twice. With the phone locked; and with App lock locked, where nothing for the family is encrypted, sent anew or finished, and nothing is lost.
- **Without details:** what an outsider downloads from the share and from the link holds no canary, in the file, the preview or the sealed details; a video chosen as it is stays named on the screen; a photo taken out of the album is gone from the copy; one added isn't in it until Add them; ending the last share removes the copy.
- **Cover:** deleted, brought back, moved out, replaced; an id from another folder; an album renamed by an app from before covers.
- **Selecting:** a drag and its way back, over months that load meanwhile; the system's Back strip; every selection by screen reader alone.
- **Changed photos are seen:** an edit that keeps the library's id is sent; a new favourite is not; a reset of the library's change marks compares everything again. In a picked folder: an edit with the same size and date is found by the monthly reading, and one with no date at the next run. Allowing the place sends nothing again, and an edit made after that still goes up.
- **The version chosen:** adding a cleaned photo to a family album while the phone still has the original sends the cleaned one.
- **Never twice:** same bytes from two phones, after a reinstall, after a hand upload; and never skipped for a file with the same size and other contents.
- **Never skipped for a copy that isn't there:** a match whose stored file is missing, whose upload never finished, that is in Trash, or in a folder others can open that isn't the one this photo is for; and no answer from the server. A stored file lost later goes up again from the phone.
- **Originals:** the bytes that come back equal the phone's, for HEIC, RAW, both halves of a Live Photo and a motion photo. Backup never replaces a file: after any run of edits, undone ones and favourites, every file it sent is there as it was sent, and none has the bytes of another.
- **The sealed value:** it doesn't open under another version's key, for another stored file or after any byte changes; its length is the same with and without a place; an older client's new version leaves nothing readable. Core and web on the same vectors. A fingerprint that isn't known never counts as equal, and neither does one another person wrote, also after the owner has changed the folder's keys. A file that changes while it is sent has none.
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

Second, since backup may go to shared folders: a photo that reaches someone nobody agreed to. It can't be taken back. That is why the server checks at the moment a photo becomes visible, and why PR 4 ships that check before 4a lets anyone choose such a folder.

Third is Free up space, the one place a mistake loses a photo for good. That is why it has one rule, no quick mode, no iPhone version, and a release of its own. Fourth is Google's photo permission. It is only a delay if the Camera folder way works (E3), and a wait of weeks before the first Android release if it doesn't.

## 13. Decisions for the owner

1 to 15 went with the drawings the owner approved on 2026-12-22. 7 and 10 changed; they stand here as they are now. 16 to 21 came with the changes and were settled the same day.

1. **Say plainly that the iPhone backs up when it can, and faster when HushOS is open?** Recommended: yes. Any stronger promise would be broken within a week.
2. **Wi-Fi only, videos included, everything on the iPhone and only Camera on Android, unless changed?** Recommended: yes.
3. **Keep originals exactly as they are, with no smaller-size choice?** Recommended: yes. It uses more space, and it is what makes it a backup.
4. **A folder for each year?** Recommended: yes. Folders stay quick and sensible in Files. The server can count photos per folder, not read which year it is.
5. **Stop charging twice for a copy inside one's own space?** Recommended: yes, with albums of one's own in the second release. Without it, every album photo costs double. We sell a little less storage.
6. **Albums are folders?** Recommended: yes. Sharing and families then work from the first day.
7. **Backup private unless the person picks a shared or family folder?** Decided by the owner: yes, and it goes on when a folder is shared. This replaces "always private".
8. **Keep place and date sealed with each photo, so every device can search?** Recommended: yes. Our server can't read them. People you share a photo with can, as they can today by opening it.
9. **A plain map drawn on the device, with no streets, instead of Apple's or Google's?** Recommended: yes. It is less pretty, and nobody is told anything.
10. **A switch on every share screen for location, time and camera?** Decided by the owner: with or without, albums too. Recommended start: without for links and other apps, with for people in HushOS and the family.
11. **Free up space: later, and on Android only?** Recommended: yes. On the iPhone we can't tell whether a photo would also disappear for others in an iCloud Shared Library.
12. **First release: backup, Photos by date, and a family album. Second: places, map, cleaning, albums of one's own?** Recommended: yes. Three things done well are easier to explain than seven.
13. **A real iPhone for a week?** Recommended: yes. A spare one is better than yours: the test needs a library that can be lost. PR 4 waits for this.
14. **Start Android with the Camera folder, and ask Google for the photo permission afterwards?** Recommended: yes, if E3 passes. The first release then doesn't wait for Google, and no other update gets stuck behind the form. You send the form when you choose. The cost: the person picks a folder once instead of pressing Allow.
15. **What Free gets.** 2 GB fills after roughly 700 photos. Recommended: leave it, show the size before turning on, and offer Today. A larger Free plan is a business decision, not one for this document.

16. **When someone can open the backup folder whom you never said yes to, do new photos wait?** Settled: yes for a share outside the family, a link, or a move to where more people can open it, also when your own older app did it. **Not for someone new in the family:** picking the family's folder was a yes to the family. You get a notice with their name and a way to choose another folder.
17. **When a phone album goes to the family and the rest is private, keep such a photo in both?** Settled: yes. Otherwise the only copy sits where any family member can delete it. It counts twice, and the picker says so.
18. **Phone albums to folders of their own: right after the first release?** Settled: yes. Any folder, shared ones and one folder for all phones are in the first. Most people will want one folder, and nothing has to be redone for it later.
19. **An album shared without details doesn't take in later photos until you press Add them?** Settled: yes. Doing it by itself would work only while one of your devices is awake, and would stop at the first video.
20. **Clean MP4 and MOV in the same round as the rest of cleaning?** Settled: yes. Without it, "without details" asks about videos in nearly every album. It makes PR 9 bigger.
21. **When someone in the family deletes a photo your phone backed up there, leave it deleted?** Settled: yes, and say so in Settings with a way to keep it in your own files. Sending it again would bring back what a parent just removed.

## 14. Screens to draw first

1. Turning on backup in its three steps, with the size against the space left; and the version for "only some photos".
2. Backup's status: working, waiting for Wi-Fi, stopped, full, more people can see the folder, someone new in the family, the folder in the Trash or gone. Where: the folder picker, and an album's own Where.
3. Photos on a phone and in a browser: months, the year handle while scrolling, dragging to select, the switch to a family.
4. Add to a family album, the album itself, and choosing its cover.
5. The map with groups, and search results for "Goa 2024".
6. What this photo gives away, for one and for many.
7. The share sheet with details and without, for one photo, several and an album; what can't be cleaned; new photos not included yet; Shared copies.
8. Free up space on Android, last.

Changed since the first drawings: the setting for cleaning is gone, a folder for each phone is gone, and Android's "Delete this photo?" becomes a sheet from the bottom: **Keep in albums** first, then **Delete everywhere** in red, set apart. Closing the sheet is Cancel, so it has no row for it. The iPhone keeps Cancel, since its question can't be swiped away.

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

| #   | Finding                                                                     | Now                                                                                                                                                                                     |
| --- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Backup would go on into a folder that has become shared                     | Checked at the start and at the finish of each upload, by the server too. Since the owner's changes it goes on for people the person agreed to, and waits for anyone else (section 3.3) |
| 2   | An Android original with its place hidden could count as safe to remove     | Only an untouched read counts (section 3.7)                                                                                                                                             |
| 3   | Removing an iCloud Shared Library photo removes it for others               | An app can't tell which photos those are, so there is no Free up space on the iPhone                                                                                                    |
| 4   | A family album could get the phone's original instead of the cleaned photo  | The version chosen in HushOS is what is sent (section 3.9)                                                                                                                              |
| 5   | The size can't be known before access is allowed                            | Three steps (section 3.2)                                                                                                                                                               |
| 6   | The library's id doesn't show that a photo changed                          | Id, change mark and fingerprint (section 3.5)                                                                                                                                           |
| 7   | Reading part of a file can't give its fingerprint                           | "Not known" is a state of its own (sections 5.2 and 5.3)                                                                                                                                |
| 8   | A move could overfill a pool when a copy stays behind                       | Only the last entry frees space, at begin and at finish (section 4.3)                                                                                                                   |
| 9   | Existing copies would stay overcharged                                      | A migration, and the nightly check with it (section 4.3)                                                                                                                                |
| 10  | Android 10 has no bin                                                       | Only the bin is ever used; no bin, no offer (section 3.7)                                                                                                                               |
| 11  | Links to folders aren't cleaned, but section 9 said photos sent by link are | Section 9 says which are and which aren't. An album can now be shared as a clean copy (section 7.3)                                                                                     |

**The second round**

| #   | Finding                                                                    | Now                                                                                                                                                       |
| --- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 12  | The next edit would be published to people a file was shared with directly | Backup gives no file a new version (section 3.4). Until 2026-12-23: the file itself was checked too, at both moments                                      |
| 13  | A photo can be edited while Android asks about removing it                 | The bin is read and compared afterwards, and a different photo is backed up and asked back; where the bin can't be read, nothing is offered (section 3.7) |
| 14  | A fingerprint can match a copy whose stored file is missing                | The server is asked about that copy before a photo is skipped, and again every month (section 3.5)                                                        |
| 15  | Allowing the place later wouldn't send the originals                       | They stay without it; until 2026-12-23 blanked photos were to be sent again (section 3.4)                                                                 |
| 16  | A picked folder's size and date can miss an edit                           | Missing means read again, and everything is read again monthly (section 3.5)                                                                              |
| 17  | "No place found" and "not read" were the same                              | Three states, and "may" in the counts (sections 5.2 and 7.1)                                                                                              |
| 18  | "No copy with these details will be left" can be false                     | Only this entry is claimed, and the others are named (section 7.1)                                                                                        |
| 19  | "What can be freed" would promise too much                                 | It counts last entries only, in the same change (section 4.3)                                                                                             |
| 20  | The server can tell that a shared photo was cleaned                        | Section 9 says so                                                                                                                                         |

Found while checking them: Google's form also covers test tracks and blocks every other update while it is pending (section 10), and Android can hand an app a converted video in place of the original (section 3.4).

## 17. What the owner changed after the drawings

2026-12-22. Approved: Photos as a tab of its own with Settings on the picture on Home, the Paper map, "Use mobile data now", "Drawn on this phone", and the rest as drawn. No review has read the parts below yet.

| Asked for                                                    | Before                                             | Now                                                                                                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backup goes on in a shared folder, or moves to a private one | It stopped, and only a private folder was possible | It goes on for the people the person said yes to. A family counts as one yes, so someone new in it gets a notice and nothing stops. For anyone else photos wait, and the person picks (section 3.3) |
| The folder can be moved                                      | It could, inside My files                          | Also to a family; the app that moves it tells the other devices (section 3.3)                                                                                                                       |
| A family folder as the place                                 | Never                                              | Allowed; what the family sees, deletes and keeps is in section 3.9                                                                                                                                  |
| A deeper folder, several per phone, one for all phones       | Photos, then a folder per phone                    | Any folder, one shared by all phones by default; phone albums may have their own (section 3.3)                                                                                                      |
| The side handle only while scrolling; drag to select         | Always there; no dragging                          | Sections 4.1 and 4.4                                                                                                                                                                                |
| Share with or without the details, albums too                | A setting for links, and albums only by hand       | One switch on every share screen, and clean copies in one place (section 7.3)                                                                                                                       |
| Pick an album's cover                                        | None                                               | Section 4.3                                                                                                                                                                                         |

Found while working it in:

- The phones send a file again in full when a family's keys change while it is on its way. The web doesn't. Backup needs the web's way (section 3.9).
- In the first design, sharing by an older app would have gone unnoticed by the person: that app knows nothing of backup. So the rule asks for a yes and not for who did it (section 3.3).
- Clean copies saved beside the original would show twice in Photos, and would reach whoever can open that folder (section 7.3).

**What the cryptographic review of the `photo` value changed** (section 5.2, before PR 1 was written): the account's own code, over everything the value says and not the fingerprint alone (changed after the review of the code); the fingerprint compared with what is encrypted; a cleaned copy's details written from nothing; time and place only from the sent bytes; "only copy" dropped from the marks; pairs within one folder; the value left out of a record that would be too long. The review of the code added one more: a copy takes nothing from an old value that somebody else sealed.
