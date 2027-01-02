# Version history

Status: **decided, 22 December 2026** (section 12). Of section 11, steps 1 (#733, without 1b), 2 (#679) and 3 are built, and of step 4 the rule, the space, the setting and the mail before a plan's older versions go: sections 1 to 3 on the server, behind `DRIVE_KEEP_VERSIONS_ENABLED`, which is off. Not built: every screen. The switch waits for them. Read against main at `0e23a1387`, PR #679 at `9f51854b3` (its branch on this Mac, ahead of what is pushed), `docs/editable-links-design.md` (PR #686) at `fe6f94981` and `docs/identity-v3-design.md` (PR #690) at `0991f6dee`.

The weakest parts, first:

- **After a month there is one version for each month.** A draft from six weeks ago that was replaced the next day is gone, unless it was that month's last.
- **A file saved all day long, or a very big one, keeps fewer** than "every version of the last 30 days" (section 2). The app says so where it happens.
- **Whoever can open the file's present key can, with the server's help, open its past.** That a viewer sees only the present version is the server's rule, not a key's.
- **Versions fill drives, and we pay for every stored byte** (section 2). The limits in section 2 and 3 hold that down; they don't make it free.
- **Every save stores the whole file again.** A small change to a 1 GB file is another 1 GB.

## 1. What a person gets

| Plan               | In one sentence                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- |
| **Free**           | Every version of the last 30 days.                                                                                |
| **Plus, Pro, Max** | Every version of the last 30 days, then one a month for a year. You can choose 10 years instead, or only 30 days. |
| **Family**         | The same as paid. Each member chooses for their own files, a manager for the family folders.                      |

Today every plan keeps one earlier version for 30 days.

Checked on the vendors' own pages on 22 December 2026:

- [Proton Drive](https://proton.me/support/version-history): paid, up to 200 versions for up to 10 years, choosing 7, 30, 180 or 365 days or 10 years. Free, 10 versions for 7 days. The page doesn't say what happens at the limit.
- [Tresorit](https://tresorit.com/pricing/personal): 5, 10 or 25 versions by personal plan, no time limit given.

Ours is a different promise from "200 versions": a busy file can use up 200 versions in days. We may say what ours does. We may not say that theirs loses last week's version, since their page doesn't.

### How long a version is kept

**By age alone, counted from when it was replaced:**

1. For 30 days, every version stays.
2. After that, the last one replaced in each calendar month (UTC) stays, and the others go.
3. At the end of the drive's setting (30 days, 1 year or 10 years) that one goes too.

The rule reads one date in the row, `superseded_at`. Only versions past their 30 days are compared with each other, so while a month is turning 30 days old its last one changes: the one replaced on the 1st stays until the one of the 20th is that old too. Each time a file is judged, the one kept for a month is judged with it. The worker can run late or twice and comes to the same answer. Nor can a month end up with none because its last one was deleted by hand or at a limit before the others turned 30 days old. There is no local midnight to store, no record of when a version was the file, and no end date to work out again when the setting changes.

**What we compared it with** is what other backups do: keep what was the file at each hour (a week), midnight (a month), Monday (a year) and first of the month. What a person has under each:

| They want                                                        | By the calendar                         | By age                               |
| ---------------------------------------------------------------- | --------------------------------------- | ------------------------------------ |
| This morning's text, overwritten an hour later                   | Today only, unless it stood on the hour | For 30 days                          |
| A draft from two weeks ago that stood an hour                    | Gone                                    | There                                |
| A folder as it was at 3 in the afternoon, 12 May, within 30 days | As it was at midnight                   | Exactly                              |
| The file as it was about six weeks ago                           | The Monday before                       | That month's last: up to a month off |
| Last spring's                                                    | The Monday before                       | That month's last                    |
| Space for a 2 MB document, 8 saves a workday                     | 226 MB                                  | 358 MB                               |

**So a person loses the Mondays between one month and one year back, and the drive holds half as much again for a busy document.** They gain every version of the month, where people look most, and a sentence they can repeat. It also takes away a stored time zone, half-hour zones, sessions split at the hour, and versions that count for several dates at once. **I recommend age.** One a week for the year instead of one a month is the same rule with one number changed: 48 versions of a busy file instead of 12. I'd leave it at a month, so that one rule serves 1 year and 10.

### Who decides

**The server, from what it already has:** when a version was replaced, which account's upload it was, and its size. It learns nothing new and needs no device online. A dishonest server could always delete a version, so letting it choose gives it no power it lacked. A device choosing instead would mean no clearing until one is opened, and a device's clock deciding what is deleted.

What the server can't tell is whether two versions differ. Saving a file unchanged makes a version.

### Editors

**Nothing changes for them.** A save within an hour of the last one, in the same editing session, takes the place of the session's own version, so a session is one version. One that several people share (`docs/editing-together-design.md`) works the same, and a save within it doesn't count as one person replacing another.

Programs that save by themselves through the Mac app have no session, and each save is a version. **A file keeps 1,000 earlier versions at most.** Every five minutes, day and night, would be 8,640 in 30 days.

**Which go first at a limit** (this one, and the space limit in section 2):

1. Those written through a link that nobody has taken as theirs.
2. Those that were the file for the shortest time, from when they became it (`ready_at`) to when they were replaced. The version before may be long gone, so the time between two that are left would say something else. So what is left is spread over the month, and a burst of saves loses to a version that stood for a week.
3. Those of the last 24 hours only when nothing else is left, and protected ones (below) after them.

The newest earlier version goes for neither of these two. Only a drive that holds twice its space takes it (section 3), in this same order.

### When somebody else saves over it

**A person's version that somebody else replaced is protected for 30 days**: another member, someone it is shared with, or someone with a link. "A person's" is one that a person's account wrote, **or one written through a link that a person has since taken as theirs** by moving, renaming, sharing or colouring the file while it was the present one (`docs/editable-links-design.md`, section 8). The protection is a date in the row (`guard_until`), set when the version is replaced and never made earlier, so what is saved later, by anyone, changes nothing.

The 30-day rule keeps these anyway. The protection is about the two ways a version can go sooner: the limits per file, and a full drive.

- **At 1,000**, protected versions do go when only they are left, by the same order. Two members would have to take turns 1,000 times in a month. If it is one person with two accounts trying to push out a third's work, theirs stood for seconds and go first.
- **Not for a link.** Its save is refused at 1,000 instead, and what a link's save replaced doesn't give way to later ones.
- **A link's save never clears anything**, for any limit: count, the file's space or the drive's. It is refused at 1,000 versions and when the drive has no free space, earlier versions counted. Between a file's space limit and that, it is let in, and the next save by a person brings the file back under, the link's own versions first.

**Whose version it is** is `written_by`, set once from the account that uploaded it, and never by a key change. The signer won't do: a key change puts another account there, and two can leave no trace of the first. It comes with the first PR (section 11). A version from before it whose signer may be a key change's is "not known", and only the owner or a manager may delete it. For the protection above, "not known" counts as somebody else's.

## 2. What it costs

Storage today is $0.015 per GB a month at Cloudflare R2, **rising to $0.0185; an existing account moves on 15 March 2027** ([pricing page](https://developers.cloudflare.com/r2/pricing/), read 22 December 2026). The replica on Backblaze B2 is [$6.95 per TB](https://www.backblaze.com/cloud-storage/pricing). Together **$0.0255 per GB a month** from March. hushos.com writes both. Our gigabytes are the larger, binary ones, so add 7% to everything below.

Earlier versions of one file that is worked on all the time, with the setting at 1 year (simulated):

| File                                        | Versions kept | Space   | Stored, a month         | Deleted but still on the replica, a month |
| ------------------------------------------- | ------------- | ------- | ----------------------- | ----------------------------------------- |
| Photo, never changed                        | 0             | 0       | 0                       | 0                                         |
| Note, 100 KB, 10 saves a workday            | 221           | 22 MB   | under $0.001            | under $0.001                              |
| Document, 2 MB, 8 saves a workday           | 179           | 358 MB  | $0.009                  | $0.002                                    |
| The same on Free (30 days)                  | 168           | 336 MB  | $0.008                  | $0.002                                    |
| Design file, 50 MB, 20 saves a workday      | 431           | 21.5 GB | $0.55, or $0.51 on Plus | $0.15                                     |
| 1 GB file changed every hour, day and night | 753           | 753 GB  | $19 without a limit     | $5                                        |

**The last column** is there because the replica keeps every deleted object 30 days longer (`REPLICA_UNDO_DAYS`), so that a wrong deletion can be undone. Each gigabyte of versions that ever goes costs $0.007 once, whatever is still kept. The present rule pays it too: a file saved every hour sheds a version an hour today.

The last row is a mail archive or a virtual machine in a synced folder. One such file would fill a Plus drive. So:

- **On a paid plan one file's earlier versions take at most a tenth of the drive's space, and at most 50 GB.** On Free there is no such limit, and age alone decides: a tenth of its space is little, and "every version of the last 30 days" is to hold there. Past that they go in the order of section 1. The newest earlier version always stays, however big, **and so does every protected one**: they stand over the limit, and only a drive that is itself too full takes them (section 3). A 12 GB file that an editor saves over twice keeps the owner's version, though its history is then 24 GB on Plus. On Plus the last row stops near 20 GB, $0.51, as long as one person saves it.
- **A version that goes because of a limit, or to make room, leaves the replica after 3 days, not 30.** Unless another version of the file or a copy had the same bytes: then they keep the 30 of that one. With 30 the limit saves nothing on the replica: 720 GB of leftovers, $5 a month beside the $0.51. With 3 days it is 72 GB, $0.50. Three days are enough to notice a fault in the clearing, and everything else keeps its 30.

Versions use the space of the plan, so nobody can store more than their plan holds, but for the week in section 3. A person with 20 busy documents adds 7 GB, or 23 cents a month with the leftovers. Large files saved often add far more; the limit is there for them. It is also why the setting isn't "until space runs out".

Rows: I estimate 0.7 KB a version in Postgres, and about 1 KB after the identity upgrade, which keeps its large signatures out of the rows. The emptied row of a deleted version stays today for as long as its file does. With this many, they are removed after 90 days, as a deleted file's own row is, unless something still names one: an upload that isn't over, a report, or what waits for a manager's device. Or unless it alone says that a link brought the file; one taken in since late December 2026 says so itself.

### How the rule is built

- **Which files:** a version is marked (`file_versions.retained`) as it is begun or restored while the switch is on, and a save marks the file's earlier ones, guarded for 30 days from when they were replaced: who did that was never written down. From then on the file goes by the new rule for good, whatever the switch says and in the worker too, which isn't told it. A file without a mark keeps one earlier version for 30 days, as before.
- **A save deletes nothing by age.** It writes whose the replaced version was, how long it was the file, and until when it is guarded, all by the database's clock. Only what is over 1,000 goes there. A link's save deletes nothing: at 1,000 `supersede` answers `full`.
- **The worker does the rest** (`clear-versions.ts`), one file in one transaction under the drive's lock, where everything is asked again. The limit of space is looked at once after a person's save, so a smaller plan alone deletes nothing. Whether there is a plan and the space it gives come from one statement and one clock, read once the lock is held; where a plan gives none (its first payment isn't in) no version goes for space. Ages and guards are counted from when the transaction began, which is earlier and so deletes less. Versions past 30 days, monthly ones and files saved over each have a third of a run's time, and a file that can't be judged holds up no other.
- **The database asks for a reason.** A trigger refuses to have a marked earlier version deleted by a statement that doesn't say why. For its age it refuses one that was replaced less than 30 days ago or is guarded, whatever the statement says. So a server from before the rule fails at such a file and loses nothing.
- **In doubt it stays:** a version whose writer isn't known is somebody else's. One that waits for a manager's device is left out of every clean-up. A drive whose owner or plan isn't known isn't judged by month or size. That is a family that never had a plan, and one that has a plan billing can't read. Nor are its members' own files then, whatever they were granted themselves.
- **How long the monthly ones stay** is one row for each drive or family (`drive_version_settings`), a year without one. A shorter time counts a day after it was chosen, a longer one at once. Once a plan ends, what it said holds until 30 days after everybody who is to know was told (section 3). A family's plan ends on one date for its folders and for its members' own files, taken from the plans it had: billing empties its storage row as a plan ends. A server without billing is as on a paid plan.
- **Who chooses, and when.** The owner of a drive, or any manager of a family for all of its folders, asked again under the drive's lock. Every member sees what is chosen and what counts (`version-time`). A choice names the one that was chosen as the person was asked (`shown`): where that is another by now it is refused as `stale` and nothing changes, since what goes was counted beside it. Without a plan nothing can be chosen, since nothing would come of it; what was chosen stays and counts again with the next plan.
- **Until when one stays** (`version-stays.ts`) is worked out from the same rule for whoever looks at the list, a shorter time that was chosen and a plan that ended included. In a month that isn't over a version may turn out to be its last, so its date is "at least". A file's limits or a full drive can take any of them sooner.
- **Before a shorter time is chosen** the server counts what goes a day later because of it, over all of a family's folders. It takes no lock and stops after three seconds; then the question comes without numbers, never with an old one.
- **Every drive has its turn.** The worker looks at drives with monthly versions about 0.5 ms each, and a run goes on after the last drive the one before got to (`drive_rounds`).
- **Known limit.** "Remove earlier versions" goes by the time a version was replaced, in milliseconds. A save in the very millisecond of the last one that was counted, or after the server's clock was set back, may lose the version it replaced with them, as if it had come before the question.
- **Known limit.** Of a file from an "add files" link that was taken in before files said so themselves, every emptied row stays, not one.
- **What an operator granted** is a plan for as long as it runs. What invitations brought is not.
- **Every save, copy and restore names its key** (`key_id`). While the switch is on, an app that doesn't is told to update. Only a file taken in from an "add files" link is still made without: its one version is named by the next key change, and the next save over it names its own.

## 3. Whose space, and when it runs out

Versions count towards the space of the drive they are in: the person's own, or the family's pool. Someone who edits a shared file uses its owner's space, as now.

**Earlier versions only ever use space nothing else needs.**

- `used_bytes` is split in two: **live** (what files are now, the Trash and what waits from "add files" links included) and **earlier versions**, which are the rest. A counter, `present_bytes`, is what files are now. A trigger on the file's row keeps it, so a server from before it can't make it wrong. A drive that hasn't been counted yet is checked as before, by everything in it.
- **An upload is checked against live space only.** It never fails because of old versions, and waits for them to be cleared only at twice the plan's size (below). It isn't credited with the bytes it will replace: until it lands there are two copies, as now. A credit would have to be held by one upload at a time, since several can be open against one file and each may end up beside it as a second file. All it would buy is swapping a big file in a drive that files alone fill.
- **Room is made afterwards**, by the worker, within a minute or so and only once an upload was let in over the allowance: the versions replaced longest ago go first, across the whole drive or pool. Room is owed by the drive or the pool (`drive_room`), never by whoever uploaded: they may leave or delete their account the same minute. It clears about 1,000 versions a minute, each of another file, and more where they are of the same.
- **Only versions a file keeps by this rule go.** One from before the file kept more has its 30 days.
- **An upload through a link makes no room.** For it, earlier versions count, and it is told there is no more room. Otherwise a stranger could upload an owner's history away.
- **A restore moves bytes from earlier versions to live, and the replaced ones the other way,** in one transaction. If that makes live space grow, it takes the same check as an upload, under the same lock: live, plus what uploads under way have reserved, plus the growth. Past the allowance it is refused with "Not enough room", and if live space doesn't grow, never, in an account over its allowance too. A file replaced by a small one, the room then filled, and the big one wanted back is the case that meets it. The old version stays where it is and can still be opened and downloaded. The same in a family's pool.

**What making room never takes:**

| Version                                                           | Protected, once replaced, for |
| ----------------------------------------------------------------- | ----------------------------- |
| A person's that somebody else replaced, by an account or a link   | 30 days                       |
| One that had been the file for a day or more when it was replaced | 7 days                        |
| The newest earlier version of a file                              | 7 days                        |

The first two are `guard_until`; the last is asked when making room. The database asks all three again as a version is deleted (`file_versions_retained`).

This is the part that matters in an attack. If a program encrypts 150 GB of a 200 GB drive, the new files need the room of the old ones. Making room by deleting the oldest would delete the only good copies. With this, the uploads go through **and** the good versions stay for a week, over the plan's size, on us, however many times it rewrites them.

- **What it costs us:** for ransomware in a full Plus drive, 200 GB for 7 days, $1.20, once.
- **The worst case is a second plan's worth for as long as somebody keeps at it.** Two accounts replacing each other's files all month: 200 GB more on Plus, $5 a month, and whatever they shed stays on the replica for 30 days (section 2).
- **It is bounded, and there the promise ends.** The worker clears after the fact and may be behind, so clearing alone is no limit. Under the drive's lock an upload has to wait once everything stored and everything reserved, itself included, would pass twice the allowance: "Making room. Try again in a few minutes." The apps try it again by themselves, as they do for a busy drive. This is the one time earlier versions hold up an upload, and it passes by itself: for an upload that waits, whatever making room never takes goes too, in the order of section 1, a file's newest earlier version among it. Only what a link replaced stays, for as long as it is protected. The row of who owes room says the largest upload that waits, and only until the worker has looked once or as much came in. The worker reads it anew before each file. Whoever still waits asks again within minutes. So no protected version goes for an upload that is in already, or that nobody wants any more. A move is held to twice the allowance with all that it reserves.
- **What was there before an attack is safe up to a second plan's worth.** Such an upload has to fit beside the live files in the first plan's worth, or it is refused and nothing goes. So protected versions only go where earlier versions alone are more than the whole plan. The files as they were before never are: they fitted in it. They could only go for protected versions that stood even longer, as when every file was also saved by somebody else that month. Then those that were the file for the shortest time go first, whether they are the newest or not. In a pool, each part is counted up to a whole GB, so it is up to that much less for each.
- "30 days when somebody else saves over it" is therefore true in every drive that isn't a whole plan over its size, and the security page has to say it so.
- **After the week** a full drive does lose its own overwritten versions. The person has seven days to notice. With room to spare they stay as section 1 says.

What still refuses an upload: files and Trash alone fill the plan. The "Not enough room" dialog then offers the Trash. "Remove earlier versions" leaves it, because it would no longer help.

In a family pool each part's live bytes are rounded up to a whole GB before they are compared, as today, so a refusal says no more about another member. Room is made across the whole pool, longest ago first, until its parts, counted so, fit.

**When a paid plan ends,** versions past 30 days go 30 days after the mail about it, and never without one. Until then the plan goes on counting for space too, with all it gave: the person can upload again as far as the free space goes, checked against live files alone, and nothing goes to make room until the drive holds more than it did on the plan. After that only what there is now counts, whether or not anybody knows what the old plan gave. Beside a new plan the old one counts for 30 days, and before that one's first payment is in, for as long as it takes. Where the old space can't be told, nothing goes for space until then, and uploads are checked by everything in the drive.

- **What an ended plan costs us at most** is its space until its older versions go: 30 days, and however long the mail about it waits. A full Plus drive is $5 a month.
- **Who gets the mail** (`version-notices.ts`): the owner of a drive about their own files, and every manager of a family about its folders. Somebody who left a family gets one about their own files that says nothing of the family. A family member whose own files go by the family's plan gets one about those, so a manager may get two.
- **What it waits for.** The plan's end is written down with the drive or the family (`plan_gone_at`), by a round over all that have or had a plan, also where it ended by itself. The 30 days begin when the last of those people has theirs (`told_at`), so the date in every mail is that day's or an earlier one. A mail that fails is tried again after 15 minutes, 1 hour, 4 hours, then daily. A failure counts against an address only if the provider took another of these mails since that address's last failure. With three that count, and a week after its first failure, an address counts as told. So the provider being away says nothing of anybody, however long it is. On a server that sends few of these mails it can take very long, or for ever, and nothing goes until then. A family nobody manages is never told, and keeps everything.
- **Not while the subscription is live.** A plan's time can run out while its card is still being charged again (`past_due`), or before billing hears that it ended. Nobody is told and nothing goes until then. Then there is one mail, and a late payment before that means none. One that is `unpaid` (Polar's retries ran out), `paused` or `incomplete` gives nothing, so the plan has ended from the day it became that. For a family, billing writes that day down with its storage (`gave_until`). That it is closed later is no second end. Paid or resumed, it is a plan that comes back. A plan without a subscription, such as an operator's grant, ends with its time.
- **A plan that comes back** clears both times, and its end is told anew, also where the worker never saw it. The plan and the person are looked at once more right before each mail, so at worst somebody gets one too many.
- **Where 30 days was chosen nobody is written to:** every version that was there as the plan ended is gone by that choice before the 30 days are over, and the old space counts until then, so none goes sooner for space. A longer time can't be chosen without a plan. If the choice is less than a day old, the longer time before it still counts and the mail goes out. It is looked at once more right before each mail.
- **Where nothing could go nobody is written to:** no earlier version by this rule, asked of all of a family's folders at once with their locks held. A version that comes to be one later was replaced later, and has 30 days from then, or is from before the file kept more and would have gone after 30 days anyway. Nothing moves a version into another drive: a file that is moved is uploaded there anew.
- **A family's plan that ends** leaves its folders with no space at all, so nothing is uploaded and nothing goes. A member's own files, theirs again, go by the family's size as their old space. Those of a member who left, or was removed, go by what the plan gave on that day, or as it ended if that was before. It is written to their own drive as they go (`family_until`, `family_space`), so it stands whatever the family pays for later, while they wait to be let in again, and once the family is deleted for good. After more than one family the larger counts. For whoever left before this was written down it isn't known, and nothing goes there.

**A counter that is wrong** must not delete a version or refuse an upload. Before a run deletes anything, the counters of all the drives concerned are held against their rows. Where they differ nothing goes, an error is logged, and the drive is counted again under its lock, which whatever changes a counter holds as well. The next run goes by that. An upload that would be refused has the drives counted again first, at most once an hour for each.

**The control**, in Account → Storage:

- "Keep earlier versions for: 30 days, 1 year, 10 years". Free shows "30 days", with no choice.
- "Earlier versions, 12 GB. They make room by themselves when you need it." and **Delete earlier versions**, which asks once, with the size, and deletes all of them. All of those it asked about: the storage answer says when the last of them was replaced (`removableUpTo`), the app sends that back (`upTo`), and what somebody saves over in the meantime stays. A server's clock instead would take a save that was under way with it. Released apps send nothing, and there everything goes, as now.
- Choosing a shorter time asks with the number and size that go.
- A file at one of its limits says so in its list: "This file is large or saved often, so fewer versions are kept."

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

### Leave old versions where they are, and carry their keys

**A key change carries one small thing for each past key a file still needs, however many versions it has.** Earlier versions stay as they are, sealed under the key of their time and signed by who wrote them. Only the present version is sealed again, as today.

```
file_versions.key_id         which of the file's keys its record is sealed under: the first 16 bytes of
                             sha256("hushos/drive/key-id/v1" || 0x00 || key)
file_versions.key_epoch      that key's epoch. A re-keyed family record's origin and signature name it, so the
                             record can't be checked without it once the file has moved on

drive_history_keys           one row per file and past key that an earlier version still needs
  node_id, key_id       PK
  key_envelope               168 bytes: 24 || 144, sealed under the file's PRESENT key,
                             past key || sha256(its list's statement) || sha256(the file's upgrade list's statement)
                             || 32 reserved bytes, zeros for a list there is none of,
                             aad ["hushos/drive/history-key", 1, workspaceId, nodeId, key_id, present epoch]
  prev_key_envelope          as before a key change that is running, as the file's own key has it
  listed                     one 32-byte digest per earlier version under this key when it was closed
  signer, signature          over ["hushos/drive/sig/history", 1, "written", ["account", userId, keyVersion],
                             workspaceId, nodeId, ["key", key_id], count, sha256(listed)]
  prev_listed, prev_signer,
  prev_signature             the list before a key change that is running, where that change signed another. An entry
                             names its list, so the two go back together
```

A digest covers a version's id, object, suite, record, signer and signature. An account on version 3 keys signs a list of version 2, whose digests say a little more (`docs/identity-v3-design.md`, section 4, "What is signed").

**A ring, not a chain.** Each past key could be sealed only under the one after it, once. Instead every past key is sealed under the present one, and sealed again at every key change. Three things follow:

- **No key leads through another.** Two key changes with no save between them, or fifty, leave nothing to reach through. A key whose last version goes takes its row with it.
- **A key has a name of its own, not an epoch.** A file can have two keys at one epoch after a move, and a stale device can write a version under a key that is only among the kept ones. The device that uploads says which key it used, and each of those keys gets its own row.
- **The server can check completeness.** The batch must bring exactly one row for each `key_id` its earlier versions name, no more and no fewer. A device can't forget one.

A version from an older app, or from before this, has no `key_id`. The key change's work brings those records whole, the device tries the file's present, previous and kept keys as #679 does, and sends each one's `key_id` back. **There are never many of these.** A save by an older app, which names none, is taken as it is today, and a file keeps only a few such versions: the bound comes with the versions kept longer (section 11, 4). A device may also answer "I have no such key", for a `key_id` that somebody made up: the versions stay, read "Doesn't open", and the walk goes on. Kept envelopes go only once every version is named.

**Why not a wrapped key per version, sealed again each time?** That is what we have now, less the signature, and it has the same virtues as the ring: nothing depends on anything else. It was measured the same way: 7 microseconds to seal one again, so 200 versions of 10,000 files are 14 s, about 400 MB each way and 2,000,000 rows updated under the lock. A file has as many keys as it had key changes in the time its versions cover, usually none or one. So the ring is that idea with each key carried once.

**Why this gives up nothing.** A key change shuts someone out of what comes next. It has never shut them out of the past: they could have kept every old version's content key, and today's design already says that such a person and a colluding server can reopen old versions. The old envelopes now stay on the server in a personal drive too, as origins already do in families (`docs/integrity-design.md`, "What it costs").

**Why files only.** A folder's old key opens the keys of whatever has since been moved out of it. A file has nothing under it but its own records. The server refuses such a row for a folder, and the devices never make one.

**Why the signed list.** Whoever was shut out still knows the old key, so with the server's help they could write a new "old version" and date it last March. The list closes each key, once, in the key change that ends it: a version sealed under a past key that isn't on its list reads "HushOS couldn't confirm this version". Later key changes seal the key again and leave the list and its signature alone: a key has one list; a manager's device may make it anew once, in the comparison after a change by somebody who doesn't manage the family. The new envelope needs no signature: a device hashes the key it opens and compares it with the signed `key_id`. The walking device signs one digest that the server gives it, without fetching the versions. A server that lies at that moment could as well have planted the version the moment before. The digests of versions deleted since stay in `listed`, so the rest still check.

**Why the ring holds the list as well.** Whoever left could also sign a second list for a key they still know, with a planted version on it. So each entry seals the digest of its list's statement beside the key. The rules are those of the identity upgrade note (#690, section 4, "A list for each past key"), and this note has no others:

- **A key change copies both digests as it finds them,** zeros included, whatever lists the server shows. It refuses a file whose past key is served twice, or whose present key is served as a past one. It works out new ones only for an entry it makes itself: the key it ends, or a past key that wasn't in the ring yet.
- **The key that opened a version decides which list it must be on,** never the `key_id` the server sent. A version under a past key must be on the list its entry names. Zeros, no entry or another list: "HushOS couldn't confirm this version".
- **Who may sign a key's list:** the owner, or in a family anybody who is or was a member, since any member may run a key change. **An `upgrade` list** (section 9): only the owner, or somebody who is or was a manager.
- **The entry has its full size from the first day,** also if history ships before the identity upgrade. The third part is then zeros, and no format changes later. So are the 32 reserved bytes, which every app copies as it finds them when it seals an entry again.
- **A device that has the present key never looks at `prev_key_envelope`.**

**What that doesn't stop.** Until the key change reaches the file, whoever left knows its present key and could swap the entry and its list together. That is as long as the server likes, since it hands out the work and can hold one file back. Anyone else with the present key (a viewer, somebody with a link) could seal an entry again for them, with the server's help, and so could a member who runs the key change. What they gain is a wrong date on their own work, since each version still carries its writer's signature. There is one exception: once Ed25519 is broken, a forged `upgrade` list by a former manager could put a version under another name. It needs one of the two ways above as well. A past key that comes back without its entry (section 4, "In #679") rests on the list the server shows and on the member who signed it, who has to be one still. A list says what the server showed that member when they signed it, also where they weren't ending the file's present key.

**Later, not built:** an entry could name in its reserved bytes the keys the file had closed when it was made, sealed with them. An entry that is left out would then be noticed for as long as another is there. An app that doesn't know this carries the bytes along, so what they say stays true of the moment they were written, and zeros say nothing.

What it costs a key change: one signature per file, and one seal per past key. From the table I estimate 0.5 ms on the web, beside 1.1 ms for a file with one version. **10,000 files take about 16 s of processor time whether they have 2 versions or 200**, and a page of work is about 350 KB.

Better besides: an old version keeps its writer's signature. Today a key change in a personal drive turns an editor's work into "Re-locked by you".

### In #679

- **The work and the batch carry the present version only.** `versions` in both becomes that one, and the batch gains the ring: `historyKeys: [{ keyId, keyEnvelope }]`, and `closes: [{ keyId, signature }]` for each key whose versions have no list yet, nearly always only the one it ends. Its digest goes into that key's entry. The check "exactly the ready versions" becomes "the present one, any that have no `key_id`, and exactly the keys the others name".
- **An earlier version that doesn't open no longer matters to a key change.** It isn't touched, carried or marked. "Its parts" in the rule are its name and its present version. The list says "Doesn't open" beside it. This takes away one way to make work for a walk, and the note's "The version before the broken one … there to restore" still holds.
- **A past key the device can't open** goes along as it is, and a version nothing opens has no key named. From somebody who doesn't manage the family the server takes that only where the owner's or a manager's device did it before (`unsupported`), as with a version carried unopened: their app leaves the file to a manager's. From the owner or a manager it takes it, and all that is kept of the file stays for as long as that is so. A key nobody had when it was closed is put in its entry by the first device of the owner's or a manager's that has it, with the digest of the list made then, which that device works out itself, once the list's signature holds and its signer is on the family's member list now (in a drive of one's own: is the owner). Otherwise the key goes in without a list, and the versions under it read "HushOS couldn't confirm this version". A key has one list, and a version that isn't on it stays off it.
- **A file given a key again** (`againAt`, after a member's batch gave it a dead one) gets its ring sealed under the fresh key, from `prev_key_envelope` where the dead one took its place: the work gives the entries from before the change beside the present ones, and the key the dead one ended is ended again, with a new list.
- **A frozen file** keeps its key, so its history stays as it is. Restoring in it is refused `frozen`, as #679 has it.
- **A child put right by relabelling** counts when its name and its present version open.
- **After a change by somebody who doesn't manage the family,** what it replaced is kept until a manager's device has compared it: a file's name, its versions and its past keys. What isn't the same goes back (`docs/drive-design.md`, "What a member's batch replaced"). An earlier version is compared under the key it is under, and one that goes back is sealed under the file's new key.

## 5. What everything else does

| Case                               | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Restore**                        | A **new version** on top, pointing at the same stored bytes. Nothing is swapped, so the version it replaced, and the one restored, stay in the list with their dates, and every version was the file once, from one moment to another. The device seals the record under the file's present key and signs it by the rules of a copy. No bytes move, and it takes no space: a file is charged once for bytes several of its versions share, as live when the present version is one of them. Whether there is room for it to be live: section 3. **It doesn't need the present version**: see below the table. |
| **Move in a drive**                | The history goes along untouched: a move wraps one key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Move between spaces**            | Only the present version, as today. The dialog gives the number: "Its 38 earlier versions are deleted." Bringing them would download and upload every one. **Leaving a space deletes the source for good**, so out of a family folder it asks what deleting asks: section 6.                                                                                                                                                                                                                                                                                                                                  |
| **Copy, save a copy, sealed copy** | The present version only, as today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Shares**                         | An editor sees the history and can restore. **A viewer sees the present version only.** Today a viewer can open the earlier one; a year of drafts is a different thing to hand over. The server enforces it: it never sends a viewer old records, past keys or addresses of old bytes.                                                                                                                                                                                                                                                                                                                        |
| **Links**                          | A visitor sees the present version, on every kind of link, as today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **A cleaned photo**                | Unchanged: shared only while the cleaned version is the only one. "Replace and delete the original" becomes one request that deletes all earlier versions, only while the clean one is present. It is offered only to who may delete every version the file has, the present one included, and that is asked again before the clean one is saved. Anyone else gets "Save as a new file".                                                                                                                                                                                                                      |
| **Family folders**                 | Every member sees and restores. Who deletes: section 6.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Trash**                          | A file keeps its versions there, by the same rule.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Deleting forever**               | All versions and past keys go with the file, and the space at once. `purgeOne` deletes version by version, several statements each: 200 files could mean 200,000 versions in one request. It becomes a fixed number of statements per file, tested by counting them, as #672 does.                                                                                                                                                                                                                                                                                                                            |
| **Reports and holds**              | Unchanged. A report snapshots the version its sender could see, and its bytes stay while a hold needs them, whatever happens to the version. Age or a limit may remove the row; the deletion queue still skips the object. Operators are not given past keys.                                                                                                                                                                                                                                                                                                                                                 |

**Restoring when the present version was removed.** After a report an operator may remove a file's present version alone (editable links note, section 7). The file stays, says "This version was removed", and what came before must come back. So:

- The restore names the version it expects to replace, by its id. It never opens it, asks for its record or its bytes, or refuses because it is gone.
- The device takes the file's key from the file, and the version to restore from its own record. Neither depends on the removed one.
- The removed version doesn't become an earlier version. It isn't listed or restorable, takes no space from the person, and isn't "the newest earlier version" that is kept 30 days: the one before it is. Its bytes stay only for the hold.
- Removing it leaves the others as they are, their protection included.
- A key change of such a file sends its name and its ring, and no version. "The present one" in section 4 is then none.
- **A removed version can't be restored later** either, by its id or through an old app. A removed file as a whole stays as it is today: nothing in it is restored.

### Limits and answers

| What                                                 | Limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /drive/nodes/:id/history`                       | 50 versions a page, newest first, with the past keys that page needs. About 40 KB. The identity upgrade's large signatures are asked for when a version is opened, not in the list.                                                                                                                                                                                                                                                                                                                     |
| `POST /drive/workspaces/:id/versions/at`             | 1 to 200 files and a moment, or 1 to 200 version ids. For each file the version that was present then, its record, and the one past key it needs. About 200 KB.                                                                                                                                                                                                                                                                                                                                         |
| `POST /drive/workspaces/:id/versions/restore`        | 1 to 200 files; each answered for itself; each names the version it expects to replace, removed or not, **and the file's key envelope as the device read it**. Both are checked under the drive's lock. A key change in between, or a move that swaps the key at the same epoch, leaves the version's id as it was and wraps the key anew: the answer is `stale`, and the device reads and seals again. Somebody the file is shared with names it too: they aren't told change numbers. Body cap 1 MiB. |
| `DELETE /drive/nodes/:id/history/beneath/:currentId` | One file's earlier versions, all of them, or 409 and none: where the file was saved or restored since the list was read, or, if the app names how many it asked about, there are more or fewer by now                                                                                                                                                                                                                                                                                                   |
| Listings, the change feed, the device's copy         | The present version only, as today, so they don't grow                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### Apps that know one earlier version

Checked in the code: the phones list every earlier version the server sends. The web shows one, and is always current.

- **Saving** goes on working. A new version from an app from before PR 3 doesn't name its key, and a file keeps only a few of those once more versions are kept (PR 4).
- **The old list route keeps answering with every version**, up to the ceiling. It must not hide the ones an old app can't open: "Replace and delete the original" lists the versions, deletes those, and says the original is gone. If some were left out, that would be false.
- **The new list says whether it is whole.** A viewer is told of every version, as by the old one, until the server is set to carry past keys, and of the present one only after that. An app never takes a version for deleted because a list that isn't whole leaves it out.
- **The new restore route is there only while the server is set to carry past keys** (`DRIVE_PAST_KEYS_ENABLED`). Otherwise it answers as any route the server doesn't have, so no two versions of a file share their bytes on a server that never turned it on. The web app then restores by the old route. What counts and deletes versions knows of such pairs either way.
- **The old restore route ends for a file once it has a past key**: "Update HushOS to restore this version." It swaps two versions without sealing anything, so it could make present a version whose record is under a past key, which then opens for nobody who looks at the file. Until a file has one, released apps restore as they do now. A swapped version was also the file twice, and a row has room for one time. An old app can't make a new version instead, because its record names the version it is for.
- **A key change by an old app** is refused with "Update HushOS" once the server is set to carry past keys (`DRIVE_PAST_KEYS_ENABLED`, `docs/self-hosting.md`). An app says with its requests that it knows them, since no version number tells an open web tab from a reloaded one. While the setting is off, an old app is refused only at a file that has a past key. The web or any updated device finishes it.
- **A release from before past keys** can run on the same database, and change no key of a file that has some: the database refuses it.
- **"Waits here for 30 days"** in an old app is roughly right for the newest and wrong for the rest. Accepted.

The server keeps more than one only while files carry their past keys (`DRIVE_PAST_KEYS_ENABLED`, `docs/self-hosting.md`).

## 6. Mistakes, hostile editors, ransomware

**Two holes exist today, and longer history alone closes neither:**

- An editor someone shared a file with can save over it and then delete the earlier version: `discardVersion` asks only for an editor. The original is gone.
- Any member of a family can delete forever anything in a family folder's Trash, and every earlier version in the folder: `purgeNodes` and `discardSupersededVersions` ask only for a member.

**The rule:** earlier versions are deleted by the drive's owner, or by a family manager. Anyone else may delete only versions they wrote themselves (`written_by`), and a version whose writer isn't known is nobody's. In a family folder, deleting forever and emptying the Trash is for managers. A member may delete forever only what is **theirs alone, all the way down**: they added the item, wrote every version it still has, and the same is true of everything inside a folder, what is in the Trash on its own included. The rest waits its 30 days. Links delete nothing.

**Moving out of a family folder** ends in the same deletion, of everyone's versions, so it asks the same question, when the move begins and again when it finishes (decision 13; `docs/drive-design.md`, "Moves across workspaces"). Where the answer is no, the web says so before the move starts and offers a copy: "Only a family manager can move this out. Copy it instead." The phones show the server's own sentence so far, "Only a family manager can move this out. Copy it, then move the copy."

| Who does harm                                        | What is left                                                                                                                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| You, by mistake                                      | Every version of the last 30 days, then one a month                                                                                             |
| An editor or member, saving rubbish                  | Your version for 30 days, and they can't delete it                                                                                              |
| The same, 1,000 times                                | The same. Theirs stood the shortest and go first                                                                                                |
| Someone with an edit link                            | Every person's version for 30 days, and those a person took as theirs, full drive or not                                                        |
| Ransomware that rewrites files in place              | For 7 days even in a full drive: every version that had stood for a day, and each file's newest earlier one. With room, all of them for 30 days |
| Ransomware that writes new files and deletes the old | The old ones, in the Trash for 30 days. Trash counts as live, so a full drive stops it                                                          |
| Someone with your password or unlocked device        | Nothing: they are you, and can delete it all. A delay on "Delete earlier versions" would help here, and is not proposed                         |

### Putting a folder back to a day

**Not in the first release. The second, on its own.** What must be in the first is what can't be added later: the versions, the protection and the delete rule. The folder screen can come after and still reach back to before it existed.

What it will be: **Put back to a day**, in a folder's menu, for the owner or a manager. Pick a day in the last 30, and a time if you like. Not further back: past that there is one version a month, and files put back to different days of a month don't belong together. The device works out the list and shows it first: "212 files go back to 14 December. 9 come out of the Trash. 40 were added since and stay." Then it runs in batches of 200, can be stopped and taken up again, and does nothing that can't be undone: it restores versions, which adds versions, and takes things out of the Trash. "Move the 40 to the Trash too" is a switch, off.

- No bytes move. 10,000 changed files are 50 requests to read the versions of that moment (`versions/at`), 50 to restore, and 20,000 records to open or seal: some seconds on a computer. The preview needs only the first 50. **The version of a moment is the one that was the file then:** `ready_at` at or before it, and `superseded_at` after it or none. Never simply the next one kept: that would quietly put back something later.
- A file with no such version has a gap there, because of a limit. It is counted and left alone, and so is one where two hold, which only a swap by the old restore in the days before can cause: "3 files couldn’t go back."
- It does **not** undo renames or moves. What we keep of old names is not enough to promise it. The screen says so.
- A file saved by someone else while it runs is left alone and counted.

**"Turn off and undo" for an edit link** uses the same batch with another list, and its rules are in `docs/editable-links-design.md`, section 8, "Turn off and undo". What they need from here:

- A file goes back only to **the exact version the link's save replaced** (`before_link_version`), and only while that one is stored. If it has gone, the file is left as it is. An older version that happens to be kept longer, a month's last say, is never put in its place: the person can choose it in Versions.
- So the batch names, for each file, the version to restore and the one it replaces. It never means "the newest before a date", and the server never picks another one. "Put back to a day" chooses its versions on the device and sends exact ones too.
- That some versions are kept for a year doesn't make undo last a year for every file. Undo counts what is there.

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

Nothing about contents or names. It already sees every upload's time, size and account. New: that a version was restored from another, which of a file's keys each version is under (a hash that says nothing of the key), and the setting. It keeps old bytes longer, so an order that reaches our servers reaches more ciphertext. The security page and the privacy policy change in the PR that switches it on: both say "30 days" for a replaced version now; the security page also about redaction ("an earlier version stays in the file’s history for 30 days"). The app's own words, `docs/drive-design.md` and `docs/editing-design.md` ("one session, one version") change with it.

A redaction or a removed location matters more with a year of history. The default stays a new file, and "Replace and delete the original" deletes every earlier version.

## 9. The identity upgrade

The upgrade makes file signatures hybrid, has them cover the stored bytes, and brings a new content format.

**Which must come first:** #679, then the past keys (section 4), then keeping more versions. The identity upgrade can come before or after the last two.

**Its section 4 has the signed form for names, versions and history alike**, and the rules for files from before. This note doesn't define its own; the arrays in section 4 here show what is covered. If the upgrade is built first, past keys use that form from the start. What matters for history:

- **Two kinds of list, and neither replaces the other.** A key change closes a key, once, with every version under it. The upgrade makes one list per file, of all its earlier versions, under whatever key. A version saved later under the present key isn't on that one, and needn't be: it carries the new signature, and its key's own list comes with the next key change.
- **What each says.** A key's list says the version was there before that key ended, so somebody shut out can't plant one. The upgrade's says an old signature still counts, and is made once per drive. A version is checked against its key's list if the key is a past one, and against the upgrade's if its signature is the old kind.
- **The ring names both.** An entry seals the digest of its key's list and of the file's `upgrade` list (section 4). The device that makes an `upgrade` list writes its digest into the entries already there, in the same request.
- **A restored version** is `resealed` with the `bytes` of the one it came from, as that note says. A suite 3 version restored after the switch stays suite 3.
- **Old bytes stay unhashed**, and old versions keep the format they were stored in, for up to 10 years.

I'd build history first. It is the smaller piece, people see it, and the upgrade then finds the lists already there.

## 10. Tests that must exist

Each fails on something a person or an attacker would notice.

- **Age:** the 30th and the 31st day; the last version of a month, with the worker run late, twice, and on the day the month's last turns 30 days old; months of UTC; a setting made shorter and longer.
- **Not pushed out:** 1,000 saves today, and last week's version is there. Ten saves by a link over a person's file, then one by a person, and the person's versions are there, in a full drive too. The same with two members.
- **The mail:** a plan ending by itself with the worker away for months; a subscription still being charged again as its time runs out, and one billing hears of late; one manager's mail out and the other's not; a plan back between two mails; a run cut off while it sends; an address that takes none, with and without others that do; the provider away for a week; 30 days chosen, for longer than a day and less.
- **Space:** a drive full of files and versions takes an upload; a rewrite of every file in a full drive leaves the version before each; a second and a tenth rewrite; a link's save clears nothing, at the file's space limit and at the drive's, and is refused at 1,000; one file over its tenth, and an owner's 12 GB version saved over twice by an editor, still there; uploads with the worker stopped, held at twice the allowance and let in once it has run; a restore that grows beside an upload under way; the replica's 3 days and 30; five uploads at once against one file in a nearly full drive, each ending as its own file; a big version restored into a drive that files fill, refused, and a smaller one let in; `history_bytes` against the rows after every kind of write; two uploads at once for the last bytes, own drive and pool.
- **Keys, TypeScript and Rust on shared fixtures:** a version opens across 1, 2 and 50 key changes, with and without a save between them; two past keys of one epoch; a batch that leaves out a key a version names is refused; a `key_id` nobody has doesn't stop a walk; a version with none, from an older app; a past key sealed for another file, epoch or drive doesn't open, and one whose hash isn't its `key_id` isn't used; one made for a folder is refused; a version planted under a past key is not confirmed, nor is one on a second list signed for that key, whichever `key_id` the server names; a key change copies both digests though the server shows another list or none; a list with a version deleted since still holds for the others; a family record re-keyed at epoch 5 still checks at epoch 9.
- **Key changes:** the work and batch of a file with 1,000 versions weigh what one with 1 does; two devices; interrupted; #679's dead key given again, frozen file and carried version, each with history.
- **Restore:** the bytes are charged once; deleting either of two versions that share bytes keeps the bytes; a save between looking and restoring is refused, and so is a key change or a repaired key between the two; it survives a key change; the present version removed by an operator, before and after a key change, and the one before comes back; the removed one can't be restored by its id; a batch whose named version has gone leaves that file as it is, with an older version there.
- **Rights:** each delete by an editor, member, manager, paused member, viewer and link; a folder of theirs with someone else's file deep inside; a version whose writer isn't known; a viewer asks for an old version by its id.
- **Putting a folder back:** a moment before, inside and after a gap; a version replaced in that very second.
- **Old apps:** the old list names every version; the old restore, refused; an old app's save, before PR 4 and after; the old batch.
- **Statements counted** for deleting a file with 1,000 versions forever.

## 11. Order of PRs

Each covers the web, iPhone and Android, with the server, the core and the Mac where they share HushOSKit.

1. **Who may delete** (section 6, "The rule"), with `written_by`, which it can't do without. Small, and closes half of a hole that is open today: an editor can no longer delete what they saved over, but two saves still push it out.
   **Then, if released apps cope, 1b:** beside the newest earlier version a file keeps one more, the last that a person wrote and somebody else saved over, for 30 days. Never more than two, so key changes stay as small as they are. It closes the other half against one person; two who take turns can still push it out, until PR 4. If released apps don't cope with a second earlier version, there is no 1b.
2. **#679**, on every client. Already under way.
3. **Past keys:** `key_id`, the ring and its lists in TypeScript and Rust, key changes that carry only the present version, restoring as a new version and the old restore's end, the paged list route. The server still keeps one earlier version.
4. **Keeping more:** the age rule, protection, space and limits, the ceiling of twice the plan, deleting forever in fixed statements, the Versions screen, the setting, the storage page, and every text in section 8. This is the release people notice.
5. **Put a folder back to a day.**
6. **Compare two versions:** images and text.
7. **A manager's look at past keys a member's walk made** (section 4, "Not closed").

**With the editable links note (#686).** PR 4 here brings the version rule, and PR 3 the batch restore that "Turn off and undo" uses. So "Can edit" (E1 to E6 there) waits for both; "Can add files" waits for nothing here. `before_link_version`, undo itself and removing a single version after a report are its own. Its decision 8 and decision 5 here are one decision.

## 12. Decided, 22 December 2026

The owner agreed to all of these.

1. **How long:** 30 days on Free, 1 year on every paid plan, with 10 years to choose, at no extra price.
2. **Which versions:** every one of the last 30 days, then one a month.
3. **Space:** earlier versions use only space that is left, and make room by themselves. An upload never fails because of them.
4. **A full drive** keeps last week's good versions all the same, over the plan's size. This saves someone from ransomware, and costs us at most about $1.20 for a full Plus drive, once.
5. **When somebody else saves over a person's version,** another member or a link, it stays 30 days. That ends only in a drive that is a whole plan over its size, or at 1,000 versions of one file, and never because of a link.
6. **One file's versions:** at most 1,000, a tenth of the plan's space, and 50 GB. Their replica copies go after 3 days. Changed on 28 December 2026 towards keeping more: on Free, no tenth.
7. **Who deletes:** only the owner or a family manager deletes earlier versions and empties a family folder's Trash. Others delete only what is theirs alone. Built in #733.
8. **People who can only view** see the present version, not the past ones. The security page will say that this is the server's rule.
9. **Put a folder back to a day** comes in the second release. The first already keeps what it needs.
10. **Moving a file into or out of a family folder** leaves its earlier versions behind, with the number shown first. For now: it is a real loss, and the alternative is uploading all of them.
11. **Old apps** can't restore a version once we keep more, until they are updated. They can still save over a file.
12. **Before the identity upgrade,** with signed lists for old versions agreed in both designs first.
13. **Moving out of a family folder:** a member who isn't a manager can move out only what is theirs alone. They can copy anything.
