# Key changes still owed

Proposed 2026-12-20. Nothing here is built.

When a share or link is stopped, the server refuses that person at once. Then an owner's device gives the item, and everything in it, new keys. In a personal drive the server keeps no record that this second step is owed, so a closed tab or a lost phone can lose it.

**Proposal:** use the record families already have (`family_rekeys_due`) for personal drives too.

## 1. What families do today

- **Set:** ending a share or link writes one row (folder, item, time) in the same transaction (`rekeyDue`).
- **Worked by:** the device that ended it, at once; later any manager's device, after a family check (`GET /drive/workspaces/:id/rekeys`). A top folder waits for Replace keys. All three clients do this.
- **Cleared:** by `rotateNodeIn`, in the transaction that stores that item's own new key.

## 2. The rule

`revokeShare` and `revokeLink` write the row for personal drives too.

**A key change answers for every stop that committed before the transaction storing that item's new key, and for none after it.** Both lock the workspace row first, so one always precedes the other.

- **A stop before it:** the new key is never stored for that person, since only live shares are updated. Links need the same check: `rotateNodeIn` updates ended ones too.
- **A stop after it:** writes the row again, which outlives the running change. This closes the "joined" case.
- **Not the rotation's start:** someone stopped between it and the item's turn would cost a second change for nothing.
- **Not the top's batch:** the item may lie deeper.
- **No change number:** the lock already gives the order. One row per item is enough.

## 3. What owes a change

| What ended access                                | Owed?                                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Share stopped or link turned off, by any client  | Yes                                                                                               |
| Link past its end date                           | No. The owner can still extend it, and a key change seals it again. Turning it off later owes one |
| Contact removed                                  | No. Their shares stand; the item's next key change ends them as it stores the new key             |
| Recipient deleted their account                  | No. Nobody stopped them, and nobody can sign in as them                                           |
| Recipient left                                   | No such route exists. One added later should owe                                                  |
| Key change ended a grant it couldn't seal        | No. The new key is stored in that transaction                                                     |
| Operator removed the item                        | No. It can't be restored                                                                          |
| Item moved out of a share; link password changed | Not today, nor here (question 2)                                                                  |

## 4. Who does it

- `GET /drive/workspace` and every page of the change feed gain `keysDue`: there is key work nobody is doing. That means a row over two minutes old, or a running change that has changed nothing for two minutes (new column `drive_rotations.last_batch_at`).
- The device that stopped the share doesn't wait for it. It starts when the sharing sheet closes, or ten seconds after the last stop.
- Any other unlocked device of the owner finishes the running change first, then works the `/rekeys` list, outermost first. Phones do another device's work only on an unmetered network.
- **Several devices:** for the same item, the second is handed the same change, and its batches come back `stale` or `already`. The result is right but the work is doubled, which the two minutes prevent. For another item it gets 409 `rotating` and waits.
- Retries use the web's pauses (30 seconds, 2 minutes, 10 minutes). What can't finish here is tried once per launch.

**The phones' files stay, as a fallback only.** An entry is still written before the stop goes out, and erased when the reply says the server wrote the row (`recorded: true`, new). With no answer, or an older server, it remains and the phone changes the keys itself. That also ends a share whose stop never arrived. The web's in-tab list goes.

## 5. Meanwhile

- **Deleted forever:** the row goes too.
- **In the Trash, or in a folder there:** kept but not listed, since nobody else can open it. Restoring lists it again.
- **Something moved out of an owed item:** the stopped person may hold its key, and the owed change no longer reaches it. So that move, or a restore to the top folder, writes a row for it. Families have this gap today.
- **Shared again:** still owed, as the row doesn't say who was stopped. The change seals the new share.

### Items that don't open

Today one such item keeps its change running for good, which blocks every other change in the drive.

An editor can cause this on purpose before being stopped, since the server can't tell a broken envelope from a good one. On the web a full page of them (200) also hides everything after it; the phones go past. This comes from reading the code, not from running it.

