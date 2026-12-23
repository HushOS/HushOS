# backup-record-cases.json

What the apps make of the sealed `backup` record: which of a person's devices back photos up, to which folders, and who they said may see what arrives there. Why there is one is in `docs/photos-design.md` 3.3. The web's half is `packages/crypto/src/drive/backup-record.ts`, the core's is `src/drive/backup_record.rs`. Both read this file and must give the same answers.

- `bun run --cwd packages/crypto fixtures:backup-record` writes the file. Nothing in it is random.
- Every expected answer is stated by hand in `packages/crypto/scripts/backup-record-cases.ts`, never taken from the code under test.

## The record

One sealed document of the person's own drive, kind `backup` (`docs/drive-design.md`, Sealed workspace documents).

```json
{
    "version": 1,
    "id": "<this record>",
    "by": "<the device that started it>",
    "replaces": ["<an earlier record>"],
    "undone": 3,
    "devices": [
        {
            "id": "<device>",
            "name": "Maya's iPhone",
            "to": [{ "space": "<workspace>", "folder": "<node>" }]
        }
    ],
    "folders": [
        {
            "space": "<workspace>",
            "folder": "<node>",
            "yes": [
                { "who": "person:<account>", "seen": ["<share>"], "sharing": "<device>" },
                { "who": "link:<link>" },
                { "who": "family:<group>" }
            ]
        }
    ],
    "families": [{ "id": "<group>", "told": ["<account>"] }],
    "keys": ["<an earlier key of photo tags>"]
}
```

- Ids are lowercase UUIDs. `who` is spelled as the server's audience is, so the digest an upload names comes straight from it.
- `keys` are what this account's `photo` tags were made with before (`photo_tag_key`), oldest first: 32 bytes each in base64url, derived from an account key and never one itself. A record without the field has none.
    - **The key in use is never among them.** A new account key keeps the workspace key this record is sealed under, so whoever had the old one can still open the record. `old-key` names the key in use beside the one it adds, and is refused if they are the same.
    - It adds the key at the end if it isn't there yet, and past eight the first goes. Only the last eight are read, however many another app kept.
    - Where a tag under one counts is in `docs/photos-design.md` 5.2.
    - They are secrets: no app prints the record or what it writes, and in a browser they stay in the crypto worker.
- A field an app doesn't know is kept when it writes. So is a yes to a `who` it doesn't know, which counts for nothing. Anything an older app would get wrong raises `version`.
- The limit is the document's own, 1 MiB. A write that would pass it changes nothing and says `full`.

## Yes

- A yes belongs to the folder, not to a device.
- A person's yes holds while one of the shares it was `seen` on is live. A link's and a family's have nothing more to them than the id.
- **A share counts only if it opens the folder the photo goes into.** Photos go into a folder for each year, and the yes is kept for the backup folder around them. So `open` is worked out for the year's folder: the shares and links on it and on those above it. One on another year isn't in it. Else a yes for a share of 2026 would cover any other share to the same person, in 2027 too.
- The `seen` of a `go` is saved only from a check of the backup folder itself. In 2026 the yes to that year's share covers Sam, and a second share to him, on the whole folder, would be named with it. In 2027 it would then pass for agreed.
- **The server makes a share's id, so the yes is written right after the share, with its id.** An app that ends in between leaves a share without a yes, and the person is asked. No app writes `sharing`, but it is still read: it names a device that is making the share, and only that device goes by the yes before the share is named. To any other, a new share to the same person may be somebody else's, so it asks.
- Ten minutes after the record was last written, `sharing` goes, and the yes with it if it names no share (`tidy`). This only tidies. That `age` is the server's word (the row's `updatedAt` against the same answer's `Date`) and belongs to the row that was read, so a write made again on a newer row doesn't drop what was just saved there.
- `undone` counts every take-back, also of a yes that isn't there: that is a no, and a yes that waited offline must not land after it. A yes carries what its question was shown on (`asked`): the record's id and that count. If either is another by now it doesn't stand, and the question is worked out again. The id is there because a new record counts from 0.
- **`moved` follows a folder to another id.** Moving a folder between My files and a family sends its files again, into a new folder. The app that did it writes `moved`, and every device that backed up to the old one backs up to the new one. The old folder's yeses don't go along, since its shares and links ended. The app names everyone who can open the new place and saves a yes for each in the same write, after `moved`: one that comes before it, or that names the old place, doesn't stand.
- A device that goes, a folder no device backs up to any more and a yes whose share never came aren't counted. None of them can bring an old yes back: a folder goes only when no device has it, so none is left with a question about it, and a yes to a folder nothing backs up to doesn't stand.

