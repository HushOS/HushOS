# replaced-cases.json

What a manager's device makes of what a key change's batch replaced in a family folder, sent by somebody who doesn't manage the family. The rules come from `docs/drive-design.md`, "What a member's batch replaced". The web's half is `packages/crypto/src/drive/replaced.ts` (`judgeReplaced`, `settleReplaced`), held to these cases by `replaced.test.ts` beside it. A Rust half reads the same file and must give the same answers.

- `bun run --cwd packages/crypto fixtures:replaced` writes the file. Nothing in it is random, so a run changes only the cases that changed.
- Every expected verdict, question and key is stated by hand in `packages/crypto/scripts/replaced-cases.ts`, never taken from the code under test.

## Input

As in `kept-cases.md`, and always of a family folder. `changing` true: asked in a key change that is under way (rule 7). Absent is false. In `page`, beside what is there:

- `replacedSteps`: more wrapped keys above the kept ones, as `steps`.
- `versions` of an item: the record each of its file versions has now. `unopened`: a key change carried it as it was, so no key here opens it.
- `replaced.keys` of an item: the wrapped keys it had when a batch replaced something of it.
- `replaced.parts` of an item: what was replaced, at most one for each name (`metadataVersion`) and one for each version (`versionId`): the first since the item was last confirmed. `keyEpoch` is the key it is sealed under, `replacedBy` everyone whose batch has replaced it since.
- `past` of an item: a file's past keys, as `judged` in `past-cases.md` has them, but for its `versions`, which are named by `id` alone, as the server has them: the records are those of the item's own `versions`, and one that isn't there is left out. `earlier` on those of `versions` that aren't the file's present one. With them, `signers` and `here` as there.

A page is refused whole for the reasons in `kept-cases.md`, and where one of `versions` or `replaced.parts` is no honest server's: an id that isn't a lower-case UUID, a number below 1, a name's version above the item's, a part that is of a name and a version or of neither, or two for the same one.

## In two steps

`expected` has one for each of `page.items`. Either `verdict`, or:

- `ask`: what the page alone doesn't settle. `key`: the item's present key opens for nobody, and the one it had goes back. `name`: the kept name, with its version, where the one there now isn't the same; `current` false for one given before the present one. `versions`: those whose records aren't the same. Of each part, `opens`: whether the present one opens; `shut`: that it opens with none of the item's keys, every one of them being here; `by`: who replaced it. `unsettled`: something else is kept that nothing can be said of (`key`, `name`, `list` or `unnamed`). `past`: something of its past keys goes back, by one of those named. `within`: the highest folder above that has no key here now.
- `keys`: what the item's own kept key is, and what opens each kept part that is asked about.
- `settles`: for several answers, the verdict of the second step.

`answers.name`: `attested`, that the present name is what its writer signed and that signature holds (somebody who has left wrote it all the same); `holds`, that the kept one's does; `unsure`, that who wrote the one it hangs on can't be told now. `answers.versions`, for each asked version: `present`, `kept` or `neither`, whose content key opens the stored file, the present one tried first; `unreachable`, it couldn't be asked; `signed`, it wasn't asked, since the kept record's own writer signed it, is in the family, and `shut` is true.

## Verdicts

| `do`       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `confirm`  | Nothing is lost. Confirm it with this `changeSeq`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `put-back` | A key change of the item, or of `within`, with the kept `key`, `name` and `versions` in place of the present ones. `name` is a metadata version: the item's present one is sealed again as its writer's, an earlier one is a new name. `by`: the one person whose batch replaced what goes back, or null. `past`: and what the comparison found of its past keys. Then compare it again: it drops nothing                                                                                                                                                      |
| `wait`     | Not now. `for`: `folder` (not all of the way up is here), `key` (one the item had is out of reach), `name` (one given since doesn't open, and it isn't certain that nothing opens it), `signature` (neither name's holds), `unchecked` (it can't be told now who wrote the name), `file` (neither record opens the stored file), `fetch` (it couldn't be asked), `list` (who closed a past key can't be told), `unnamed` (no key here opens an earlier version, or the file has more past keys than a change takes), `trash`, `format`, `alone` (as elsewhere) |

## Rules

1. Open everything as `kept-cases.md` says, with `replaced.keys` as the item's own kept keys and `replacedSteps` as steps.
2. **Compare what the envelopes hold,** byte for byte. A key change seals each record again as it was, so one that was sealed right is the same.
3. **A version's record: the stored file decides,** whoever signed either. A kept one that doesn't open the file is never written. If one file can't be asked, nothing of the item is decided.
4. **The present name.** One that opens with nothing gives way to the kept one. One that opens stays while it is attested, else gives way only to one that holds. While that can't be told, it stays, and so does one that opens with nothing.
5. **A name given since** that opens stands, and nothing kept before it is asked about. One that opens with none of the item's keys, all of them being here, gives way to the newest kept name that opens.
6. What is kept and opens under nothing, with no key on the way to it missing, is no reason to wait. With one missing, the item waits.
7. An item in the Trash, or in a folder that is, waits only if something has to be written, and not in a key change under way, which gives it new keys as well.
8. **A file's past keys** are compared by the rules in `past-cases.md`. An earlier version is compared under the one it is under, whether a key change marked it as `unopened` or not. It is certain that nothing opens it (`shut`) only while no past key is missing here.
9. What an item waits for before anything of it is compared (`alone`, `format`, a page that doesn't reach the top, too many past keys) is said without looking into its past keys. Of several reasons to wait after that the first is said: those of the names and versions, then `key` or `list` of the past keys, then `unnamed`.
