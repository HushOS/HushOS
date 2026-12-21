# Version history

Status: proposed 2026-12-22, for the owner. Nothing here is built. Read against main at `0e23a1387`, PR #679 at `9f51854b3` (its branch on this Mac, ahead of what is pushed), `docs/editable-links-design.md` (PR #686) at `597f5204f` and `docs/identity-v3-design.md` (PR #690) at `09631ded4`.

The weakest parts, first:

- **A version that wasn't the file at the turn of an hour is gone after a day.** Three hours of work pasted in at 9:05 and overwritten by your own mistake at 9:40, with another save after that, can be brought back that day, not on Thursday.
- **Whoever can open the file's present key can, with the server's help, open its past.** That a viewer sees only the present version is the server's rule, not a key's.
- **Versions fill drives, and we pay for every stored byte** (section 2). The limits in section 2 and 3 hold that down; they don't make it free.
- **Every save stores the whole file again.** A small change to a 1 GB file is another 1 GB.

## 1. What a person gets

| Plan               | In one sentence                                                                                                                                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Free**           | You can go back to every version of the last day, to how a file was at any hour of the past week, and to how it was on any day of the past month.  |
| **Plus, Pro, Max** | The same, and to how it was in any week of the past year. You can choose 10 years, with one version a month after the first year, or only 30 days. |
| **Family**         | The same as paid. Each member chooses for their own files, a manager for the family folders.                                                       |

Today every plan keeps one earlier version for 30 days. The newest earlier version keeps those 30 days. One thing is given up: after its first week it can go sooner, when its space is needed (section 3).

Checked on the vendors' own pages on 22 December 2026:

