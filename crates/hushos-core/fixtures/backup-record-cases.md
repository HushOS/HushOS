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
                { "who": "person:<account>", "seen": ["<share>"] },
                { "who": "link:<link>" },
                { "who": "family:<group>" }
            ]
        }
    ],
    "families": [{ "id": "<group>", "told": ["<account>"] }]
}
```

- Ids are lowercase UUIDs. `who` is spelled as the server's audience is, so the digest an upload names comes straight from it.
- A field an app doesn't know is kept when it writes. So is a yes to a `who` it doesn't know, which counts for nothing. Anything an older app would get wrong raises `version`.
- The limit is the document's own, 1 MiB. A write that would pass it changes nothing and says `full`.

## Yes

- A yes belongs to the folder, not to a device.
- A person's yes holds while one of the shares it was `seen` on is live. A link's and a family's have nothing more to them than the id.
- **The server makes a share's id, and the yes is saved before the share.** So `seen` is empty at first. An empty one covers its person, and whoever sees the share first names it (`seen` of a `go`, saved with the next write). Ten minutes after the record was last written an empty one goes (`tidy`). That `age` is the server's word (the row's `updatedAt` against the same answer's `Date`) and belongs to the row that was read, so a write made again on a newer row doesn't drop what was just saved there.
- `undone` counts what was taken back, and only that. A yes carries what its question was shown on (`asked`): the record's id and that count. If either is another by now it doesn't stand, and the question is worked out again. The id is there because a new record counts from 0.
- A device that goes, a folder no device backs up to any more and an empty yes that ran out aren't counted. None of them can bring an old yes back: a folder goes only when no device has it, so none is left with a question about it, and a yes to a folder nothing backs up to doesn't stand.

## Reading

`mark` is what the device kept from earlier reads: the newest `version`, the record's `id`, the ones it replaced (`past`), and the version it couldn't use last time (`unread`).

| `state`     | When                                                                                     | A folder others can open | Writes                 |
| ----------- | ---------------------------------------------------------------------------------------- | ------------------------ | ---------------------- |
| `ready`     |                                                                                          | by its yeses             | yes                    |
| `new`       | None, and this device never saw one                                                      | asks                     | a new record           |
| `no-answer` | Nothing came back                                                                        | waits                    | no                     |
| `again`     | It can't be used, for the first time at this version                                     | waits                    | no: fetch it again     |
| `older`     | The same twice: older than this device has seen, replaced, gone, or not the one it knows | waits                    | a new record, if asked |
| `broken`    | The same twice: it doesn't open or isn't a record                                        | waits                    | a new record, if asked |
| `later`     | A later `version`                                                                        | waits                    | never                  |

- A folder only its owner can open goes on whatever the state: the server is told "nobody", and refuses if that isn't so.
- A new record says in `replaces` which ones it was started in place of. A device that knew one of those takes the new one, at any version, and hears that it was `restarted` and by whom: the yeses given before are gone, so it asks, and it puts its own entry back.
- A record that was replaced is never gone by again, whatever its version. The server may have kept it, and what was taken back since would count again.

## The file

Each case has `row` (`"no-answer"`, null for none, or `{ version, document }`, `document` null if it didn't open, and `age` in seconds), `mark`, and the expected `reading`. Some have `checks` (a folder, who can `open` it, the `verdict`), `news` (who in a family the person hasn't been told of) and a `change` with the `write` that follows. `document` is compared as JSON, not letter by letter. `digests` are what an upload sends for an audience (`audienceDigest` in `packages/db/src/drive.ts`).