The fix keeps the old key, wrapped under the new one, so nothing is lost and a later app can still read the item:

- **Its key opens but its name or a version doesn't:** it and everything in it get new keys. Otherwise one broken name on a folder would shield all its contents.
- **Its key doesn't open:** it is set aside with what is in it, and the change finishes. Nothing new may be put in it, and the next change tries it again.

## 6. What people are told

- **Stopped:** that the person can't open it any more, as now. Nothing about keys while the server holds the record.
- **No answer came:** the phones' present words.
- **An item set aside:** once, “Something in “Trip” doesn’t open, so its keys couldn’t change.”

## 7. Cost

- **Many stops:** thirty people stopped on one folder is one change, or two if some came after its turn; the web makes thirty today. Separate items take one each, except those inside another.
- **50,000 files:** 250 batches, at least 500 requests, and roughly 50 MB sent, more received (worked out from envelope sizes, not measured). Every other device then reads 50,000 changed rows, and moves out of the folder are refused until it ends. That is so today.

## 8. Versions and privacy

- **Apps up to 1.15.1** ignore `keysDue`. Their stops write the row and their changes clear it correctly, because the server does both. If one joins too late, the row waits for a newer one.
- **Older server, newer app:** phones behave as now. The web ships with its server.
- **Migration:** add `last_batch_at`, and two columns on `drive_nodes` for section 5. The table keeps its SQL name, since renaming it would break the old server during a deploy. Shares stopped before the upgrade get no row.
- **What the server learns:** nothing. It already holds when each share ended, its key epoch and the item's. The row names no person.
- **Kept** until the keys change or the item is deleted forever. Account deletion takes it with the workspace.
- **It assumes an honest server**, as stopping a share already does.

## 9. Families

One mechanism. Who may do the work, and Replace keys for a top folder, stay as they are. Families gain the rest: moved items, the order, and items that don't open.

## 10. Invariants

1. A stop and its row commit together.
2. Only storing the item's own new key, or deleting it forever, clears the row.
3. No new key is stored for a grant already ended.
4. What leaves an owed item is owed itself.
5. Any unlocked device of the owner can finish without having seen the stop.
6. No item can hold up another's change.

## 11. Pull requests

1. **Web goes past items that don't open**, as the phones do.
2. **Server:** rows, moves, deletion, list order, `keysDue`, ended links. Released apps see no difference.
3. **Web, iPhone and Android together:** act on `keysDue`, the pause, the smaller phone file, the words. The Mac app has no sharing.
4. **Items that don't open:** core, server and all three clients. Until then, one still blocks later changes.

## 12. Tests

| Way of losing it                          | Test                                                       |
| ----------------------------------------- | ---------------------------------------------------------- |
| Tab closed or account locked              | A second client that never saw the stop finishes           |
| Change left part done                     | After two minutes another client finishes                  |
| Stopped after the item's turn             | The row outlives the running change; the key changes twice |
| Stopped before its turn                   | One change, and no envelope stored for them                |
| Old client or lost phone                  | Stop by the route alone; a new client finishes             |
| Batch refused                             | The row stays                                              |
| Child moved out first                     | It gets a new key                                          |
| Trashed, then restored                    | Not listed, then listed                                    |
| Answer lost                               | The phone's entry stays, and its change ends the share     |
| 200 broken items, or a broken folder name | The rest gets new keys, and another item's change runs     |

A 1.15.1 client's own change must also clear the row.

## 13. Questions for the owner

1. Set aside an item that doesn't open, or make the person delete it first? _Set it aside, or an editor can block key changes on purpose._
2. Should moving an item out of a share change its keys? _Not now, though keys the person kept still fit it: every move would cost a change._
3. Should a link reaching its end date owe a change? _No, it can still be extended._
4. May a phone do another device's change on mobile data? _No, wait for an unmetered network._
5. Say nothing about keys while a change is owed? _Yes: there is nothing to do about it._
