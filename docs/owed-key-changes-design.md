# Key changes still owed, and envelopes worth keeping

Proposed 2026-12-20, revised after review. Nothing is built, and the gaps come from reading the code.

Two gaps in a personal drive:

- **Data loss:** one move by an editor can shut the owner out of a folder for good.
- **A lost key change:** after a share is stopped, an owner's device gives the item new keys. The server keeps no record that this is owed, so a closed tab or a lost phone loses it.

## 1. Writes that replace an envelope the owner needs

| Write                                          | Who                   | What the owner can recover today                                                              |
| ---------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------- |
| Move                                           | Editor, family member | **Nothing.** The item's only wrapped key is overwritten. So is the way into everything inside |
| Rename (name, colour, other attributes)        | Editor, family member | Not the name. The contents' keys are safe, but the item reads as broken                       |
| New version                                    | Editor, family member | The version before, for 30 days. A second upload or a discard ends it                         |
| Restore to the top folder                      | Family member         | Nothing, as a move                                                                            |
| Key-change batch                               | Family member         | Previous envelopes, only until the change finishes                                            |
| A folder's shared documents (share list, tags) | Family member         | Nothing. An unreadable share list ends every share at the next key change                     |

The server can't tell a good envelope from garbage. An honest phone up to 1.15.0, which doesn't name the key's epoch, can do the same by wrapping an old key.

PR 1 covers moves, restores and renames. The rest:

- **New versions** stay as they are. An editor may replace a file's contents anyway.
- **Documents** get a separate, smaller fix: the server keeps the last one a manager's device has opened. In a personal drive only the owner writes them.
- **Batches:** if a family member sends a garbage key for an item, its previous key still opens it until the change finishes, but nothing can be wrapped under the new one, so an honest device is stuck. If that member finishes the change, the contents are lost. This is so today and PR 1 doesn't fix it; a member can delete forever anyway. In a personal drive only the owner sends batches.

### The fix

Before a move, restore or rename overwrites, the server keeps what was there in a new table, one row per item, unless the owner is writing and names the key's epoch.

- **A key:** kept with its epoch and a path of the wrapped keys above it, up to the top folder. Each step is copied at the epoch the child's `parentKeyEpoch` names: the folder's own kept key if it has one at that epoch, else its current envelope, or its previous one during a change. The drive's key alone opens the path, even if the old folder is later re-keyed, moved or deleted forever.
- **Steps are shared:** one row per folder and epoch, dropped when no kept key needs it. So 50,000 items moved out of one folder add 50,000 small rows and one path, not 50,000 paths.
- **A name:** kept with its version, signer and signature.
- **First one wins.** Later writes never replace a kept row, so garbage sent twice can't push out the good one.

The owner's device, meeting an item with a kept row, opens both:

- **Same key, and the name opens:** it confirms, naming the item's change number, and the server drops the row.
- **Otherwise:** it puts the kept key back under the folder the item is in, through the ordinary move. If that folder doesn't open, the item returns to its old folder, or the top one. A name goes back through the ordinary rename. The item then says “Restored after Carol's change”.
- **A different key that opens** is broken too, since what was inside wouldn't open. Anything added under it meanwhile is wrapped again under the kept key first.

In families only a manager's device confirms or repairs, and does so before Replace keys.

- **Kept** until confirmed, repaired or deleted forever, with no time limit.
- **Served** only to the owner or a family's manager, never through a share or link.
- **Key changes:** once `rotateNodeIn` re-keys the item (not a re-wrap), its kept name is dropped in that transaction and its kept key can never be put back: **no repair uses a key whose epoch is below the item's.** Otherwise a stopped Carol's key could return after a 1.15.1 device had replaced it.
    - The kept key itself goes when the change finishes, as previous envelopes do. Dropping it sooner could lose data: if Carol swapped in a different key that opens, an old app re-keys the folder from that one, and only the kept key still opens what is inside.
    - The item can't be moved again before the finish, so the row never shields garbage.
- **Released clients** show the item as broken, as today, until one of the owner's newer devices repairs it. Items broken before this ships stay broken.
- **The server** remembers an item's last place and who changed it until then.

## 2. The record of an owed change

Families have one (`family_rekeys_due`): written as a share or link ends, worked by whoever ended it or a manager, cleared as the item's new key is stored. Personal drives use the same table.

**Families' clearing rule isn't enough here.** A change with target 51 is running. Carol, in a folder not yet reached, makes a subfolder at epoch 10,000, then is stopped. The walk re-keys her folder but only re-wraps the subfolder, whose epoch is above 51. She keeps a key that opens what is in it. Family folders refuse such a subfolder while a change runs; personal drives don't.

**The rule: a row records the drive's epoch counter at the stop, and only a change whose target is above it clears the row.** The counter is read in the select that locks the workspace (`lockForRevocation`, which reads only `ownerKind` now). A second stop raises the number. Families use the rule too.

- **Joined or resumed changes** drew their target before the stop, so they never clear it.
- **A folder made before the change began** can't be above its target: making it raised the counter, and the target is drawn above that, under the same lock.
- **Comparing `due_since` with `started_at` isn't enough.** Both say when a transaction began, not when it got the lock, so a stop that waited can look older than a change it followed.