## Reading

`mark` is what the device kept from earlier reads: the newest `version`, the record's `id`, whether the person has answered here since the device met it (`agreed`), the ones it replaced (`past`), and the version it couldn't use last time (`unread`).

| `state`     | When                                                                                     | A folder others can open  | Writes                 |
| ----------- | ---------------------------------------------------------------------------------------- | ------------------------- | ---------------------- |
| `ready`     |                                                                                          | by its yeses, once agreed | yes                    |
| `new`       | None, and this device never saw one                                                      | asks                      | a new record           |
| `no-answer` | Nothing came back                                                                        | waits                     | no                     |
| `again`     | It can't be used, for the first time at this version                                     | waits                     | no: fetch it again     |
| `older`     | The same twice: older than this device has seen, replaced, gone, or not the one it knows | waits                     | a new record, if asked |
| `broken`    | The same twice: it doesn't open or isn't a record                                        | waits                     | a new record, if asked |
| `later`     | A later `version`                                                                        | waits                     | never                  |

- A folder only its owner can open goes on whatever the state: the server is told "nobody", and refuses if that isn't so.
- **A device that has just met a record asks once** (`first` of an `ask`): a new device, one that signed in again, and one that was `restarted`. Its mark says nothing of that record yet, so it can't tell an old version, with a yes that was taken back since, from the newest. It asks about everyone who can open the folder, whatever the record says, and in one question for all its folders that others can open. The answer is a yes for each of them and `agree`. A device that starts a record itself doesn't ask.
- A new record says in `replaces` which ones it was started in place of. A device that knew one of those takes the new one, at any version, and hears that it was `restarted` and by whom: the yeses given before are gone, and it puts its own entry back.
- A record that was replaced is never gone by again, whatever its version. The server may have kept it, and what was taken back since would count again.

## What the app does

The library can't see these to it by itself.

- **Adding a folder others can open is a question of its own.** The app names everyone who can open it and saves the folder and a yes for each of them in one write, also where another device backs up there already. `agreed` is said once for a record, so without this the device would go by that folder's older yeses unasked. The folder counts as chosen once the server took the write.
- **A write's `mark` is kept only once the server took the write,** never after `stale`. A write with nothing to send gives its mark at once.
- **Letting somebody in is one yes,** written once the share is there, with its id. The web and the phones do the same (`packages/drive/src/backup.ts`, `Vault+Backup.swift`, `Backup.kt`).
- **Somebody only the device's own sharing list names** has no share a yes could name. The device keeps that answer itself, with the record's id and its `undone`, and asks again when either is another one or the person is given the folder anew. What an upload tells the server names only those the server lists too.

- **A device goes by its entry in the record,** also when another app changed it (`moved`), and never puts the old folder back. `device` writes the whole entry, so it is written only when the person changes something there, on the record as it is then.

## The file

Each case has `me` (the reading device, the phone `11111111-…-01` where it isn't said), `row` (`"no-answer"`, null for none, or `{ version, document }`, `document` null if it didn't open, and `age` in seconds), `mark`, and the expected `reading`. Some have `checks` (a folder, who can `open` it, the `verdict`), `news` (who in a family the person hasn't been told of), `keys` (what the reading gives) and a `change` with the `write` that follows. `document` is compared as JSON, not letter by letter. `digests` are what an upload sends for an audience (`audienceDigest` in `packages/db/src/drive.ts`).
