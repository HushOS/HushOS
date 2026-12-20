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
| `tries`         | The most wrapped keys to try. Absent: 20,000                                                                                           |
| `page`          | The server's page (`KeptPage`, `packages/drive/src/api.ts`), without the fields that decide nothing                                    |

Keys and envelopes are base64url without padding. In `page`:

- `items`: what has anything kept. `node` is the item as it is now, `keys` its former wrapped keys, `names` its former metadata envelopes, `needsNewKeys` says a key was put back and no key change has run since.
- `above`: every folder above an item as it is now, in the same shape, its own kept keys and names with it. A folder that is itself in `items` is only there.
- `steps`: the wrapped keys above the kept ones, as they stood. `parentId` is null for the top folder, which is wrapped under the workspace's key: `workspaceId` stands for its parent in the envelope's context, and `parentKeyEpoch` is the key's version.
- `cut`: the server left steps out, because there were too many.

Nothing in a page has an order.

## Verdicts

`expected` has one for each of `page.items`, with the item's `id`, its `changeSeq`, and `keys`: every key it has had at its present epoch that could be opened, each once, sorted.

| `do`      | Meaning                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `confirm` | Nothing is lost. Confirm it with this `changeSeq`                                                                                    |
| `repair`  | See below                                                                                                                            |
| `wait`    | Not now. `for`: `folder` (one above it is repaired first), `key-change` (one has to finish), `trash`, `format` (newer than this app) |
| `stuck`   | Nothing here helps. `what`: `key` (none opens, or nothing says which is right) or `name` (none opens)                                |

A `repair`, in this order:

1. `key`, unless null: its present key isn't the right one.
    - `back` true: wrap the right key under the folder it is in and send it as a move, naming the key's epoch and `changeSeq`, and never `sameKey`.
    - `back` false (family folders only): don't put it back. The key change below opens what is there with it.
    - `out` true: the folder it is in will never open. Move it to the first of `from` that is there and opens, else to the top folder.
    - `from`: the folders the right key was kept from, sorted.
2. `name`, unless null: the metadata version to seal again under the right key, by an ordinary rename.
3. `newKeys` true: an ordinary key change of the item. False: only the name was lost, so read the page again and confirm.

`by` is the one person whose write replaced what goes back, or null when the kept keys name several. `key` or `name` not null means something was restored, which is when the item says so. A repair with both null only gives new keys.

## Rules

1. **Open the drive as it is now first,** from the top down: each folder's present key, and during a key change its previous one, under nothing but the present and previous keys above it.
2. **Then open every wrap under every key its folder has had,** present, previous or kept, each pair once, going on from each new key until nothing more opens. Folders can lead round in a circle, so never climb from an item.
3. **Compare keys as opened,** never envelopes. The same bytes under another folder are another wrap.
4. **A folder is closed** when no key of it opened, or when one of its wraps didn't open under a closed folder. A kept key that doesn't open is garbage only under a folder that isn't closed. When the page is cut, or the tries ran out, nothing that didn't open is garbage.
5. **The right key** is the one that opens the item's oldest name at its present epoch. The first name replaced at an epoch is always kept, so whoever swapped the key and renamed the item left it behind. With no name that opens: the only key there is, or none.
6. **Confirm** when the present key opens through the drive as it is now, every key the item has had at this epoch is that one, no kept key is under a closed folder, `needsNewKeys` is false, and the present name opens. Kept keys from an earlier epoch say nothing.
7. **A folder above the item decides first,** from the top: the first one whose format is newer, whose present key isn't its right one (`wait`, `folder`), which never opens and has no key to put back (the item goes `out`), or which is in the Trash.
8. **In a family folder a key may be put back** only when it leads up to `topKey` at `version`, through no `previous` step and no key of a folder on the page from before that folder's present epoch. Someone removed could plant anything under those.
9. **The name that goes back** is the newest that opens under any of the item's keys. Text this client can't read as metadata doesn't open.
10. A family's top folder may have its previous key sealed under the label of `openPreviousRootKey`. Try that first, then the ordinary one. If its present key isn't `topKey`, refuse the whole page.