**The server should not refuse epochs it never gave out.** That would show a grantee the counter, and released apps may draw up to 10,000. The rule makes them harmless.

Ended links must also stop receiving new envelopes in `rotateNodeIn`, as ended shares do.

### What owes one

- **Yes:** a share stopped or link turned off by any client; anything moved out of an owed item, since the change no longer reaches it.
- **No:** a link past its end date (it can be extended); a contact removed (their shares stand until the next change); a recipient's deleted account; an operator's removal. Recipients can't leave a share today.

## 3. Who does it

- The workspace reply and the owner's change feed gain `keysDue`. `/drive/shares/:id/changes` never does.
- **True** when a listed row is over two minutes old and no change is running, or when a running change has changed nothing for two minutes (`last_batch_at`, new).
- It and `/rekeys` share one predicate: what this account can work now. Trashed and parked items are out. A family's top folder is listed for managers, as released apps need, but never sets `keysDue`.
- The stopping device starts when the sharing sheet closes, or ten seconds after the last stop. Any other unlocked device of the owner acts on `keysDue`, outermost items first. Nobody joins a change that is still moving. What can't finish here is tried once per launch.
- **Phones' files stay as a fallback.** An entry holds the grant's id and the item's epoch, and goes when the reply says `recorded`. With no answer, the phone sends the same stop again. On an older server it changes the keys itself, unless the item's epoch is already higher. The web's in-tab list goes.

Deleting forever clears the row. An item in the Trash keeps it, unlisted until restored.

## 4. Items that still don't open

One broken item keeps its change open and blocks every other change in the drive. An editor can plant one on purpose. On the web, 200 of them also hide everything after them.

The owner's device (in a family, a manager's) may **park** an item only when its envelope fails authentication under its parent's key at the item's `parentKeyEpoch`, proved by opening something else with that same key. A resumed walk that tried only the parent's new key would park honest items. No other error parks: not the network, missing trust or a newer format.

- The change closes around it. The previous envelopes above it are saved as a kept path (section 1).
- **It gets an owed row of its own, marked parked,** since it and what is inside still have their old keys. It is tried again only when it changes, another change covers it, or someone asks.
- **If its key opens and only its name or a version fails,** it isn't parked. It and its contents get new keys, and the broken part is carried as it is.
- Anything inside with a kept row is taken out and repaired first.
- The owner sees it in its folder and on the Shared page: “Doesn't open. Its keys couldn't be changed.”, with Try again and Delete forever. Shares, links and their feeds never carry the mark.

## 5. Cost and versions

- Thirty people stopped on one folder is one change, or two if some came after it began. A folder of 50,000 files sends roughly 50 MB (calculated), as today.
- **Apps up to 1.15.1:** their stops write the row and their own new change clears it. One they joined leaves it for a newer device.
- **Migration:** counter and parked columns on the owed table, `last_batch_at`, and the kept table. Old rows clear as before. Past stops get none.
- Deleting the account takes all of it.

## 6. Invariants

1. No one but the owner can make the last good key or name unreachable by a move or rename.
2. A stop and its row commit together.
3. Only new keys from a target above the stop's counter, or deletion, clear a row.
4. An item that wasn't re-keyed keeps a row.
5. No item an editor planted can hold up another's change.
6. A key that a key change replaced is never put back.

## 7. Pull requests

Reordered 2026-12-20: one item whose name alone doesn't open holds up every later change in the drive, so section 4 comes before the record.

1. **Keep what a move, restore or rename replaces:** the server first, then all three clients. The documents' fix follows on its own.
2. **The walk goes past broken items:** done, on the web (#667) and Android (#666).
3. **Carry and park** (section 4): server and all three clients.
4. **The record:** server only.
5. **Acting on it:** web, iPhone and Android together.

## 8. Tests

- A garbage move, twice, then the old folder deleted forever: the owner opens everything. The same with a different valid key, and a garbage name.
- A garbage move racing a confirm keeps the row.
- A valid move, a stop, a re-key by a 1.15.1 client, then a newer device: the old key is never put back, and a later garbage move is still repaired.
- A swapped key, re-keyed by a 1.15.1 client that then gets stuck: a newer device finishes, and everything inside opens.
- A walk resumed under a folder already re-keyed parks nothing honest.
- Carol's subfolder at epoch 10,000, with the change started, joined and resumed: her key opens nothing afterwards.
- A stop that waited on the lock behind a starting change keeps its row.
- Client gone, moved out, trashed and restored, answer lost: each ends with new keys.
- A network error in the walk parks nothing; 200 planted items park, keep their rows, and another item's change runs.
- A grantee's replies carry no kept row, mark or `keysDue`.

## 9. Decided

By the owner, 2026-12-20:

1. **A broken move is repaired without asking,** and the item says so.
2. **Moving an item out of a share doesn't change its keys,** for now: every move would cost a change.
3. **A link reaching its end date owes nothing.** It can still be extended; turning it off owes one.
4. **A phone finishes another device's change on any connection,** mobile data included. It doesn't wait for Wi-Fi.
5. **Nothing is said about keys while a change is owed,** beyond the phones' words when no answer came, and an item in the way that only the person can clear.
