# look-cases.json

What a key change does with items that failed in it, from one look at them. The rules come from `docs/drive-design.md`, "Items that don't open in a key change". The web's half is `packages/crypto/src/drive/look.ts` (`judgeLook`), held to these cases by `look.test.ts` beside it. A Rust half reads the same file and must give the same answers.

- `bun run --cwd packages/crypto fixtures:look` writes the file. Nothing in it is random.
- Every expected verdict is stated by hand in `packages/crypto/scripts/look-cases.ts`, never taken from the code under test.

## Input

As `kept-cases.md` has it, pages that are refused whole included, with these differences:

- `page.items`: the items asked for, whether or not anything is kept for them. Each has its `versions` too: `{ id, objectId, contentSuite, contentKeyEnvelope, unopened?, origin? }`. `steps` has the wrapped keys above the items' own envelopes as well, where a folder of theirs no longer has the key one names.
- `origin`, on a node and on a version: the writer's own envelope, where an earlier key change kept it beside the record.
- `known`: folders' keys from an earlier look in the same walk, `{ nodeId, keyEpoch, keys, whole }`. The server leaves out of the page what is kept for those folders and the ones above; the folders themselves, as they are now, are always there.
- `whole` false, or `page.cut`: something was left out, because there was too much. The tries running out is the same.

## Verdicts

One for each of `page.items`, in their order, with its `id` and `changeSeq`.

| `do`     | Meaning                                                                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rekey`  | It gets new keys. `name`: `own` (sealed again), a metadata version (that kept name in its place), or `carried`. `carried`: the versions that go as they are    |
| `freeze` | Nothing opens it. `sure` is false when something was left out that might have                                                                                  |
| `wait`   | Not decided. `for`: `format` (later than this app), `key` (a key of the drive this device doesn't have), `folder` (no key of its folder at the epoch it names) |

On a `rekey`, `again` says that its present envelope opens for nobody and its previous one does: a member's batch gave it a dead key in the change that runs. `partial` says that something is carried and something was left out: what is kept for the item stays.

`folders`, on a case that says it: each folder the page's items lead to, at its key epoch, and whether it is `whole` for the walk's next look. What an earlier look found of a folder still counts, but one that is on a page where the tries ran out, or that is cut, isn't whole any more: what is kept for it may have come again.

## Rules

1. **Open everything** as rules 1 and 2 of `kept-cases.md` do, with the `known` keys as if the page had led to them. They come after the drive's own, in the order listed.
2. **`wait`, `format`** first: a later `envelopeSuite` on the item or any folder above it, or a version in a content suite this app doesn't read.
3. **Its keys** are all that were found at its present epoch. If none was, those at its previous epoch, with `again`. In a personal drive that is `wait`, `key`: only the owner's devices send a batch there.
4. **Under its folder's present key, with the label of the one before.** Where no key of it was found, its present wrap is tried with each key its folder has at its present epoch, in the context of the epoch it names. A released app wrote some that way. One found so counts only if its name (rule 5) and every version open with it, and nothing is carried for it; else it has no key, and rule 5 isn't `sure`.
5. **With no key:**
    - `wait`, `key`, when a wrap under a version of the drive's key that isn't in `workspaceKeys` leads to a folder, at the epoch it is under, that one of the item's own wraps names (present, previous or kept), directly or through others. Every wrap on the page counts, the steps too, and it goes on through a folder that has a key: it may have had another. Only a top folder that has one some other way ends it, having one key at an epoch;
    - `freeze` when a key was found for its folder at the very epoch its envelope names. It doesn't matter what else opens under that key, nor that a kept envelope is under a folder that opens for nobody. An editor can plant either. `sure` is false unless the folder is on the page and a key of it at its **present** epoch was found too, since rule 4 couldn't be tried otherwise. Nor when rule 4 found a key and only the name or a version didn't open with it: its key is there;
    - `freeze` with `sure` false when that key is **past finding**: nothing was left out (rule 9), its folder is on the page with a later epoch than the item names, and a key of the folder at that present epoch was found. The page then has every wrap there is of the folder's key at the item's epoch, none perhaps, and each was tried;
    - else `wait`, `folder`.
    - **Why past finding is safe.** An honest writer took the folder's key from an envelope the server had. That envelope is still there, present, previous or kept, unless a holder's batch gave the folder another key in its place, which it does only where nothing opened it. So whoever sealed the item under a key no wrap leads to is the one who made that key up. A device can't tell that from a page that is cut, where the wrap may be among what was left out: `wait`.
6. **Its name** is `own` when the present one opens under any of its keys. Opens is as in rule 9 of `kept-cases.md`: a valid name, or one refused for nothing but a later app's attributes. **Bytes that decrypt and are no name don't open.** Whoever may edit has the key to seal them with, and the name they replaced is kept.
    - Else the newest kept name of its present epoch that opens. Else `carried`.
    - A marked name never opens, present or kept.
7. **A version** opens when it decrypts under any of its keys and has its suite's length. One that is marked never does. Nothing is kept of a version, so one that doesn't open is carried.
8. **With `again`,** an `origin` that opens counts as the record. Otherwise it is never asked: it is under the key before.
9. **Something was left out** for an item when the tries ran out, the page is cut, or a `known` folder one of its wraps is under, or the one it is in at its present epoch, isn't `whole`.
