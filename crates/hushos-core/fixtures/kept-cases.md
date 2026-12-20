# kept-cases.json

What the owner's device (in a family folder, a manager's) makes of the keys and names the server kept when someone else's move or rename replaced them. The rules come from `docs/drive-design.md`, "Envelopes kept after a move or a rename". The web's half is `packages/crypto/src/drive/kept.ts` (`judgeKept`), held to these cases by `kept.test.ts` beside it. A Rust half reads the same file and must give the same answers.

- `bun run --cwd packages/crypto fixtures:kept` writes the file. Nothing in it is random, so a run changes only the cases that changed.
- Every expected verdict and key is stated by hand in `packages/crypto/scripts/kept-cases.ts`, never taken from the code under test.

## Input

| Field           | What it is                                                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceId`   | The drive                                                                                                                              |
| `workspaceKeys` | `{ version, key }`: every version of its key this device has                                                                           |
| `family`        | `null` in a personal drive. Else `version`, the one the folder is written under, and `topKey`, its top folder's key by the member list |
| `tries`         | The most wrapped keys to try. Absent: 20,000, or 200,000 when the page has one item                                                    |
| `page`          | The server's page (`KeptPage`, `packages/drive/src/api.ts`), without the fields that decide nothing                                    |

Keys and envelopes are base64url without padding. In `page`:

- `items`: what has anything kept. `node` is the item as it is now, `keys` its former wrapped keys, `names` its former metadata envelopes, `needsNewKeys` says a key was put back and no key change has run since.
- `above`: every folder above an item as it is now, in the same shape, its own kept keys and names with it. A folder that is itself in `items` is only there.
- `steps`: the wrapped keys above the kept ones, as they stood. `parentId` is null for the top folder, which is wrapped under the workspace's key: `workspaceId` stands for its parent in the envelope's context, and `parentKeyEpoch` is the key's version.
- `cut`: the server left steps out, because there were too many.

Nothing in a page has an order.

Some pages are refused whole, with the error a family's top folder with another key than `topKey` gives, and nothing is decided from them. No honest server sends one:

- an id that isn't a lower-case UUID (ids are compared as written, never folded);
- an id named twice across `items` and `above` together, or two folders with no parent;
- the drive's own id as a node, or as a step's `nodeId`;
- an epoch, a version or a `changeSeq` that isn't a whole number from 1 up;
- a kept key of a later epoch than its item's;
- a kept name of the item's present version or a later one, or two of one version.

Folders above that lead round to each other, or to themselves, and one that is missing, refuse nothing: what is in them is `wait`, `folder`. Steps for a folder named nowhere else lead nowhere.

## Verdicts

`expected` is null for a page refused whole. Else it has one for each of `page.items`, with the item's `id`, its `changeSeq`, and `keys`: every key it has had at its present epoch that could be opened, each once, sorted.

| `do`      | Meaning                                                                                                                                                                                            |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `confirm` | Nothing is lost. Confirm it with this `changeSeq`                                                                                                                                                  |
| `repair`  | See below                                                                                                                                                                                          |
| `wait`    | Not now. `for`: `folder` (one above it is repaired first), `key-change` (one has to finish), `trash`, `format` (newer than this app), `alone` (too much for one page: ask for this item by itself) |
| `stuck`   | Nothing here helps, and what is kept stays. `what`: `key` (none opens, or it can't leave a folder that never opens) or `name` (none opens)                                                         |

A `repair`, in this order:

1. `key`, unless null: its present key isn't the right one.
    - `back` true: wrap the right key under the folder it is in and send it as a move, naming the key's epoch and `changeSeq`, and never `sameKey`.
    - `back` false: put nothing back. The key change below opens what is there with every key the item has had.
    - `out` true: the folder it is in will never open. Move it to the first of `from` that is there and opens, else to the top folder.
    - `from`: the folders the right key was kept from, or any of its keys when none is called right, sorted.
2. `name`, unless null: the metadata version to seal again, by an ordinary rename, under the key put back, or else the item's present one.
3. `newKeys` true: an ordinary key change of the item. False: only the name was lost, so read the page again and confirm.

`by` is the one person whose write replaced what goes back, or null when the kept keys name several. `key` or `name` not null means something was restored, which is when the item says so. A repair with both null only gives new keys.

## Rules

1. **Open the drive as it is now first,** from the top down: each folder's present key, and during a key change its previous one, under nothing but the present and previous keys above it.
2. **Then open every wrap under every key its folder has had,** present, previous or kept, each pair once, going on from each new key until nothing more opens. Folders can lead round in a circle, so never climb from an item.
3. **Compare keys as opened,** never envelopes. The same bytes under another folder are another wrap.
4. **A folder is closed** when no key of it opened, or when one of its wraps didn't open under a closed folder. A kept key that doesn't open is garbage only under a folder that isn't closed.
5. **The right key** is the one that opens the item's oldest name at its present epoch, whether that one is kept or the present one.
    - **If that name doesn't open,** no later one is asked, since whoever swapped the key may have written it. With one key, it is the only one there is. With several, none is called right: nothing is put back (`back` false, or `key` null when the present key opens), and the key change opens what is inside with each.
6. **Confirm** when the present key opens through the drive as it is now, every key the item has had at this epoch is that one, no kept key that didn't open is under a closed folder, `needsNewKeys` is false, the page isn't cut, and the present name opens. Kept keys from an earlier epoch say nothing.
7. **A folder above the item decides first,** from the top: the first one whose format is newer, whose present key isn't its right one (`wait`, `folder`), which never opens (no key of it opened at its present epoch, and the page isn't cut: the item goes `out`), or which is in the Trash. A top folder that doesn't open is `folder`: there is nowhere to go.
8. **In a family folder a key may be put back** only when it leads up to `topKey` at `version`, through no `previous` step and no key of a folder on the page from before that folder's present epoch. Someone removed could plant anything under those.
9. **A name goes back** when the present one opens under none of the item's keys, or under another than the one put back: the newest that opens under any of them. A present name under another key is otherwise left to the key change, which keeps who wrote it. Text this client can't read as metadata doesn't open.
10. A family's top folder may have its previous key sealed under the label of `openPreviousRootKey`. Try that first, then the ordinary one. If its present key isn't `topKey`, the whole page is refused.
11. **A page that is cut decides nothing.** The tries running out is the same as cut.
    - With more than one item on it, every item is `wait`, `alone`.
    - With one item, it is never confirmed. If its key and name are known, they go back and new keys settle it: the key change doesn't finish while anything inside doesn't open, so nothing kept is lost. If none of its keys opened, it is `stuck`, and what is kept stays for a later app.

## Why the oldest name can be trusted

Nobody but the owner can make the oldest name open under a key of their choosing.

- **It is sealed together with the key,** by whoever made the item or last changed its keys. If that was an editor, their key is the item's: there was never another.
- **The first rename after that always leaves it behind,** whoever sends it. So someone who swaps the key and renames the item adds a later name, never an earlier one.
- **The owner's device may replace it without a trace** only while the item has no kept key. Every swap leaves one, so the key is then the one the item always had.

An item's versions and children are not asked. An editor can add a version, or move an old child out and in again, under a key of their own, and the server can't show which came first.