- [Proton Drive](https://proton.me/support/version-history): paid, up to 200 versions for up to 10 years, choosing 7, 30, 180 or 365 days or 10 years. Free, 10 versions for 7 days. The page doesn't say what happens at the limit.
- [Tresorit](https://tresorit.com/pricing/personal): 5, 10 or 25 versions by personal plan, no time limit given.

"One an hour for a week, one a day for a month" is a different promise from "200 versions": a busy file can use up 200 versions in days. We may say what ours does. We may not say that theirs loses last week's version, since their page doesn't.

### How long a version is kept

**It is decided once, at the moment the version is replaced, by when it was the file:**

| While it was the file, this passed       | Kept after it was replaced                       |
| ---------------------------------------- | ------------------------------------------------ |
| None of the below                        | 24 hours                                         |
| The turn of an hour                      | 7 days                                           |
| A midnight                               | 30 days                                          |
| The midnight that starts a week (Monday) | 1 year                                           |
| The midnight that starts a month         | As long as the drive's setting, 10 years at most |

Two more rules are settled at the same moment:

- **A person's version that somebody else replaced**, another member, someone it is shared with or someone with a link, is kept at least 30 days.
- Nothing is kept longer than the drive's setting: 30 days, 1 year or 10 years.

So a version's last day is a date in its row (`keep_until`), and clearing old versions is deleting rows past their date. No pass compares versions with each other, so none can run in the wrong order and drop too much.

One thing is asked when deleting instead: **the newest earlier version of a file is left alone until 30 days after it was replaced**, whatever its date. A file saved over once and not touched since keeps what it has today.

What this gives:

- **Many small saves can't push out last week's version.** No count is used up. Last week's version has its date, whatever is saved today.
- **How a file was at a given midnight is exact**, for every day of the last 30 and every Monday of the last year. That is what putting a folder back needs (section 6).
- **The app can say "kept until 14 January"** and be right, but for the space rule below.

**Whose midnight.** The drive's: one hour of the day, 0 to 23 UTC, sent by the owner's device when the drive is first opened after this ships. A fixed UTC midnight is mid-afternoon in California. The server learns roughly which time zone the owner is in, which their address already tells it. The security page says so.

### Who decides

**The server, from what it already has:** when a version became the file, when it was replaced, which account's upload it was, and its size. It learns nothing new and needs no device online. A dishonest server could always delete a version, so letting it choose gives it no power it lacked. A device choosing instead would mean no thinning until one is opened, and a device's clock deciding what is deleted.

What the server can't tell is whether two versions differ. Saving a file unchanged makes a version.

### Editors

Today a save within an hour of the last one, in the same editing session, takes the place of the session's own version, so a session is one version however long it is. That would lose midnights: a session from 11 at night to 1 would leave only its end. **So a save takes the session's own version away only if no hour turned while that version was the file.** Otherwise it is replaced like any other. An afternoon of Ctrl+S is then a version an hour, kept a week, and one for the day. A session several people save (`docs/editing-together-design.md`) works the same, and a save within it doesn't count as one person replacing another.

Programs that save by themselves through the Mac app have no session, and each save is a version. For them:

- **100 versions a day per file.** Past that, of those kept only 24 hours, the one that was the file for the shortest time goes first.
- **1,000 per file in all.** The dates can't reach it alone: a file saved every five minutes day and night for ten years holds about 435, the day's limit included (simulated). Only versions replaced by others add to that. At the ceiling the shortest-lived that isn't protected goes first, and a save by a link is refused.

**Links.** This is the version rule that section 8 of the editable links note waits for:

- Every version a person wrote and a link's save replaced is kept 30 days, even when the drive is full. Not only the last one: a person may make a small change on top of vandalised text without noticing.
- It is settled when the version is replaced, so later saves, by a link or by anyone, change nothing.
- A link's own versions follow the ordinary dates and count towards the link's allowance. They need no rule of their own.

**Between members** the rule is the same, for 30 days, and affordable: two people taking turns at a document eight times a workday keep 232 versions instead of 113 (simulated). For a 2 MB document that is 464 MB.

**Whose version it is** is a new column, `written_by`, set when the version is published from the account that uploaded it (or the link). The signer column won't do: in a personal drive a key change makes the owner the signer of what an editor wrote.

## 2. What it costs

Storage today is $0.015 per GB a month at Cloudflare R2, **rising to $0.0185; an existing account moves on 15 March 2027** ([pricing page](https://developers.cloudflare.com/r2/pricing/), read 22 December 2026). The replica on Backblaze B2 is [$6.95 per TB](https://www.backblaze.com/cloud-storage/pricing). Together **$0.0255 per GB a month** from March. I did not check whether production writes the replica; without it, take $0.0185. Our gigabytes are the larger, binary ones, so add 7% to everything below.

Earlier versions of one file that is worked on all the time, with the setting at 1 year (simulated from the table above):

| File                                        | Versions kept | Space  | Our cost a month    |
| ------------------------------------------- | ------------- | ------ | ------------------- |
| Photo, never changed                        | 0             | 0      | 0                   |
| Note, 100 KB, 10 sessions a workday         | 115           | 12 MB  | under $0.001        |
| Document, 2 MB, 8 saves a workday           | 113           | 226 MB | $0.006              |
| The same on Free (30 days)                  | 57            | 114 MB | $0.003              |
| Design file, 50 MB, 20 saves a workday      | 125           | 6.3 GB | $0.16               |
| 1 GB file changed every hour, day and night | 251           | 251 GB | $6.40 without a cap |

The last row is a mail archive or a virtual machine in a synced folder. One such file would fill a Plus drive. So:

- **One file's earlier versions take at most a tenth of the drive's space, and at most 50 GB.** Past that, its shortest-lived go first, never a protected one (section 3). On Plus the last row stops near 20 GB, $0.51.

Versions use the space of the plan, so nobody can store more than their plan holds, but for the week in section 3. A person with 20 busy documents adds 4.5 GB, or 12 cents a month. Large files saved often add far more; the cap is there for them. It is also why the setting isn't "until space runs out".

Rows: I estimate 0.7 KB a version in Postgres, and about 1 KB after the identity upgrade, which keeps its large signatures out of the rows. The emptied row of a deleted version stays today for as long as its file does. With this many, they are to be removed after 90 days.

## 3. Whose space, and when it runs out

Versions count towards the space of the drive they are in: the person's own, or the family's pool. Someone who edits a shared file uses its owner's space, as now.

**Earlier versions only ever use space nothing else needs.**

- `used` is split in two: **live** (what files are now, the Trash included) and **earlier versions**. A new counter, `history_bytes`, changes in the same transactions as `used_bytes`.
- **An upload is checked against live space only.** It never waits for thinning and never fails because of old versions. One that replaces a file is credited with what it replaces, so swapping a 15 GB video on a nearly full drive works, which today it doesn't. (If someone saved first and it is kept as a second file instead, the drive may end up over by that file. The bytes are already there; the next upload is refused.)
- **Room is made afterwards**, by the worker, whenever used is over the allowance: the versions replaced longest ago go first.
- **An upload through a link makes no room.** For it, earlier versions count, and it is told there is no more room. Otherwise a stranger could upload an owner's history away.

**What making room never takes:**

| Version                                                             | Protected, once replaced, for |
| ------------------------------------------------------------------- | ----------------------------- |
| One that was the file at a midnight, or that somebody else replaced | 7 days                        |
| One a person wrote and a link's save replaced                       | 30 days                       |
| The newest earlier version of a file                                | 7 days                        |

The first two are a second date set when the version is replaced (`guard_until`); the last is asked when making room.

This is the part that matters in an attack. If a program encrypts 150 GB of a 200 GB drive, the new files need the room of the old ones. Making room by deleting the oldest would delete the only good copies. With this, the uploads go through **and** the good versions stay for a week, over the plan's size, on us.

- **What it costs us:** at most one more plan's worth for a week. For Plus, 200 GB for 7 days is $1.20, once.
- **It is bounded.** Past one plan's worth, the shortest-lived protected versions go first. A program that rewrites everything ten times makes short-lived versions; the ones that had been there for months go last, and those a link replaced after them.
- **It can't be used for free space.** The second copy is gone in a week unless it is all uploaded again.
- **After the week** a full drive does lose them. The person has seven days to notice. With room to spare they stay for their dates.

What still refuses an upload: files and Trash alone fill the plan. The "Not enough room" dialog then offers the Trash. "Remove earlier versions" leaves it, because it would no longer help.

In a family pool each part's live bytes are rounded up to a whole GB before they are compared, as today, so a refusal says no more about another member. Room is made across the whole pool, longest ago first.

When a paid plan ends, versions past 30 days go 30 days later, not at once. Nothing is removed for space then: that happens only after an upload, and an account over its allowance can't upload.

**The control**, in Account → Storage:

- "Keep earlier versions for: 30 days, 1 year, 10 years". Free shows "30 days", with no choice.
- "Earlier versions, 12 GB. They make room by themselves when you need it." and **Delete earlier versions**, which asks once, with the size, and deletes all of them.
- Choosing a shorter time asks with the number and size that go.

## 4. Changing keys when there are thousands of versions

### Today's way doesn't carry over

Every version's record is sealed under the file's key, and a key change seals each one again: the work sends them all, the device opens, checks, seals and signs each, and the server requires exactly the full set back (`rotateNodeIn`) and updates them row by row while it holds the drive's lock.

Measured on `driveRotateNodes` in #679's worktree (TypeScript, in Bun on this Mac, in processor time since the Mac was loaded; personal drive, records the owner signed):

| Versions per file | Device time per file | Received per file | Sent per file |
| ----------------- | -------------------- | ----------------- | ------------- |
| 0                 | 0.6 ms               | 1.0 KB            | 0.7 KB        |
| 2 (the most now)  | 1.7 ms               | 1.8 KB            | 1.3 KB        |
| 20                | 11 ms                | 9.2 KB            | 6.3 KB        |
| 100               | 44 ms                | 42 KB             | 29 KB         |

A folder of 10,000 files with 20 versions each: 200,000 records, about 110 seconds of processor time, 92 MB down, 63 MB up, and 200,000 updates under the lock. A family's records carry their origin as well, for more again. Two things break before the time does:

- **A page of work has no size limit.** It is 200 files with all their versions: 200 files of 250 versions are 21 MB in one answer, on a phone.
- **The lock.** 200,000 updates one by one, while nobody can save anything in that drive.

The identity upgrade adds a third: a second signature for every version's record. It signs up to 256 records at once, so that is 800 large signatures more, not 200,000, but still a hash path for each.

Not measured: a walk on a phone, and the server's side. The iPhone opens about 10,000 records in 0.3 s (`docs/fast-open-design.md`), so its ciphers aren't the limit; the network and memory are.

### Leave old versions where they are, and lock the old key under the new one

**A key change seals one thing more per file, however many versions it has: the file's old key, under its new key.** Earlier versions stay as they are, sealed under the key of their time and signed by who wrote them. Only the present version is sealed again, as today.

```
file_versions.key_epoch      the epoch of the file's key its record is sealed under

drive_history_keys           one row per file and past epoch that still has versions, or leads to one that has
  node_id, key_epoch    PK   the old key's epoch
  under_epoch                the epoch it is sealed under
  key_envelope               24 || 48, under the file's key at under_epoch,
                             aad ["hushos/drive/history-key", 1, workspaceId, nodeId, key_epoch, under_epoch]
  listed                     one 32-byte digest per earlier version at key_epoch when it was closed
  signer, signature          over ["hushos/drive/sig/history", 1, workspaceId, nodeId, key_epoch, under_epoch,
                                   sha256(key_envelope), sha256(listed)]
```

A digest covers a version's id, object, suite, record, signer and signature. To open an old version, a device steps from the present key to the one before, and so on: a few microseconds a step.

**Why this gives up nothing.** A key change shuts someone out of what comes next. It has never shut them out of the past: they could have kept every old version's content key, and today's design already says that such a person and a colluding server can reopen old versions. The old envelopes now stay on the server in a personal drive too, as origins already do in families (`docs/integrity-design.md`, "What it costs").

**Why files only.** A folder's old key opens the keys of whatever has since been moved out of it. A file has nothing under it but its own records. The server refuses such a row for a folder, and the devices never make one.

**Why the signed list.** Whoever was shut out still knows the old key, so with the server's help they could write a new "old version" and date it last March. The list closes each period: a version sealed under a past key that isn't on its list reads "HushOS couldn't confirm this version". The walking device signs one digest that the server gives it, without fetching the versions. A server that lies at that moment could as well have planted the version the moment before. The digests of versions deleted since stay in `listed`, so the rest still check.

What it costs a key change: one seal and one signature per file. From the table I estimate 0.5 ms on the web, beside 1.1 ms for a file with one version. **10,000 files take about 16 s of processor time whether they have 2 versions or 200**, and a page of work is about 350 KB.

Better besides: an old version keeps its writer's signature. Today a key change in a personal drive turns an editor's work into "Re-locked by you".

### In #679

- **The work and the batch carry the present version only.** `versions` in both becomes that one, and the batch gains `history: { keyEnvelope, signature }`. The check "exactly the ready versions" becomes "the present one, and a history key if there are earlier ones at the file's epoch".
- **An earlier version that doesn't open no longer matters to a key change.** It isn't touched, carried or marked. "Its parts" in the rule are its name and its present version. The list says "Doesn't open" beside it. This takes away one way to make work for a walk, and the note's "The version before the broken one … there to restore" still holds.
- **A file given a key again** (`againAt`, after a member's batch gave it a dead one) gets a history key from its previous envelope to the fresh epoch, replacing the one from the dead epoch.
- **A frozen file** keeps its key, so its history stays as it is. Restoring in it is refused `frozen`, as #679 has it.
- **A child put right by relabelling** counts when its name and its present version open.
- **Not closed:** a hostile member who walks a family's change can send a history key that opens for nobody. The server can't tell, and once the change is finished that file's past is lost. They can do the same to its present version today, so this widens a known hole; it doesn't open one. The cure is the one moves have: keep what was replaced until a manager's device has looked. It is a step of its own (section 11).

## 5. What everything else does

| Case                               | What happens                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Restore**                        | A **new version** on top, pointing at the same stored bytes. Nothing is swapped, so the version it replaced, and the one restored, stay in the list with their dates. The device seals the record under the file's present key and signs it by the rules of a copy. No bytes move, and it takes no space: a file is charged once for bytes several of its versions share. **It doesn't need the present version**: see below the table. |
| **Move in a drive**                | The history goes along untouched: a move wraps one key.                                                                                                                                                                                                                                                                                                                                                                                 |
| **Move between spaces**            | Only the present version, as today. The dialog gives the number: "Its 38 earlier versions are deleted." Bringing them would download and upload every one.                                                                                                                                                                                                                                                                              |
| **Copy, save a copy, sealed copy** | The present version only, as today.                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Shares**                         | An editor sees the history and can restore. **A viewer sees the present version only.** Today a viewer can open the earlier one; a year of drafts is a different thing to hand over. The server enforces it: it never sends a viewer old records, history keys or addresses of old bytes.                                                                                                                                               |
| **Links**                          | A visitor sees the present version, on every kind of link, as today.                                                                                                                                                                                                                                                                                                                                                                    |
| **A cleaned photo**                | Unchanged: shared only while the cleaned version is the only one. "Replace and delete the original" becomes one request that deletes all earlier versions, only while the clean one is present.                                                                                                                                                                                                                                         |
| **Family folders**                 | Every member sees and restores. Who deletes: section 6.                                                                                                                                                                                                                                                                                                                                                                                 |
| **Trash**                          | A file keeps its versions there, with their dates.                                                                                                                                                                                                                                                                                                                                                                                      |
| **Deleting forever**               | All versions and history keys go with the file, and the space at once. `purgeOne` deletes version by version, several statements each: 200 files could mean 200,000 versions in one request. It becomes a fixed number of statements per file, tested by counting them, as #672 does.                                                                                                                                                   |
| **Reports and holds**              | Unchanged. A report snapshots the version its sender could see, and its bytes stay while a hold needs them, whatever happens to the version. The date and the space rule may remove the row; the deletion queue still skips the object. Operators are not given history keys.                                                                                                                                                           |

**Restoring when the present version was removed.** After a report an operator may remove a file's present version alone (editable links note, section 7). The file stays, says "This version was removed", and what came before must come back. So:

- The restore names the version it expects to replace, by its id. It never opens it, asks for its record or its bytes, or refuses because it is gone.
- The device takes the file's key from the file, and the version to restore from its own record. Neither depends on the removed one.
- The removed version doesn't become an earlier version. It isn't listed or restorable, takes no space from the person, and isn't "the newest earlier version" that is kept 30 days: the one before it is. Its bytes stay only for the hold.
- Removing it leaves the dates of the others alone. Those that somebody else's save replaced count from that save.
- A key change of such a file sends its name and its history key, and no version. "The present one" in section 4 is then none.
- **A removed version can't be restored later** either, by its id or through an old app. A removed file as a whole stays as it is today: nothing in it is restored.

### Limits and answers

| What                                                 | Limit                                                                                                                                                                                  |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /drive/nodes/:id/history`                       | 50 versions a page, newest first, with the history keys that page needs. About 40 KB. The identity upgrade's large signatures are asked for when a version is opened, not in the list. |
| `POST /drive/workspaces/:id/versions/restore`        | 1 to 200 files; each answered for itself; each names the version it expects to replace, removed or not. Body cap 1 MiB.                                                                |
| `DELETE /drive/nodes/:id/history/beneath/:currentId` | One file's earlier versions, all of them                                                                                                                                               |
| Listings, the change feed, the device's copy         | The present version only, as today, so they don't grow                                                                                                                                 |

### Apps that know one earlier version

Checked in the code: the phones list every earlier version the server sends. The web shows one, and is always current.

- **Saving** works unchanged. The rule is the server's.
- **The old list route keeps answering with every version**, up to the ceiling. It must not hide the ones an old app can't open: "Replace and delete the original" lists the versions, deletes those, and says the original is gone. If some were left out, that would be false.
- **The old restore route** still swaps where the version is under the file's present key. A new column, `current_since`, says from when a version was the file, since a swapped one was added long before. Otherwise it says "Update HushOS to restore this version."
- **A key change by an old app** is taken as before for a file with no history keys and no more than its schema's 1,000 versions, and is refused with "Update HushOS" for one that has them. The web or any updated device finishes it.
- **"Waits here for 30 days"** in an old app is roughly right for the newest and wrong for the rest. Accepted.

So reading ships one release before the server keeps more than one (section 11).

## 6. Mistakes, hostile editors, ransomware

**Two holes exist today, and longer history alone closes neither:**

- An editor someone shared a file with can save over it and then delete the earlier version: `discardVersion` asks only for an editor. The original is gone.
- Any member of a family can delete forever anything in a family folder's Trash, and every earlier version in the folder: `purgeNodes` and `discardSupersededVersions` ask only for a member.

**The rule:** earlier versions are deleted by the drive's owner, or by a family manager. Anyone else may delete only versions they wrote themselves. In a family folder, deleting forever and emptying the Trash is for managers, and for what a member added themselves; the rest waits its 30 days. Links delete nothing.

| Who does harm                                        | What is left                                                                                                                                                                        |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| You, by mistake                                      | Every version of the last day, then as the table in section 1                                                                                                                       |
| An editor or member, saving rubbish                  | Your version for 30 days at least, and they can't delete it                                                                                                                         |
| The same, 1,000 times                                | The same. Their versions are the short-lived ones and go first                                                                                                                      |
| Someone with an edit link                            | Every person's version for 30 days, full drive or not                                                                                                                               |
| Ransomware that rewrites files in place              | How each file was at the last midnights, for 7 days even in a full drive. What was made and lost the same day: the newest earlier version, and the day's others while there is room |
| Ransomware that writes new files and deletes the old | The old ones, in the Trash for 30 days. Trash counts as live, so a full drive stops it                                                                                              |
| Someone with your password or unlocked device        | Nothing: they are you, and can delete it all. A delay on "Delete earlier versions" would help here, and is not proposed                                                             |

### Putting a folder back to a day

**Not in the first release. The second, on its own.** What must be in the first is what can't be added later: the midnights, the protection and the delete rule. Once those are kept, the folder screen can come after and still reach back to before it existed.

What it will be: **Put back to a day**, in a folder's menu, for the owner or a manager. Pick a day in the last 30, or a Monday before that. The device works out the list and shows it first: "212 files go back to 14 December. 9 come out of the Trash. 40 were added since and stay." Then it runs in batches of 200, can be stopped and taken up again, and does nothing that can't be undone: it restores versions, which adds versions, and takes things out of the Trash. "Move the 40 to the Trash too" is a switch, off.

- No bytes move, so 10,000 files are 50 requests and some seconds.
- It does **not** undo renames or moves. What we keep of old names is not enough to promise it. The screen says so.
- A file saved by someone else while it runs is left alone and counted.

**"Turn off and undo" for an edit link** uses the same batch with another list, and its rules are in `docs/editable-links-design.md`, section 8, "Turn off and undo". What they need from here:

- A file goes back only to **the exact version the link's save replaced** (`before_link_version`), and only while that one is stored. If it has gone, the file is left as it is. An older version that happens to be kept longer, a Monday's say, is never put in its place: the person can choose it in Versions.
- So the batch names, for each file, the version to restore and the one it replaces. It never means "the newest before a date", and the server never picks another one. "Put back to a day" chooses its versions on the device and sends exact ones too.
- That a version is kept for a year by its dates doesn't make undo last a year for every file. Undo counts what is there.

## 7. The screen

**Versions**, from a file's menu, on the web, iPhone and Android with the same words. The Mac app opens the same list from its own menu, not from Finder.

- **A list, newest first, under days:** Today, Yesterday, 14 December, then months. Each row has the time, who, and the size: "14:32 · Maya · 2.1 MB". The present one is marked "Now".
- **Who** is the name, "You", "Someone with the link", or "Someone who’s gone". A version that fails its check has today's Unverified mark.
- **Tapping a row opens that version** in the viewer, with Restore there, as now. Everything else is in the row's menu: Restore, Download (Send a copy on the phones), Delete. No row of buttons.
- **Restore** asks nothing, since nothing is lost: "Restored the version from 14 December." with Undo.
- **Delete** asks once. It is there only for who may.
- **A file restored from another version** says "From 14 December" under its time.
- **At the end:** "Older versions are kept for 1 year." with a link to the setting for who can change it. "No earlier versions yet." where there are none.
- "Kept until" is in the version's details, not on every row.

**Comparing two versions: not in the first release.** For images it is cheap: a button in the viewer that switches between this version and the present one while held, using pictures both already load. For text, the web would need a comparison view and the phones have none; one comparison in the Rust core, drawn by each app, is the way to have the same result everywhere. Both come after, in one PR.

## 8. What the server learns

Nothing about contents or names. It already sees every upload's time, size and account. New: that a version was restored from another, the drive's midnight, and the setting. It keeps old bytes longer, so an order that reaches our servers reaches more ciphertext. The security page and the privacy policy change in the PR that switches it on: both say "30 days" for a replaced version now; the security page also about redaction ("an earlier version stays in the file’s history for 30 days"). The app's own words, `docs/drive-design.md` and `docs/editing-design.md` ("one session, one version") change with it.

A redaction or a removed location matters more with a year of history. The default stays a new file, and "Replace and delete the original" deletes every earlier version.

## 9. The identity upgrade

The upgrade makes file signatures hybrid, has them cover the stored bytes, and brings a new content format.

**Which must come first:** #679, then the history keys (section 4), then keeping more versions. The identity upgrade can come before or after the last two. Neither blocks the other, on one condition: **the upgrade signs each file's list of earlier versions, not each version.**

Its design signs up to 256 records with one large signature, in a hash tree. That makes the condition easy to meet:

- **The history statement becomes one more kind of record in that tree.** `hushos/drive/sig/history` gets a version 2 with the same `writer` field, and its digest is a leaf beside the file's name and present version. A key change of 200 files makes three signatures for 600 records.
- **"Whoever wrote a record signs it again"** (its section 4, "Files from before") should mean names and present versions. For earlier ones, a device of the owner's or a manager's closes each file's list once, also at the file's present epoch, and signs the lists in batches. 10,000 files with 200 versions each are 40 signatures and 10,000 records, instead of 7,800 signatures and 2,000,000 records. The writer's Ed25519 signature on each stays.
- **That list also covers versions by members who left,** so nobody has to sign them as `rekeyed`.
- **Its cutoff for version 1 signatures** has to except versions on a signed list. Otherwise a year of history turns Unverified that day.
- **Old bytes stay unhashed**, in history as elsewhere. "Files added since" on the security page covers versions too.
- **A restored version** is signed as `resealed` with the `bytes` of the one it came from: the content root, or `unread`. A suite 3 version restored after the switch stays suite 3, and must be allowed to.
- **The content format.** Old versions keep the format they were stored in, for up to 10 years. Readers of suites 1 to 3 stay as long.

The identity note doesn't have these yet; they go into its steps 5 and 10. If the upgrade is built first, write the history statement as version 2 from the start.

I'd build history first. It is the smaller piece, people see it, and the upgrade then finds the lists already there.

## 10. Tests that must exist

Each fails on something a person or an attacker would notice.

- **Dates:** saves around an hour, a midnight, a Monday and the first of a month, in a drive whose midnight is not UTC's; an editing session that runs past midnight; the 31st day; a setting made shorter and longer.
- **Not pushed out:** 1,000 saves today, and last week's version is there. Ten saves by a link over a person's file, then one by a person, and the person's versions are there, in a full drive too. The same with two members.
- **Space:** a drive full of files and versions takes an upload; a rewrite of every file in a full drive leaves the version before each; a second and a tenth rewrite; a link's upload evicts nothing; one file over its tenth; `history_bytes` against the rows after every kind of write; two uploads at once for the last bytes, own drive and pool.
- **Keys, TypeScript and Rust on shared fixtures:** a version opens across 1, 2 and 50 key changes; a history key for another file, epoch or drive doesn't open; one made for a folder is refused; a version planted under a past key is not confirmed; a list with a version deleted since still holds for the others.
- **Key changes:** the work and batch of a file with 1,000 versions weigh what one with 1 does; two devices; interrupted; #679's dead key given again, frozen file and carried version, each with history.
- **Restore:** the bytes are charged once; deleting either of two versions that share bytes keeps the bytes; a save between looking and restoring is refused; it survives a key change; the present version removed by an operator, before and after a key change, and the one before comes back; the removed one can't be restored by its id; a batch whose named version has gone leaves that file as it is, with an older version there.
- **Rights:** each delete by an editor, member, manager, paused member, viewer and link; a viewer asks for an old version by its id.
- **Old apps:** the old list names every version; the old restore under a past key; the old batch.
- **Statements counted** for deleting a file with 1,000 versions forever.

## 11. Order of PRs

Each covers the web, iPhone and Android, with the server, the core and the Mac where they share HushOSKit.

1. **Who may delete** (section 6, "The rule"). Small, needs nothing else, and closes a hole that is open today.
2. **#679**, on every client. Already under way.
3. **History keys:** `key_epoch`, `written_by`, history keys and lists in TypeScript and Rust, key changes that carry only the present version, restoring as a new version, the paged list route. The server still keeps one earlier version. **Released, and the phones' minimum for key changes raised, before the next.**
4. **Keeping more:** the dates, protection, space and caps, deleting forever in fixed statements, the Versions screen, the setting, the storage page, and every text in section 8. This is the release people notice.
5. **Put a folder back to a day.**
6. **Compare two versions:** images and text.
7. **A manager's look at history keys a member's walk made** (section 4, "Not closed").

**With the editable links note (#686).** PR 4 here brings the version rule, and PR 3 the batch restore that "Turn off and undo" uses. So its step 6, "Can edit", waits for both; "Can add files" waits for nothing here. `before_link_version`, undo itself and removing a single version after a report are its own. Its decision 8 and decision 5 here are one decision.

## 12. Decisions for the owner

1. **How long: 30 days on Free, 1 year on every paid plan, with 10 years to choose, at no extra price?** Recommended: yes. It meets Proton's paid offer and beats its free one, and it uses the space people bought.
2. **Keep every save for a day, then one an hour for a week, one a day for a month, one a week for a year, then one a month?** Recommended: yes. It is a rule people can guess, and busy days can't push out old ones.
3. **Earlier versions use only space that is left, and make room by themselves?** Recommended: yes. An upload then never fails because of them.
4. **Keep last week's good versions even when the drive is full, over the plan's size?** Recommended: yes. It is what saves someone from ransomware, and costs us at most about $1.20 for a full Plus drive, once.
5. **Keep a person's version 30 days when somebody else saves over it, another member or a link?** Recommended: yes. For links it isn't optional.
6. **One file's versions: at most a tenth of the plan's space, 50 GB at most, 100 a day?** Recommended: yes. Otherwise one mail archive fills the drive and our bill.
7. **Only the owner or a family manager deletes earlier versions and empties a family folder's Trash; others only what they made?** Recommended: yes, and now, ahead of the rest. Family members lose something they can do today.
8. **People who can only view see the present version, not the past ones?** Recommended: yes. Say on the security page that this is the server's rule.
9. **Put a folder back to a day: in the second release?** Recommended: yes. The first already keeps what it needs.
10. **Moving a file into or out of a family folder leaves its earlier versions behind, with the number shown first?** Recommended: yes for now. It is a real loss, and the alternative is uploading all of them.
11. **Store the drive's midnight, so "a day" is the person's day?** Recommended: yes. It tells us the time zone, which their address already does.
12. **Build this before the identity upgrade, with one signed list per file for old versions agreed in both designs first?** Recommended: yes.
