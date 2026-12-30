# past-cases.json

What becomes of a file's past keys (`docs/version-history-design.md` 4): `rings`, in the key change that gives the file a new key; `judged`, on a manager's device after somebody else's key change (`docs/drive-design.md`, "What a member's batch replaced"); `versions`, for a reader of an earlier version. The web's halves are `ring.ts`, `replaced-history.ts` and `past-versions.ts` in `packages/crypto/src/drive/`, held to these cases by `past-cases.test.ts` beside them; the core's are `drive/ring.rs` and `drive/past.rs`, held to them by `tests/past_cases.rs`. How the forms themselves are made is in `history-cases.json`.

- `bun run --cwd packages/crypto fixtures:past` writes the file. Nothing in it is random, so a run changes only the cases that changed.
- Every outcome is stated by hand in `packages/crypto/scripts/past-cases.ts`, and every byte is put together there from the agreed form alone.
- Keys, names, envelopes and signatures are Base64url. A list is the lines of its versions one after the other, 32 bytes each, and the empty text for a list of none.

## Signers

Whose signature may close a key, with every key they have had (`keys`). `linksLoaded` false: one of theirs may be missing here, so a signature that none of them made is not known to be wrong. `unchecked`: nothing can be told of that person now. Somebody who isn't listed may not close a key.

## Rings

In: the file's `history` as the change's work has it, null for a file with none. `kind`: the item's.

- `entries`: the past keys that a list closes. `keyEnvelope` is sealed under the file's key at `keyEpoch`; `ofEpoch` is the past key's own, null where no version says it. Without an envelope, `closed` is the list there is.
- `open`: the keys that end without a list yet: how many versions are under each, the digest of their list, and that list where the server gives it.
- `unnamed`: the versions whose key the server has no name of.
- `keys`: the keys the file has had that are here, the one that ends first, each at its epoch. `keyEpoch` is the file's, `fresh` and `targetEpoch` are what it gets.
- `back`: what a manager's device puts right in this change (the `repair` of a judged past). `leave`: the unnamed versions that this change seals under the new key.
- `goesBack`: the key that ends took the place of a later one.

Out, or `refused`: the name of the new key; for each past key its entry, here as what it `holds`, null where the key isn't here; the signatures on the lists of the keys that end here; and the names given.

1. An entry opens only with a key that the file had at the entry's epoch, and says itself which key it holds. It goes along with all that is in it. One that nothing opens goes along without an envelope, and is never left out.
2. A key ends once: one served twice, or the key that ends served as one that is closed already, refuses the change (`goesBack` allows the second).
3. Every key that ends gets a list, signed by whoever makes the change, and an entry that names it. Where the versions under it are as the server says, its digest is signed as it is; where one was found or left, the list is made anew.
4. A version without a name gets that of the first key here that opens it, or none. It is never put on a list that is closed. One in a suite the reader doesn't know refuses the change, and so does one in suite 4 whose record hasn't that suite's length: no key is said not to open what wasn't understood.
5. A key that was closed without being there gets its entry once it is here, with the list of then if somebody signed that who may. While that can't be told, it stays as it is.
6. An epoch that no version says is read as the file's own.
7. Only a file has past keys: a folder is refused, whatever its `history` says.
8. At most 1,000 past keys, 1,000 lists and 1,000 names go with one file, as many as the server takes. What the work gives is counted before anything is opened or signed.

## Judged

In: `past`, as the server has it: `entries` as above, each with its list and who signed it, `waits` (closed since the file was last confirmed) and `rest` (the lines of versions under it that aren't given); `kept`, the first of each entry that was replaced, `since` where that was itself made since then; `versions`, the earlier ones whose key was named since then, or isn't known. `present` and `had`: the keys of the file that opened here. `missing`: one may not be here. `here`: who is on the member list now.

Out: `repair`, what the file's next change puts right, and `wait`, what the file waits for all the same.

1. A key closed before the last confirmation: its entry holds what the kept one does. One that nobody replaced is right as it is. One that opens with nothing is made again of the file's own kept key.
2. A key closed since: its list has to be signed by somebody who may, and have every version under the key on it. Else it is signed again, unless nothing is under the key any more.
3. A list that no entry here names counts only if its signer is on the member list now.
4. A version named since has to open under the key it is named for. Else it is given the name of the key that opens it, or none.
5. With a key missing on the way (`key`), or while a signer can't be told (`list`), nothing is written. A version that nothing here opens is waited for (`unnamed`) and holds up nothing else.
6. Of a file with more than 1,000 `entries`, `kept` or `versions` nothing is compared, since no change could take what goes back: it waits (`unnamed`).

## Versions

In: a version served with the past key it is under, and the file's present key, null where it isn't here. Out: null for one under the present key; else the key that opens it, that key's epoch, and whether it is `listed`: on the very list that the key's entry names, signed by somebody who may. `unlisted` where it isn't, `unchecked` where that can't be told. A list without a signature is one that nobody signed, whatever is known of its signer: `unlisted`.
