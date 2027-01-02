# Drive: tree, content encryption, and transfers

This document fixed the shape of HushOS Drive before code was written, the way `opaque-auth-design.md` fixed authentication. It stays the reference for what remains.

It builds on what exists:

- independent workspace keys with per-member grants;
- `workspace_storage` with `used_bytes` and `reserved_bytes`;
- storage entitlements written by billing;
- a pg-boss worker.

Everything below the workspace key is new.

## Status

Content suite 3 is current: suite 2's layout (the thumbnail sealed into the object, the plaintext size in the version envelope) padded to a Padmé bucket. Suites 2 and 1 are read but never written.

Writer signatures, share suite 3, identity succession and the settings key are specified in [integrity-design.md](integrity-design.md), whose API contract the server implements. Where this document and that one differ, that one is current.

The code lives in `packages/drive`, `packages/db/src/drive.ts` and `packages/crypto/src/drive/drive.ts`.

### Implemented as designed

- **Tree, upload protocol and journal, download path.**
    - Downloads stream through the app's own service worker at `/hushos-download/`.
    - They fall back to the File System Access API and then to a blob.
    - They bundle folders and selections as store-only zips with `client-zip`.
- **Previews** for images, PDF (pdf.js over a range transport), text and media.
    - Media plays through the same service worker, rather than through Media Source Extensions.
    - The service worker serves a player page and answers the element's Range requests from chunks the page decrypts.
    - So every container the browser can play works, and no codec parsing is needed.
- **Markdown and code.**
    - Markdown renders through the data-only CommonMark path below: remark to a sanitised hast tree to React elements, raw HTML dropped, links opened only on click, images named and never fetched.
    - Code highlights through Shiki, loaded on first use with per-grammar chunks and the JavaScript regex engine.
- **Office documents** preview on the device. Each renderer loads on first use, up to 32 MiB.
    - Word: through mammoth to HTML that is parsed to a tree and sanitised like Markdown output.
    - Spreadsheets (and CSV or TSV, decoded as UTF-8): through SheetJS to a clipped table with sheet tabs.
    - Presentations: as a text outline in slide order, since nothing lays a slide out faithfully in a browser.
- **Thumbnails.**
    - The uploader renders a 256-pixel WebP under 64 KiB for images, a PDF's first page and a video frame.
    - It is encrypted under the derived thumbnail key as a one-chunk object with its own nonce.
    - It is uploaded through begin, parts and complete with `purpose: thumbnail` after the content publishes.
    - `GET /api/drive/thumbnails?versions=` hands back presigned URLs for up to 100 versions.
    - Thumbnails are decrypted in the worker and kept only in memory.
- **Conflicted uploads** attach as described: the same node for an epoch race, a sibling conflict copy for a version race.
- **Copy** within a workspace: for files by the server, for folders by the client walking the tree.
    - A file's earlier version can be listed, downloaded, restored and discarded early.
    - Each live version pays for the thumbnail it references as well as its object.
    - So a copy that shares both is charged for both and refunded for both.
- **The client header.**
    - Every Drive request carries `HushOS-Client: name/version`.
    - `DRIVE_CLIENT_MINIMUMS` sets the floor per client name, refused with 426.
- **Contact pins**, ahead of sharing.
    - A person looks another up by email, and sees the fingerprint of the identity encryption and signing keys the server served.
    - They pin it into a settings document.
    - Since integrity-design.md, that document is sealed under a random settings key wrapped under the account root. (It was a key derived from the identity private key, which a succession would strand.)
    - A later lookup that returns a different key is shown as a warning to accept, never applied.
- **Operators**: a `role` on the account, granted from the command line only, with a management overview that lists the audit's missing objects.
- **Shares to accounts**:
    - `drive_shares` rows, with the node key sealed between identity keys.
    - Authorization moved into the walk on every node-addressed route: member, else the nearest live share's role, else 404. Too low a role is 403.
    - A grantee's listing is cut at the share root.
    - Editors' uploads and epochs are drawn in the owner's workspace.
    - Epochs in a personal drive, the owner's and an editor's alike, are always 1 to n (`allocateKeyEpochs`), with the counter raised to at least n, never the counter itself. Drawn from it, an editor could count the owner's activity by asking, or from the epochs of the owner's nodes in the share.
    - A new node there is held to that cap (1 to 10,000, `LOW_EPOCH_MAX`), not to the counter, which is raised to cover it in the same transaction. Held to the counter, which writes are accepted would tell an editor where it stands.
    - An editor's writes come back without the owner's `changeSeq`, as reads do (`viewFor`).
    - A move is refused unless both ends lie in the same share.
    - Revocation is live.
    - The recipient opens the envelope only with a pinned granter key:
        - a share from someone not yet pinned stays shut until the recipient adds them and compares words;
        - a served key that differs from the pin is refused.
- **Links**:
    - `drive_links` rows, keyed by the hash of a path token the client mints and shows once.
    - The node key is sealed under BLAKE2b("hushos/drive/link/key/v2" || secret || argon2id(password, salt)) with the link's context.
    - The derivation's version is kept on the link (`kdf_version`). Every reader refuses a link of an older version, so a later derivation replaces an earlier one rather than sitting beside it.
    - A password is at least 8 characters, since whoever holds the URL can try passwords offline.
    - A password goes into the stretch in Unicode NFC, as an account password does, so an accent opens the link however the visitor's keyboard makes it. Links from before took the characters as they were typed: a visitor's device tries NFC, then the characters as typed, then NFD. A password without accents is one try.
    - Viewer-only; expiry capped at a year; revocation; a use count.
    - Visitor routes under `/api/drive/links/:token/*` require no session, are bounded per address and per token, and authorize exactly the subtree beneath the linked node.
    - The page at `/s/<token>#<secret>` opens the key in the worker under no account.
    - A signed-in visitor or a share's grantee can save a copy into their own Drive. That re-encrypts each file under their own keys rather than carrying the sharer's.
- **Link ids and tokens are client-generated**, because:
    - the id is sealed into the envelope's context;
    - the secret and token are also sealed under the node key (`secret_envelope`, opaque to the server) for the owner.
    - That is what lets a link be shown again, re-sealed with a different password, or given a new expiry without changing the URL.
- **Rotation on revoke**:
    - `drive_rotations` and the parent-first work query.
    - `prev_key_envelope`, with a `prev_key_epoch` beside it, since the previous envelope's context binds the previous epoch.
    - Re-sealed shares carry `prev_share_envelope` until the finish.
    - Links are re-sealed from the password key the owner's sealed copy now keeps. A password link from before that cannot be re-sealed and is stopped.
    - Moves out of the subtree are refused while it runs.
    - The client drives it from the owner's device after every revocation, and resumes an unfinished one on the next open.
- **Change feeds**:
    - `GET /api/drive/workspaces/:id/changes` is a range over `change_seq` with tombstones.
    - `GET /api/drive/shares/:id/changes` is filtered by the walk and merged with `drive_share_events` written by moves across a share boundary; 410 on revocation.
    - The web app polls both while visible and refetches only the folders a change touched, in place of a sync engine's cursor.
- **The queued-upload journal.** The upload journal keeps a row per queued file from the moment it is queued, so a reload forgets nothing that was waiting.
    - Its rows are not sealed. Until an upload finishes, its file name, parent folder name, size and chunk digests sit in IndexedDB in the clear, through a lock too.
    - Signing out deletes the database.
    - A copy of something shared (which has no file on disk) stashes its bytes in the origin private file system, under a name the journal records:
        - the stash is sealed with AES-256-GCM by the crypto worker under a key derived from the account key (`hushos/stash/v1`, with the user id; `@hushos/crypto/stash`);
        - the key never leaves the worker and is never stored, so the stash is ciphertext a locked browser can't open;
        - an explicit lock (Lock on this browser, signing out, a password change, in any tab) deletes the stash;
        - a tab closing or reloading keeps it, since resuming is what it is for;
        - a restored copy continues on its own once unlocked;
        - one whose stash is gone is reported lost with the reservation released, never offered a file picker.
    - While a copy uploads, its bytes are never a Blob (which a browser short of memory may page to its own temporary storage):
        - the engine takes an in-memory byte source beside `File` (`MemoryFile` in `@hushos/drive/transfers`);
        - its buffers move to the crypto worker the first time the upload reads them, transferred rather than copied;
        - they are zeroed there when the upload settles; a lock ends the worker and them with it.
    - A copy carries its source's own thumbnail, so nothing renders one from its plaintext.
    - A file the person chooses is still read through its `File`, which the browser already has on disk.
    - Where the browser has no usable private file system (Safari's private windows, for one), a copy has no stash:
        - once its bytes have moved to the worker, a lock or a reload loses it, and it is reported lost ("Save it again");
        - keeping a copy of the bytes in the page for that case would bring back the Blob this avoids.

### Where the implementation differs from the design below

- **Purge fan-out.**
    - A person's request purges the one node.
    - The worker's `drive.purge` sweep fans out to descendants one level per pass, rather than a per-request `drive.purge-subtree` job, so the web app sends no jobs.
    - Empty trash purges roots in batches of 100 per request, with the client calling until none remain.
- **Report key escrow** goes to the operators' own identity keys rather than to a separate moderation key. So there is no key to generate or keep offline, and an operator opens a report under the identity they already hold.
    - There is one envelope per current operator:
        - 1224 bytes, a hybrid seal with an ML-KEM-768 ciphertext beside the X25519 box;
        - an operator with no KEM key yet is refused rather than sealed to. The 112-byte box to the X25519 key alone (suite 1) is no longer made or taken: the server answers a new one with 409 "Update HushOS to report this". One stored before still opens for its operator.
    - The report snapshots the reported subtree (up to 2,000 live nodes), so it outlives the owner's deletions.
    - The deletion outbox skips objects an open or held report names.
    - An operator's removal trashes the node beyond the owner's restore. It covers everything in it: none of it can be restored on its own, no share or link opens any of it, and the shares and links on any of it end. The server still gives the owner, or a family's members, its files and their versions, as for anything in the Trash.
    - Suspension ends the uploader's sessions.
    - The worker copies reported objects to an optional evidence bucket, and deletes those copies after a dismissal without a hold.
    - The copy is verified:
        - the worker reads the object in 64 MiB parts and sends each with its SHA-256 (a single put below that size, a multipart upload above it);
        - the store checks the digest, which a bucket under Object Lock also insists on;
        - a report whose copy failed is tried again on the next run, with the reason in the worker's log.

### Worker jobs as they run

| Job                    | Schedule and behaviour                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drive.expire-uploads` | As designed                                                                                                                                                                                                                                                                                                                                                            |
| `drive.delete-objects` | As designed                                                                                                                                                                                                                                                                                                                                                            |
| `drive.replicate`      | Every five minutes, and `drive.replicate-large` every minute beside it for objects over 64 MiB. A copy that was cut off goes on where it stopped; see [Backups](#backups)                                                                                                                                                                                              |
| `drive.purge`          | Trash and superseded versions past 30 days, tombstones past 90                                                                                                                                                                                                                                                                                                         |
| `drive.audit-usage`    | As designed                                                                                                                                                                                                                                                                                                                                                            |
| `drive.audit-objects`  | Nightly, least recently confirmed first; `drive.audit-replica` weekly when a replica is configured. A primary copy the replica still holds is copied back rather than reported, also over one of the wrong size, unless a report holds that. In content suite 4 only as [Backups](#backups) says, and `drive.repair-objects` puts damaged ones right, nightly after it |
| `drive.orphan-sweep`   | A bounded page of the bucket nightly, continuing from a stored cursor; paused by `DRIVE_ORPHAN_SWEEP_PAUSED_UNTIL` after a restore. Then the copies begun at the replica and never finished: ended after a day once nothing owes them, after a week in any case. Then a count of what the replica holds that nothing names (`leftAtReplica`)                           |
| `drive.tier`           | A no-op unless `STORAGE_COLD_CLASS` names the provider's class; a read warms an object back on the next nightly pass, not on the request                                                                                                                                                                                                                               |

### Goals for the first release

- Upload, download, rename, move, copy, trash and restore of files and folders inside a personal workspace, with content and names unreadable to the operator.
- Quota enforced before bytes move.
- Transfers that survive a closed tab.
- Previews of images, PDFs, text and media, because they are client work on top of ranged reads.

Sharing is designed here and built second.

Version history, search, and desktop, mobile, file-system and command-line clients come after. The design leaves room for each and says where.

## Key hierarchy

```mermaid
flowchart TD
    A[Account key] --> G[Workspace grant]
    G --> W[Workspace key]
    W --> R[Root folder key]
    R --> F1[Folder key]
    F1 --> F2[Folder key]
    F1 --> N1[File node key]
    F2 --> N2[File node key]
    N1 --> C1[Content key, one per object]
    N2 --> C2[Content key, one per object]
```

- Every node in the tree, folder or file, has its own random 32-byte **node key**, wrapped under its parent's node key.
- The root folder's key is wrapped under the workspace key.
- A file's node key encrypts its metadata and wraps the **content key** of each of its versions.
- The content key encrypts the bytes of one stored **object**.
- Several versions may point at one object when a file is copied.

Nothing below the workspace key is derived from anything else, so:

- moving a node rewraps one key, and no descendant or ciphertext is touched;
- rotating an account root rewraps one grant per workspace, as today;
- sharing a folder is granting its node key, sealed to the recipient, and the sharing section says exactly what revoking it costs and what it cannot undo.

The client generates every node id, version id, object id and key. The server never sees a key, a name, or a plaintext byte.

## Envelopes and contexts

- All envelopes use envelope suite 1 from the authentication design: XChaCha20-Poly1305-IETF from libsodium with a random 24-byte nonce and JSON associated data.
- UUIDs are lowercase.
- `epoch` and `version` are positive integers.

```text
nodeKeyEnvelope
  key   = parent node key (root: the workspace key)
  nonce = random(24)
  aad   = ["hushos/drive/node-key", 1, workspaceId, nodeId, parentId, parentKeyEpoch, keyEpoch]
  body  = XChaCha20-Poly1305(nodeKey, key, nonce, aad)        // 48 bytes

metadataEnvelope
  key   = node key
  nonce = random(24)
  aad   = ["hushos/drive/node-meta", 1, workspaceId, nodeId, metadataVersion]
  body  = XChaCha20-Poly1305(UTF8(JSON metadata), nodeKey, nonce, aad)

versionEnvelope (content suites 2 and 3; 3 is written, see integrity-design.md)
  key   = node key
  nonce = random(24)
  aad   = ["hushos/drive/content-key", suite, workspaceId, nodeId, versionId, objectId]
  body  = XChaCha20-Poly1305(contentKey || u64be(plaintextSize) || u32be(thumbnailBytes),
                             nodeKey, nonce, aad)                       // 60 bytes; 84 with the nonce

contentKeyEnvelope (content suite 1, read but never written)
  aad   = ["hushos/drive/content-key", 1, workspaceId, nodeId, versionId, objectId]
  body  = XChaCha20-Poly1305(contentKey, nodeKey, nonce, aad)          // 48 bytes; 72 with the nonce

thumbnailKey = crypto_kdf_derive_from_key(32, 1, "hushthmb", contentKey)   // libsodium KDF, never the content key itself
```

### What the version envelope carries

The version envelope is the one sealed record a version has. It carries everything a reader needs that the server must not hold:

- the content key;
- the plaintext size;
- the length of the thumbnail that sits at the end of the object, zero when there is none.

It names the object it is for, so the server cannot point a version at any other object encrypted under the same key.

The plaintext size and the thumbnail length live here rather than on the object row, because the server could derive from them what it must not learn:

- With the plaintext size in the clear, the difference between it and the stored size says whether a thumbnail is present.
- A thumbnail is only made for an image, a PDF or a video, so its presence is the file's kind.

The thumbnail is encrypted under a key derived from the content key for that one role.

- A server that reframes the object cannot hand a reader the thumbnail as the file or the file as the thumbnail: the file's key does not open it.
- Nothing about the thumbnail is a server-side pointer. It is bytes of the object, described only inside the envelope.

### Epochs and what the associated data binds

- The root folder's node-key envelope uses the workspace id as `parentId` and the workspace key as the wrapping key.
    - Its own `keyEpoch` comes from the workspace's node-key counter like every node's.
    - Its `parentKeyEpoch` is the workspace key's epoch, which the account layer owns and rotates on its own schedule.
- The two counters never mix: one numbers node keys, the other the workspace key. Every row carries both numbers with those meanings.
- `parentKeyEpoch` is in the associated data because a reader chooses between a parent's current and previous key by that number, and the choice must be authenticated with the rest.
- `parentId` is bound into the key envelope because a move rewraps anyway.
    - It is left out of the metadata envelope so that a move never re-encrypts metadata and a rename never rewraps a key.
- The server owns `created_at` and `updated_at`; the client does not put timestamps into metadata to bump them.

### Metadata

Metadata is a JSON object:

`{ "name": string, "mime": string | null, "size": number | null, "modified": string | null, "attributes"?: { [key: string]: string } }`

#### Size and modified time

- `size` is the plaintext size and `modified` the source file's mtime, both informational.
    - A client shows `modified` as when the file changed, unless `size` isn't the current version's: then both are another version's (an earlier one was restored, or somebody who may not seal the record saved one), and the server's `updatedAt` counts. The web and the phones have the same rule.
    - A new version from somebody who may seal the record brings both with it. A rename that finds them to be another version's seals the current one's.
- The version envelope is what a reader trusts for the size of the bytes it decrypts.

#### Names

- Names are limited to 255 UTF-8 code points and may not contain `/` or be `.` or `..`.
- The client enforces this because the server cannot see them.
- Nothing is sealed that would not open again:
    - a lone surrogate in the name, `mime`, `modified` or an attribute is refused at seal (a name typed with one is refused with a message);
    - a name the platform hands over (a `File`'s, a dropped folder's, which on Windows may hold one) is made well formed first, each lone surrogate becoming U+FFFD.
- Two siblings may have the same name. The server has no way to prevent it, and the client shows both.

#### Attributes

`attributes` holds plain data a feature keeps on a node, such as a folder's colour, as string keys to string values.

- Keys match `^[a-z][a-z0-9_-]{0,31}$`.
- There are at most 32 of them.
- Every value is a string (well-formed Unicode).

#### Record limits

These hold for every metadata record, with attributes or without.

- The whole plaintext stays within 4096 bytes before padding.
- A record that breaks any of these, or the attribute rules above, is refused, when sealing and when opening, and never trimmed. So is:
    - plaintext that is not UTF-8 (or starts with a byte order mark);
    - any object in it that names a key twice, escapes decoded;
    - any string in it, key or value, unknown fields included, that holds a lone surrogate (`"\ud800"`).
- JSON parsers disagree on which of two equal keys wins, and Rust cannot hold a lone surrogate, so neither twin reads one.
- A pair written as escapes is one character and opens.
- No attributes is written as no field at all. So such a record seals exactly as it did before attributes existed, and one that has none opens with none.
- Keys are written in sorted order, so the web and the core write the same bytes for the same record.

Every client carries every attribute through unchanged whenever it seals a record again, the keys it does not know included:

- a rename;
- a copy (a file, or a folder and everything in it);
- a save of a copy;
- a move between spaces;
- a rotation;
- a new version's re-signed record and its "keep both" copy.

New plain data goes into `attributes`; a top-level field no client knows is still dropped on the next save.

One attribute is sealed itself and belongs to the bytes, not to the node: `photo`, what the stored bytes say of when and where a picture was taken, with a fingerprint of the file (`packages/crypto/src/drive/photo.ts`, `docs/photos-design.md` 5.2).

- It is under a key made from the version's content key, and bound to the workspace and the stored file. So it opens for whoever can open the file, a copy inside the space keeps a value that opens, and one left on a later version or another file doesn't open and counts as none.
- The web seals one for every new file, a photo or not, always 230 characters long. A new version brings one too, saved by the owner, someone who manages the family, or whoever sealed the file's present name: that record is sealed again with the new value and goes in with it ("Complete"). Anyone else's save leaves the old value. A picture's or a video's later save in the same editing session brings its own; a document's brings none, and the one of the session's first save stays, as does the old value after a resumed upload. Neither opens, and both count as none. If the browser can't load right then whose signatures count (this person's settings, a family's member list), it can't seal the record: signed as re-sealed for that, the file would keep the mark for good. A save that takes a time or place out of a photo is then refused, before anything is sent where that is known by then and with nothing published in any case; so is one whose file or folder got a new key while it went up, since what is published then goes without a record. Any other version goes up without its record: the browser notes the sealed value it owes and puts it into the record after a later look at the feed, unless the file has a newer version or is no longer in its folder by then, or the record isn't this person's to write (`lib/drive/owed-photos.ts`). It does the same where something was taken out and the server left the record as it was.
- The phones write one as well, with their Files apps and the Mac's Finder folder, for every new file and for a new version whose name record they seal again (`Vault/PhotoValue.swift`, `data/vault/PhotoValue.kt`). They read a file whole before its upload begins, whatever its size, so a new file needs no second record at "Complete". A tool's new version (a crop, "Remove details") sends the record with the new value there, as the web does, so what was taken out of a photo doesn't stay in its record. The phone brings it by the web's rule as well: saved by the owner, someone who manages the family, or whoever sealed the file's present name. Anyone else's save leaves the old value, a place taken out of the photo included. A picture's or a video's later save in the same session brings its own value; a document's doesn't, and the one of the session's first save stays and counts as none. If the phone can't tell right then whose signatures count, it can't seal the record. A version that takes a time or place out of a photo is then refused before anything is sent. Any other goes without its record: the phone notes the value it owes and seals it after a later sync, unless the file has another version by then or the record is no longer this person's to write. Meanwhile a later save asks that note what the photo says, as the value in the record doesn't open. The note is made before its version lands, so the phone waits ten minutes before it takes another version for a newer one. It gives up what it couldn't seal for thirty days, whatever the reason. It does the same when it took something out and the server left the record as it was.
- **None is normal.** Nothing uploaded before this existed has one, nor anything an older app sends. Whatever reads it takes that as "nothing is known", never as "it has no place" and never as a match.
- Where the web saves or moves a file to another space it is encrypted again, so the old value isn't carried: a new one is sealed. What was read from the bytes always wins. Where they weren't read, the kind, the time, a video's length and the edited mark come from the old value, but only if this account sealed that value itself, wherever it lies. From anyone else's nothing is taken: their word would become the person's own. The place, the pair and the fingerprint never come from the old value.
- A file over 64 MiB is sent without being read first, so its value says only what kind of file it is. It is hashed as it is encrypted, and the name record that goes with the end of the upload names the fingerprint. An upload that was resumed, or whose file changed on the way, brings none, and neither does a new file made by a tool.
- When a record would be over its limit with the value, it is saved without it.

An attribute named like a field (`name`, `size`) is only an attribute: the record's own fields and their rules are the top-level ones.

#### Signature and padding

- A record's signature is over the SHA-256 of the whole envelope, so attributes are signed with the rest and need no statement of their own.
- The JSON is padded with trailing whitespace to a multiple of 256 bytes before it is sealed. So the envelope's length does not follow a name's length or change with a rename that keeps a name within the same step.
- Envelopes sealed before padding open unchanged.

### Sealed workspace documents

A workspace keeps a few small records beside its tree that belong to the workspace rather than to any node. The tag registry is the first.

- Each is one JSON value sealed under the workspace key, so every member opens it and no grantee can.
- The server holds a kind, a version and bytes.

```text
documentEnvelope
  key   = workspace key
  nonce = random(24)
  aad   = ["hushos/drive/workspace-doc", 1, workspaceId, kind, version]
  body  = XChaCha20-Poly1305(UTF8(JSON document), workspaceKey, nonce, aad)   // at most 64 KiB of plaintext
```

- `kind` is `[a-z][a-z0-9-]{0,31}`.
- `version` is the version the envelope becomes, so a stored envelope can only be read back as the version the row says it is.
- Plaintext is padded in steps before sealing (1 KiB up to 64 KiB, then 4 KiB, then 16 KiB, at most 1 MiB), so the size says which bucket, not what is in it.
- **Writes.**
    - A write names the version the client saw (0 when it saw none), and the row moves to the next.
    - A stale write is refused with 409 and the current row, like every other Drive write. The client merges and retries.
    - Documents are not part of the change feed. A client reads the one it needs when it opens Drive and after a refused write.
- **Kinds.**
    - The server keeps only the kinds shipped clients write: `DOCUMENT_KINDS` in `@hushos/drive/protocol`, `tags` today.
    - `PERSONAL_DOCUMENT_KINDS` are kept in someone's own drive only: `backup`, which of their devices back photos up, where to, and who may see it there (`docs/photos-design.md` 3.3; the format is in `crates/hushos-core/fixtures/backup-record-cases.md`). No client writes it yet. A family folder refuses it, in a write and in a key change.
    - A write of any other kind is 400 `invalid`.
    - Widen the list when a client ships a new kind, before that client is released.
    - Never narrow it while a workspace holds the kind.
- **Limits.**
    - A workspace, personal or group area, holds at most 8 kinds and 2 MiB and 80 bytes of stored envelopes between them (two documents at the largest size; `WORKSPACE_DOCUMENT_KINDS` and `WORKSPACE_DOCUMENT_BYTES` in `@hushos/drive/protocol`).
    - A write is refused 409 `document-limit` with `data: { limit: 'kinds' | 'bytes', kinds, bytes }`, and nothing is stored, when it would:
        - add a ninth kind, or
        - take the total past the limit, counting the rewritten document's new size in place of its old one.
    - A stale write is answered `stale` first.
    - The write takes the workspace's row before its documents, so concurrent writes cannot pass the limits together.
    - Every client writes only the tags registry today, well within them.
    - They exist for group areas: every rotation of an area carries all its documents again in the roster call (docs/groups-server.md 8). So what an area may hold bounds what a roster body must take.
- **Routes.** `GET` and `PUT /api/drive/workspaces/:id/documents/:kind`, members only.

### The catalogue and tags

The server can list one folder. It cannot answer "everything tagged Home" or "files named lease" without reading names it must not hold. So each device answers those itself, from a copy of the tree it keeps.

**The mirror** is every node of the workspace as the server serves it, in IndexedDB on the device: ids, epochs and envelopes, the same bytes any member receives, and no name or key.

- It is filled from the change feed starting at 0, which visits every live node and tombstone in change order.
- Each page is written with the cursor it advances to in one transaction. So an interrupted pull resumes at the last page kept and never claims one it lost.
- Tombstones are kept 90 days. The workspace records the change sequence of the newest tombstone the purge job dropped.
- A feed asked from a cursor below it answers `resync`. On that, the device throws the mirror away and starts from 0 rather than keep a deletion it never heard of.
- It is dropped when another workspace opens on the device.
- It is deleted at sign-out with everything else the browser keeps for the account (`apps/web/src/lib/account/device-data.ts`).
- While the browser is only locked it stays, unsealed beyond the server's own envelopes: its ids, sizes, times and writers' ids read as they do to the server.
- A folder deleted forever takes only its own row with it. The server tombstones what was inside later, when its purge job gets there, and each row stays until its own tombstone: one may have been moved out first, with its row on a later page, and what is inside it is never sent again. The mirror remembers the folder while a row is still in it, so those rows are never shown.
- Any other row whose parent is missing is a page the device missed, and the build starts over once.

**The catalogue** is the mirror opened: the worker unwraps every node parents-first from the local rows, and the names, tags and structure sit in memory for the session.

- A lock empties it with the keys. The next unlock rebuilds it from the mirror without the network.
- Once ready, it answers folder listings before the server is asked (the server's answer replaces it), tag filters, and name search.
- After the app polls a page of changes, the client pulls the feed from the mirror's cursor to the head and files what arrived.

**Tags** are flat sets across folders, never nested, and they live in the registry alone.

- The sealed document of kind `tags` holds the tags (id, name, one of five colours) and, per tag, the ids of the nodes carrying it.
- Node metadata never mentions tags. So:
    - tagging touches no node envelope and no metadata version;
    - a share's recipient learns nothing of the owner's tags;
    - a rename is one write that shows everywhere at once.
- The registry is replaced whole under its version.
- A refused write is merged three ways and retried: what this device last saw, what it wants, what the server now holds (tags by id, memberships as sets).
- Filtering is an intersection over the catalogue's index, built from the registry, so it costs nothing on the server and shows the server nothing.

What the server learns from tags:

- that a document of kind `tags` exists;
- its size in coarse steps;
- when it is saved.

Not a name, not a count per item.

Viewing a tag does fetch its items' thumbnails in one batch, and the timing of that batch can hint which items go together. The tag's id never leaves in a `Referer`, since every page sends only its origin.

Search runs on the device too, and its query stays there:

- the search page keeps it in the URL's fragment (`/app/search#q=…`), which no request carries;
- the app's `Referrer-Policy` is `strict-origin`, so no path or query of a page reaches the server or a proxy through the calls the page makes.

## Content encryption

Content suite 2, described here, encrypts a version as independent chunks rather than a libsodium secretstream.

Suite 3, the one written today, is the same layout padded to a Padmé bucket (see integrity-design.md, section 1). A reader fetches every chunk of it, padding included, for a whole download or preview.

In this layout:

- an interrupted upload resumes by re-encrypting only the missing chunks;
- a download can start at any chunk;
- the version's thumbnail, when it has one, rides as a sealed trailer of the same object.

```text
contentKey   = random(32)
contentNonce = random(16)                       // per object, stored in the clear
chunkSize    = 8 MiB of plaintext               // fixed for suites 1 and 2
chunkCount   = ceil(plaintextSize / chunkSize)  // 1 for an empty file

chunk i, 0 <= i < chunkCount:
  nonce = contentNonce || u64be(i)              // 24 bytes
  aad   = ["hushos/drive/content", suite, workspaceId, objectId,
           i, chunkCount, plaintextSize]
  body  = XChaCha20-Poly1305(plaintextChunk_i, contentKey, nonce, aad)

thumbnail, suite 2 only, when thumbnailBytes > 0:
  nonce = contentNonce || u64be(chunkCount)     // the index after the last chunk
  aad   = ["hushos/drive/thumbnail", 2, workspaceId, objectId, thumbnailBytes]
  body  = XChaCha20-Poly1305(webp, thumbnailKey, nonce, aad)

object = chunk_0 || ... || chunk_(chunkCount-1) || thumbnail?
```

### Framing

- Every ciphertext chunk is exactly `chunkSize + 16` bytes except the last.
- The object is the concatenation of chunks in order, followed by the thumbnail's `thumbnailBytes + 16` bytes when the envelope says there is one.
- The trailer starts at `plaintextSize + 16 * chunkCount`, a number only a holder of the version envelope can compute. The server sees one object of one size.
- Content suite 1, the first release's, is the same chunk framing with `1` in the associated data, no trailer, the plaintext size on the object row and the 72-byte envelope.
    - Objects written under it are read forever and never written again.
    - A copy of one keeps its suite.

### What this answers

Each defect the 2026 audit found in the old design:

- The suite and chunk size are recorded on the object row, so a reader never guesses the framing.
- The associated data names the object, not the version, so a copy can share the object.
    - The content-key envelope still binds the key to one node and version.
    - So a version cannot be pointed at ciphertext encrypted under a different key without failing to open.
- `chunkCount` and `plaintextSize` are in every chunk's associated data.
    - So a truncated or padded object fails authentication rather than decrypting to a shorter file.
    - The last chunk is identified by index rather than by a trailing marker the transport could drop.
- Chunk boundaries are fixed by arithmetic, so the reader slices the byte stream itself and does not care how the network framed it.
- Part boundaries for multipart upload are the same arithmetic: one part per chunk.
    - 8 MiB clears S3's 5 MiB minimum part size.
    - Its 10,000-part ceiling allows objects just under 80 GiB, above the release limit below.

### Where it runs and what the server learns

Encryption and decryption run in the existing crypto worker, which already holds libsodium and the unlocked keys. The main thread streams bytes to it and sees no key in ordinary use.

The two exceptions are on the person's own request, and both put a key on their screen by design:

- showing a link's address again (its secret);
- the key file of Info.

The worker keeps node keys in two pools, keyed by workspace and node:

- the person's own workspaces;
- everything reached through a share, a link or a report.

A key from a share, link or report comes under a workspace and node the server named. So it can never stand in for a key of the person's own tree, where it would wrap every new child under a key the server chose. A share, link or report naming one of their own workspaces is refused outright.

An object's ciphertext size is `plaintextSize + 16 * chunkCount`, plus `thumbnailBytes + 16` when there is a thumbnail. The client declares this number, the store confirms it, and it is what quota counts.

It is also what the server learns about the size of a file, and it learns nearly all of it:

- For a file without a thumbnail, the plaintext size is exactly `ciphertextSize - 16 * chunkCount`.
- For one with a thumbnail, it is that less the trailer, under 64 KiB.
- Which files have a thumbnail the server can tell from which ones are asked for one (see Thumbnails).
- Reads never sharpen this further: the last chunk is always fetched through to the object's end, trailer and all, so no range stops where the trailer begins.

Padding objects to hide sizes is a later content suite; until then, sizes are metadata the server holds.

## Data model

Six new tables.

- Byte counts are `bigint`; binary is `bytea` with length checks like the auth tables.
- The tree is an adjacency list: `parent_id` is the only structural fact, and there is no materialized path.
- There is no materialized path because a path makes every move cost the size of the subtree while the reads that matter, one folder at a time, never need it.

```text
drive_nodes
  id                uuid PK           client-generated
  workspace_id      uuid FK workspaces, cascade
  parent_id         uuid FK drive_nodes, null only for the root
  kind              'folder' | 'file'
  key_epoch         integer >= 1     epoch of this node's own key, drawn from the workspace counter
  parent_key_epoch  integer >= 1     epoch of the parent key the envelope is wrapped under
  key_envelope      bytea             24-byte nonce || 48-byte body
  prev_key_envelope bytea null        during a rotation: the same key under the previous parent key
  prev_parent_key_epoch integer null  the epoch that previous envelope is wrapped under
  metadata_version  integer >= 1
  metadata_envelope bytea             24-byte nonce || body
  current_version_id uuid FK file_versions, files only
  created_by        uuid FK users     who made it; the owner unless an editor of a share did
  trashed_at        timestamptz null
  height_bound      integer >= 0      upper bound on levels below this node
  change_seq        bigint null       per-workspace sequence; null until the node is visible
  purged_at         timestamptz null  tombstone: row kept 90 days after purge
  created_at, updated_at timestamptz

  unique (workspace_id) where parent_id is null       -- exactly one root
  unique (id, workspace_id)                            -- lets parent FK include workspace
  FK (parent_id, workspace_id) -> drive_nodes (id, workspace_id)
  FK parent_id does not cascade; tombstones are removed leaves first
  index on (parent_id) where trashed_at is null
  unique index on (workspace_id, change_seq) where change_seq is not null
  index on (workspace_id, trashed_at) where trashed_at is not null
  index on (workspace_id, purged_at) where purged_at is not null

drive_objects
  id              uuid PK           client-generated
  workspace_id    uuid
  object_key      text              "ws/{workspaceId}/{objectId}"
  content_suite   smallint = 1
  chunk_size      integer
  chunk_count     integer >= 1
  content_nonce   bytea(16)
  plaintext_size  bigint null       suite 1 only, from the client; null for suite 2, where the envelope holds it
  ciphertext_size bigint >= 0       declared by the client at begin, verified against the object on commit
  status          'pending' | 'ready' | 'missing'
  storage_class   'standard' | 'cold'
  replicated_at   timestamptz null  set by drive.replicate; gates primary deletion
  copy_begun      boolean           set before a copy's first byte, never cleared: the replica may hold one
  damaged_at      timestamptz null  suite 4: when the primary copy was found not to be what its writer signed
  copy_fits       boolean null      suite 4: whether the replica's is, as a compared copy found it; null when none did
  last_read_at    timestamptz null  set when a download URL is issued, at most hourly
  created_at, ready_at timestamptz

file_versions
  id              uuid PK           client-generated
  node_id         uuid FK drive_nodes, cascade
  workspace_id    uuid
  object_id       uuid FK drive_objects
  content_key_envelope bytea        24 || 60 for suite 2, 24 || 48 for suite 1; the suite is the object's
  status          'pending' | 'ready' | 'purged'
  created_at, ready_at, superseded_at, purged_at timestamptz

  index on (object_id)

drive_uploads
  id              uuid PK
  version_id      uuid FK file_versions
  object_id       uuid FK drive_objects   the object this upload fills
  key_epoch       integer           the node key epoch the content-key envelope was wrapped under
  workspace_id    uuid
  multipart_id    text              the store's upload id
  reserved_bytes  bigint            what was added to reserved_bytes
  expires_at      timestamptz
  status          'open' | 'completing' | 'conflicted' | 'completed' | 'aborted'
  audience        bytea null        32 bytes: who may open the folder, as its uploader agreed (batches)
  begun_by        uuid null         who began it (batches), also once it ended, until their account is deleted; not a FK
  refused_for     text null         'audience' | 'parent-trashed' | 'held' | 'changed': why it is kept
  refused_at      timestamptz null  its first refusal: kept 72 hours from then
  completing_at   timestamptz null
  created_at timestamptz

drive_object_deletions            the outbox every object deletion goes through
  object_id       uuid PK
  workspace_id    uuid              not a FK: the row outlives the workspace
  object_key      text
  published       boolean           false for an object that never became ready
  replicated      boolean           true once the replica holds it; drive.replicate updates this row too
  copy_begun      boolean null      whether the replica may hold a copy: false when it never became ready, null when not known
  content_suite   smallint null     null on a row from before the column, which is of no suite after 3
  ciphertext_size bigint null       which copy job it is for; null on a row from before the column
  primary_deleted_at timestamptz null
  delete_replica_after timestamptz null   primary deletion + 30 days; null when no copy can be there
  done_at         timestamptz null

drive_shares
  id              uuid PK           client-generated
  workspace_id    uuid              the workspace the node lives in
  node_id         uuid FK drive_nodes
  grantee_user_id uuid FK users null   null for a link
  role            'viewer' | 'editor'
  key_epoch       integer           the node key epoch this envelope wraps
  key_envelope    bytea             24 || 48
  prev_key_epoch  integer null      during a rotation: the epoch the grantee still needs
  prev_key_envelope bytea null      the same node key at that epoch, cleared when the rotation finishes
  link_token_hash bytea(32) null    links only
  link_salt       bytea(16) null    links with a password only
  expires_at      timestamptz null
  created_by      uuid FK users
  created_at, revoked_at timestamptz

  unique (node_id, grantee_user_id) where revoked_at is null and grantee_user_id is not null
  index on (grantee_user_id) where revoked_at is null
  unique (link_token_hash) where link_token_hash is not null

drive_share_events                membership changes the ancestry filter cannot show
  share_id        uuid FK drive_shares
  change_seq      bigint
  node_id         uuid
  kind            'entered' | 'left'
  primary key (share_id, change_seq)

drive_kept_keys                   wrapped keys a move or a restore replaced, for the owner to check
  node_id, replaced_seq    PK       replaced_seq: the change number of the write that replaced it
  workspace_id    uuid FK
  key_envelope, key_epoch, parent_id, parent_key_epoch   as they were on drive_nodes
  replaced_by     uuid null         whose write that was

drive_kept_steps                  the wrapped keys above them, shared, up to the top folder
  workspace_id, node_id, key_epoch, key_envelope    PK
  parent_id       uuid null         null for the top folder
  parent_key_epoch integer
  previous        boolean           copied from prev_key_envelope

drive_kept_names                  metadata envelopes a rename replaced
  node_id, metadata_version    PK
  workspace_id    uuid FK
  key_epoch, metadata_envelope, its signer, signature and origin   as they were on drive_nodes

drive_rotations                   a subtree key rotation in progress; at most one per workspace
  node_id         uuid PK           the root of the rotation
  workspace_id    uuid              unique while finished_at is null
  target_epoch    integer           drawn from the workspace's epoch counter
  started_at, finished_at timestamptz
```

### How the rows relate

- The tree lives only in Postgres; object keys are flat.
- Files and folders share `drive_nodes`.
- A version is a node's pointer to an object, plus the wrap of that object's content key under the node's key.
- An object is the stored ciphertext and its framing, and lives until no version points at it.
- A workspace gets its root row when Drive is first opened, created in the same request that stores the root key envelope.
    - Existing accounts get it lazily.
    - New accounts get it at registration, once the client generates it.
- A purged node keeps its row as a tombstone, envelopes cleared, for 90 days so that a client that was offline learns of the deletion.

### Two counters on the workspace

`workspaces` gains two counters.

- `change_seq bigint`, incremented by every change to any node in it; the changed node takes the new value.
    - No two nodes of a workspace share one (the index above is unique).
    - A write that changes several nodes takes a number for each, as a batch of folders, a trash batch or a purge batch does.
    - That is because a feed page may end after any row, and the next page asks for what follows it.
- `key_epoch_seq`, the counter every node key epoch in the workspace is drawn from.
    - So a rotation's target epoch is greater than every epoch any node in the workspace has ever had, whatever earlier rotations did to some subfolder.
    - In a family folder a member draws the next values. In a personal drive everyone draws 1 to n: still at or below the counter, so below every later target, and a node made there is re-keyed by the next rotation that covers it. Two nodes may share an epoch, since each node's context binds its own id.
    - So in a personal drive the counter moves only when a rotation starts, or when a new node's epoch lies above it. What a grantee can still read from it: a rotation's target, which says how many rotations the drive has had since the last one they saw. It cannot be hidden, since every target must lie above every epoch any node has carried.

Every write to the tree begins by locking the workspace row to take the next value, which serialises writes within a workspace. That is deliberate:

- it is what makes the cycle check below sound;
- each write touches a handful of rows, so the lock is held for milliseconds.

A listing can be cached against it, and the change feed below is a range query on it.

## Tree operations

Every operation costs a fixed number of rows, whatever the size of the tree.

Anything that is naturally the size of a subtree is recorded on one row synchronously and fanned out in batches:

- purge and empty-trash by the worker;
- key rotation by the owner's client.

This is the rule the API is built around. A request whose cost depends on how much data a person has is the request that takes the service down at the worst moment, and the client cannot see that cost coming.

### Effective state and the ancestor walk

A node's **effective state** comes from its ancestors.

The **ancestor walk** is one recursive query from a node up to the root, capped at 128 rows.

- It returns the chain for breadcrumbs, the depth, and whether any ancestor is trashed or purged.
- Every node-addressed request runs it once.

Depth is capped at 64 for creates and for moves alike, using the height bound below, so no node ever sits deeper than 64.

The walk's own cap of 128 is a defence against corruption rather than a limit anyone can reach; no filesystem a client mounts allows paths anywhere near that deep.

### The height bound

Each node carries `height_bound`, an upper bound on the number of levels beneath it.

- A create raises the bound on each ancestor in the walk that is lower than its distance to the new node, which is at most 64 rows and usually one.
- A move does the same along the destination's chain.
- Nothing lowers a bound synchronously. So after a move-out or a purge it can overstate, which can only refuse a move that would have been legal.
- A refused move recomputes the moved subtree's exact height once, outside the lock, and notes the workspace's `change_seq` at the time of the scan.
- The retry takes the lock and uses the exact height only if `change_seq` has not moved since, because a grandchild created in between would make the scan a lie.
    - Otherwise it refuses again and the client starts over.
- That scan is the one read whose cost is the size of a subtree, taken only on that path.

### Listing

Listing returns a folder's live children with their envelopes, plus the chain of ancestors from the walk.

A file whose first upload has not completed has no `change_seq` and is not a child yet:

- it appears in nobody's listing and in no change feed until its version is ready;
- that is what lets an abort delete it without a trace.

The client unwraps root to current folder, then children in parallel, and caches unwrapped node keys per session in the worker.

### Create

Create folder or file inserts the node with its key and metadata envelopes.

A file is created with its first version in `pending` state as part of the upload flow below.

### Rename

Rename replaces the metadata envelope with `metadata_version + 1`, and states the `key_epoch` the new envelope was encrypted under.

- The server refuses a stale version or a stale epoch with 409.
- The epoch matters because a rotation re-encrypts metadata without renaming. A rename prepared under the old key and sent after would otherwise commit an envelope nobody can open.
- The name it replaces is kept for the owner, unless it's the owner's device that says it has seen the item as it is ([below](#envelopes-kept-after-a-move-or-a-rename)).
- The item's changed date moves, unless the request says `quiet`: for details nobody typed, such as a photo's place added later. Every device still hears of it, under a change number of its own. Only a member may say it, since the owner's Recent is where a change by someone they shared with shows.
- Nothing else changes.

### Preconditions on every write

Every write carries the state the client last saw:

| Write  | Precondition                                    |
| ------ | ----------------------------------------------- |
| Rename | `metadata_version` and `key_epoch`              |
| Move   | the destination, its `key_epoch` and the node's |
| Upload | `current_version_id` and `key_epoch`            |

- Every envelope a client sends names the epoch of the key it used, and the server refuses it if that key has been rotated away.
- That one rule is what keeps every stored envelope openable.
- A mismatch is a 409 with the current row, never a silent overwrite.
- A sync client that loses this race creates a conflict copy, a sibling named by the client, rather than retrying on top of someone else's change.

### Move

Move takes `{ nodeId, parentId, parentKeyEpoch, keyEnvelope, keyEpoch }`. The envelope is the same node key rewrapped under the destination's key at that epoch, with the new `parentId` and `parentKeyEpoch` in its context.

In one transaction, under the workspace lock, the server:

1. walks the node's ancestors and refuses if the node is the root or effectively trashed;
2. walks the destination's ancestors and refuses:
    - if the destination is in another workspace, effectively trashed, or if the moved node appears in the chain, which is the cycle check;
    - if the destination's depth plus one plus the node's `height_bound` exceeds 64;
    - if the node's chain contains the root of a running rotation and the destination's does not;
    - if the node itself still carries a previous envelope from a running rotation.

    Both rotation conditions are explained in the sharing section.

3. refuses if `keyEpoch` is named and is not the node's own, or if `parentKeyEpoch` is not the destination's current `key_epoch`;
4. keeps the envelope it is about to replace, unless the owner's device says it has seen the item as it is ([below](#envelopes-kept-after-a-move-or-a-rename)), then updates `parent_id`, `parent_key_epoch` and the envelope on the node and assigns it the workspace's next `change_seq`.

Cost is one small AEAD on the client and, on the server, two bounded walks and one row update, whatever the size of the subtree.

Descendants are untouched: their parent ids and envelopes are still correct. A sync client learns of the move from the one changed row.

The height check is what keeps depth a hard ceiling. Without it, three 63-deep chains and two moves would put leaves at 189, past anything the walk reads, and those nodes could not even be moved back out.

### Envelopes kept after a move or a rename

An editor of a shared folder can send a move or a rename whose envelope opens for nobody, or wrap a different key that does open. The server can't tell. So in the same transaction, before a move, a restore to the top folder or a rename overwrites a wrapped key or a name, it keeps what was there (`packages/db/src/kept.ts`), until the owner's device has checked the item.

**What is kept:**

- **A key**: every one that someone other than the owner replaces. Nothing is asked of what was written under it: a swapped key opens, and a device that saw it can go on writing under it long after it was replaced.
- **The path above a key**: the wrapped keys of the folders above, copied up to the top folder, so the workspace's key alone opens it even once those folders are re-keyed, moved or deleted forever. For each folder the path has its present envelope at that epoch, its previous one while a key change runs, and every key kept for it at that epoch. A swapped key has the same epoch as the one it replaced, so a device finds the right one by trying each; their order means nothing. Items moved out of one folder share its steps.
- **A name**, with its colour and attributes: the first replaced at the item's epoch, and any later one that someone other than the writer gave.
- **Nothing**, when the owner's device names the item's change number and the item has no kept key, for a name as for a key. The server checks the number under its lock (409 `stale` if it moved on), so the device knows what it replaces. The key's epoch alone exempts nobody: a swapped key and the one put back over it have the same.
- **Whatever the owner replaces** on an item that has a kept key already: the owner may be putting a kept key back.
- So a released app of the owner's, which names no number, leaves a row for each item it moves or renames, until a newer device confirms it. No rule lets the server drop a row sooner by itself: it can't tell that what replaced it opens.

In a family folder, anyone who manages the family counts as the owner here, in that family's folders only.

**At 100 keys and names** left on one item by other people's writes, in a family folder with those a member's key changes replaced ("What a member's batch replaced"), only the owner may move, rename or restore it to the top folder, until it is settled. Anyone else gets 409 `owner-first`: “Its owner or a family manager needs to open the latest HushOS before this can move.” The owner's own writes never count. It bounds what one item can make the owner's device do.

**The owner's device** reads them page by page at `workspaces/:id/kept`; the change feed's `kept` says when there are any. Nobody else is served them: not a family member who doesn't manage it, and never through a share, a link or their feeds.

- **A page is bounded:** 200 items, about 1,000 rows, and 10,000 rows around them (the folders above, what is kept for those, the steps). A page with more around it is made of fewer items. One item alone may have 20,000 around it, the nearest first. Past that the page says `cut`, and nothing is confirmed from it.
    - **An item buried under some 20,000 moves** may therefore stay closed until a later version can read further, if the key that opens it is beyond what was sent. Nothing is lost: what is kept for it stays. Its key isn't guessed at. Sending the steps in parts doesn't help today, since trying up to 100 keys on each would take the device's one worker some 20 seconds. An account reads 120 pages a minute.
- **What to make of a page** is one pure function on every client, `judgeKept`, held to `crates/hushos-core/fixtures/kept-cases.json`. The rules are in `kept-cases.md` beside it. The page has every folder above its items as it is now, and those their kept keys are under while they still have that key, so it and the drive's key decide everything.
- **Which key is right** is the one the item's oldest name at its epoch is under. Nobody but the owner can make that name open under a key of their choosing, since the first one replaced is always kept. If it doesn't open, no key is called right, unless only one was found and the page isn't cut: nothing is put back, and the key change opens what is inside with each.
- **Nothing to repair:** the present key and the name open, and every kept key that opens is the present key. The device says so at `workspaces/:id/kept/confirm`, with the item's change number (`stale` once it has another), and all that is kept for the item goes.
- **Only the name is lost,** every key being the same: the newest name that opens goes back by a rename, and the item is confirmed. No key is at risk, so none is changed.
- **Anything else** ends with new keys for the item, by an ordinary key change, whose finish drops the kept keys. If the present key is garbage or not the right one, the device first puts the right one back by the ordinary move, naming the key's epoch and the item's change number (409 `stale` if either moved on). A key from before a key change is therefore never put back. In a family folder a key is put back only where its folder, as that is now, vouches for it. Someone whose access ended knows the key a folder had then and, with the server's help, could have made up the rest: the key change opens with such a key instead, and one opened by a kept key is never taken for rooted.
- A move by the owner says `sameKey` when it only wraps the present key again. One that doesn't, on an item with a kept key, is taken for a repair: the item can't be confirmed (`needs-new-keys`) before a key change has moved the epoch, since until then the server can't refuse a device that still holds the other key. If the device stops halfway, the kept rows tell the next one to carry on.
- Before a device calls anything in an item broken it tries every kept key. What a stale device wrote under a swapped key opens only with the kept copy, and the key change doesn't finish while any of it is left.

**In the browser** (`packages/drive/src/kept.ts`, `apps/web/src/lib/drive/kept-items.ts`):

- It looks when a feed says `kept`, once the drive is drawn and the page is idle, one tab at a time (a Web Lock per drive) and at most every 30 seconds. After looks that came to nothing it waits longer, up to ten minutes. In a family folder, a look that is due goes before Replace keys, for up to 15 seconds.
- One pass reads at most ten pages and changes the keys of 25 items. Passes go on until nothing is left. An item that keeps changing is read three times, then left for the next pass.
- What a pass can do nothing about is remembered on the device, each item with the newest change number among it and the folders above it, and isn't looked at again until that moves. With nothing else left, the drive isn't either until its own number moves. A page that can't be judged counts as that.
- Only what the keys say, or the server's refusal of that item, is remembered. What passes by itself isn't: a key change running (`rotating`), or anything the worker refuses (a folder not opened yet, a family it can't write to just then). The next look tries those again, with nothing changed, after the longer rest.
- A refusal that is one item's leaves that item and goes on. Only a failing network or server, or access that ended, ends the pass.
- An item in a folder that never opens comes out to the top folder, never back into the one it was in: that may be shared with other people by now.
- In a family folder, an item's key change waits for the walk this browser already runs there (a lock per folder).
- A move, a restore to the top folder and a rename name the item's change number only when the worker opens that very row's envelope and finds the key it holds. Otherwise they name none, and what they replace is kept.
- A key change that leaves something unopened reads the kept keys and walks the work once more with them, before it says anything doesn't open.
- **Interrupted anywhere,** the next device finishes it: every step is told from what the server still keeps, and a running key change is resumed as any is.
- **What people see:** nothing for a confirm, or for new keys alone. An item that got its key or name back says “Restored after Carol’s change” under its name and in its Info, “Restored after a change by someone else” when the keys name several people or nobody this person can name, and “Restored after a change” when it was an app of their own. Only the outermost says so. It goes once the item is opened from a row that says it, or its Info closes, or after 30 days. It stays on the device that did the repair, and goes with a family folder that device no longer has.

**On the phones** (`Vault+Kept.swift`, `data/vault/Kept.kt`; the rules above, and the same words):

- They look after a sync that reached the server, last of all. The Files extension and Android's provider don't, nor does the Mac app, which shares the iPhone's code and only names the change number in its writes.
- One pass reads at most twelve pages and puts 20 items right. The next look is half a minute later, or a quarter of an hour after one that changed nothing.
- An error on one item leaves that item, by id and change number, for some hours; the rest goes on. Each item gets one try from the first page to the last, over as many looks as that takes, so 20 that are refused each time never keep the ones behind them waiting.
- **Before a key change ends a link, it reads what is kept of that link's item**, whatever the feed's `kept` said last: the server ends for good a link that is sent as one that can't be sealed again. What doesn't open otherwise is tried with the first 25 pages of the drive's kept items, and past those with the item's own page and its folder's. What wasn't read isn't taken for gone.
- What a change carries, sets aside or gives its keys again is as on the web ("Items that don't open in a key change", below), decided by the core for both.

**Why a confirm loses nothing.** Nobody but the owner replaces a key without its being kept. So if the item ever had another key at this epoch, that key is among the kept ones, and the device finds it different from the present one and doesn't confirm. A kept envelope that opens for nobody doesn't stand in the way: no device ever got a key from it, so nothing can be sealed under one. Garbage over a key that a phone remembers doesn't hide that key either, since the garbage replaced it and it was kept then. So whatever anyone sealed under the item's key, before the confirm or after it, opens with the present one. An envelope is garbage only once it was tried under every key its folder has in the path: if the folder's key itself can't be opened, the device doesn't know, and doesn't confirm.

**One exception, in families.** An ended family share owes its item new keys, and a member who doesn't manage the family may run that key change. It drops the kept rows of what it re-keys, names at once and keys as it finishes, though no manager has looked at them.

A confirm is also refused `rotating` while a key change has re-keyed the item and isn't finished.

**A key change** that re-keys an item drops its kept names at once and its kept keys as it finishes, with the previous envelopes. An item it only wraps again keeps its rows. Deleting an item forever drops its rows.

### Copy within a workspace

Copy moves no bytes. The client creates a new node with a fresh node key, and reseals the _same_ version record (key, size, thumbnail length) under it, in the source object's suite.

The server, in one transaction:

- checks the allowance exactly as upload begin does and refuses with 402;
- inserts a version row pointing at the _same_ object;
- adds the object's size to `used_bytes`;
- assigns `change_seq`.

No reservation is needed because nothing happens between the check and the write.

The store is never touched:

- the ciphertext is opaque;
- the associated data names the object and not the version;
- the content-key envelope is what ties the key to its new node.

A copy costs quota like any other file even though the bytes are stored once. So purging either copy gives the bytes back predictably, and nobody has to explain reference counting on a billing page.

- Copying a folder is the client copying node by node with progress, since each node needs a rewrap the server cannot do. The cost is visible and the client's.
- Within one workspace a copy is always this copy, whoever can open the folder it goes into: a shared one, a family's, an album. Sharing a file hands out the same content key, so a copy in a shared folder gives nobody more than sharing the file would. For that to stay so, these hold:
    - An object never changes. Each version of a file's bytes gets a new object, a new content key and a new nonce, so whoever holds a copy never reads what the original becomes later.
    - Each copy has its own node key, its own envelopes and its own signatures. The key of one opens nothing of the other but the bytes both have.
    - Downloads, history, reports and deletion go by node, never by object id: being let into one copy lets nobody into another.
- What a copy tells: the server sees which file was copied, where to, and that both are the same stored file. Someone who can open both sees that too.

### Moves across workspaces

A move between two workspaces (a person's own files and their family's folders) cannot be a tree move: each workspace has its own keys.

- The device reads the file, encrypts it again under the destination's keys, and uploads it with `moveOf` naming the source and the version it read.
- It also names the source's change sequence as the device listed it. Begin refuses it `stale` if the source was renamed, moved or changed at all since, because both keep its version and completion would delete it from its new place. A client that sends none (phones released before) is held only to the version. The web ends a move refused this way for good, with no Retry: the person moves the file again from where it is.
- Its completion deletes the source in the same transaction, unless the source changed: then it fails `move-stale` and releases the copy. A source that is as it was but has a new version uploading on it is `move-busy` (the same `stale` on the wire, with `data.move: 'busy'`): the copy is released too, but the web keeps the bytes, and Retry makes the same move once that upload has ended. A mover whom a manager paused in the source's family is refused `held` (403) in the same way.
- Out of a family folder, to My files or to another family folder, a file goes only if the mover may delete it for good ("Who may delete for good"): a manager any, anyone else what is theirs alone. It is asked at begin, before anything is reserved, and again at the end under both drives' locks, whoever finishes it (the route, an attach, the worker). A version still on its way doesn't count, since that only makes the move wait (`move-busy`). No is `move-not-theirs`: `stale` on the wire with `data.move: 'manager'`, the copy released and the source as it was. It has the shape of `busy` so that released phones show the server's sentence, don't try again, and leave the folder it is in where it is.
- `workspaces/:id/move-out/check` says beforehand which of up to 200 files may not go, so that an app needn't read them first. Only a hint: where it gives no answer the move goes on, and begin decides.
    - The web asks it for somebody who doesn't manage the family, about everything in what they picked, before Move can be pressed. A folder with one file that may not go stays whole. What stays is said there; the rest goes.
    - Where nothing may go it offers a copy: the same upload without `moveOf`. The source and its folder stay.
- Where both draw from one storage pool, the upload reserves only what the copy adds beyond what the source's versions free.
- Across two pools it reserves the whole copy, as any upload does.

docs/families-shared-pool.md 3.8 and 13 have the rules and what was built.

### Trash and restore

**Trash** sets `trashed_at = now()` on the one node and assigns `change_seq`.

- Descendants are untouched. They are effectively trashed because the walk finds a trashed ancestor.
- Listings exclude children with their own `trashed_at`.
- A listing of a folder inside a trashed subtree is refused, so nothing under a trashed folder is reachable.

The trash view lists every node with `trashed_at` set, from the partial index. A folder trashed on its own before its parent was trashed shows as its own entry, which is what happened.

**Restore** clears `trashed_at` on the node.

- If the walk finds the parent effectively trashed, the server refuses with 409 `parent-trashed`.
- The client then offers to restore to the root, which is a move with a rewrapped key envelope and a restore in one request.
- The server cannot reparent on its own, because a new parent means a new envelope only the client can make.

#### Trash and restore a selection

**A selection** goes to the trash in one request: `workspaces/:id/trash-batch` with up to 200 node ids.

It runs in one transaction under the same workspace lock, and in the same order as a single trash:

1. access first, without the lock (someone who may trash none of the ids never takes it);
2. then the lock;
3. then each node's walk and access again;
4. then the writes.

A batch waits at most 2 s for any lock or statement, and holds the workspace's lock at most 2 s, or rolls back and is answered 409 `conflict` to try again. The bound exists because every other write in the workspace waits on that lock holding a pooled connection.

A writer whose access to a family folder ended or is held moves nothing, as for one.

Each node in the batch:

- moves exactly as a single trash would move it, or is refused on its own (`not-found`, `forbidden`, `root`, `trashed`);
- one refusal keeps none of the rest back, since nothing about trashing one node depends on another;
- a node inside a folder of the same request that goes is answered `covered` by that folder and keeps no `trashed_at` of its own, so Undo of the folder brings it back;
- a node inside a refused one is judged on its own;
- each node that moves takes its own `change_seq`, consecutive in the order sent, so a feed read a page at a time never splits a batch on a shared number.

The answer lists every id in the order sent, so it says exactly what moved.

`workspaces/:id/restore-batch` is Undo for it:

- in place only;
- refusing `not-found`, `not-trashed`, `removed` and `parent-trashed` one by one;
- a node whose folder comes back in the same request waits for it;
- each node is walked once, and the order they come back in is worked out from those walks.

Restoring to the root stays a single request, since it re-wraps each key.

Limits and the web client:

- Both routes cap the body at 56 KiB and allow 60 requests a minute per account.
- The web sends a larger selection in several requests of 200.
- On Undo it puts folders back before what is in them.
- It tries a `parent-trashed` item again once the other requests have landed.

### Who may delete for good

`packages/db/src/deletes.ts` (`mayDelete`), asked inside the transaction that deletes, under the workspace's lock.

- **The owner** of a drive, and **a family's managers** in its folders, may delete anything in it for good.
- **Any other family member** only what is theirs alone: they added the item, wrote every version it has, and the same holds for everything inside a folder. It is judged as it is now, so once someone else has saved over a file it is no longer theirs alone.
- **An editor of a shared folder** may delete the earlier versions they wrote, and nothing else for good. They have no Trash there.
- **Emptying a Trash and discarding every earlier version at once** are the owner's and the managers' alone.
- **The 30-day sweep** and the other jobs ask nothing: they are not a person.

What it asks about:

- `nodes.created_by`: who added it.
- `file_versions.written_by`: who uploaded that version. A key change signs versions again and leaves this alone, so the signer doesn't answer the question.
- **When in doubt it is null, "not known", and then only a manager may delete it.** Every version from before the column is, since neither its signer (a key change signs again) nor anything else says for certain who wrote it. In a personal drive that costs the owner nothing.
- **Moving a file out of a drive** ends in deleting it there, every version of it, so it asks the same ("Moves across workspaces"). A copy of it made in the family's folder is the copier's own, and theirs to move.
- **A folder is looked through** up to 25,000 items a request; past that, what isn't settled counts as not theirs.

What people see:

- Trash and versions lists carry `mayDelete` for each row, and the apps don't offer what would be refused. Restore is offered as before.
- Empty Trash isn't offered while the Trash holds something that isn't theirs to delete. The line under the list says who can, and that it goes after 30 days.
- "Replace and delete the original" is offered only when every version is theirs to delete. Otherwise the original would stay in the history after they were told it is gone.
- The refusal is 403 `forbidden` with a sentence of its own. Apps from before this show that sentence.

**What this doesn't do.** A file keeps one earlier version, so an editor who saves twice still pushes the owner's version out. That needs more than one kept version (`docs/version-history-design.md`), which is built behind `DRIVE_KEEP_VERSIONS_ENABLED` and off.

### Purge

**Purge** marks the one node `purged_at`, clears its envelopes, marks its versions purged, and releases each one's bytes from the counter that holds them:

- a `ready` version's from `used_bytes`;
- a `pending` version's from `reserved_bytes`, by aborting its upload the way abort does;
- a `completing` version's not at all, because its completion takes the same workspace lock, will find the node purged at its final step, and aborts itself.

Then it assigns `change_seq` and enqueues `drive.purge-subtree`, which walks the descendants in batches of 1,000 doing the same to each.

- Between the request and the end of the fan-out the descendants are unreachable through the purged ancestor, so the tree is consistent throughout.
- The worker also purges anything trashed for more than 30 days. It passes over an item that has, itself or in it, something a manager’s device has still to compare, or files sent through links that wait to be taken in (`docs/editable-links-design.md` 3). That stays until it is settled, or until somebody who may deletes it.

A person does not have to wait.

- **Delete forever** on a trashed item is this same request.
- **Empty trash** enqueues `drive.empty-trash`, which purges the workspace's trash roots in batches of 100, because a trash can hold a hundred thousand roots and one request must not.
- Trashed bytes count against quota until purged, and the UI says so and shows the trash draining.
- This keeps accounting honest and gives people the same control an operating system does.

#### Delete forever for a selection

**Delete forever for a selection** is `workspaces/:id/purge-batch`, for members only: anyone else is answered without the lock being taken. Of a member's request, what isn't theirs to delete is refused `forbidden` and the rest goes on.

It has the same limits and the same lock rules as `trash-batch`:

- up to 200 ids;
- a 56 KiB body;
- 60 batch requests a minute;
- 2 s lock and statement timeouts.

Each node in the batch:

- goes through the same purge as one (versions, storage, the outbox, shares and links, the tombstone and its own `change_seq`), or is refused on its own (`not-found`, `root`, `not-trashed`);
- a node inside a folder of the same request that is purged is `covered` and goes with it by the fan-out.

**A clean-up's delete** (a save run cancelled or failed), which nobody asked for, sends `{ made: [{ id, trashedAt, key, count, digest }] }` in place of `nodeIds`.

- `made` says what the caller made of each node: itself and everything below it (`packages/crypto/src/drive/made.ts`; the core's `made_with` for the phones). `key` is random and goes nowhere but the run's own row and this request: an editor of a shared folder can read every id in it, and could otherwise bring other contents to the same digest.
- `trashedAt` is when the caller's own trash moved it. One trashed at another time was put back by someone and trashed again: `changed`. One not in the Trash is `not-trashed`, as ever, and stays where it is.
- Under the purge's own lock the server looks at what is there now, in one query however many nodes. Each item must be where it was made, at the metadata version it was made with, with its one version, no upload begun onto it, no live share or link, and not in the Trash on its own. A key change is nobody's change; a tag isn't seen, since it is kept in the workspace's sealed document, not with the item.
- It looks through at most 25,000 items a request (`MAX_MADE_ITEMS`; 0.14 s on a laptop, of the 2 s the lock may be held). A node of more is `changed`, and what is past the request's share is `busy`.
- A node that isn't exactly that is refused `changed`, with whatever of the request is inside it, and stays in the Trash whole. So does one that isn't theirs alone to delete, refused `forbidden`. Either ends the run: it is not asked again. `busy` ones are sent again with the same `made`.
- Emptying the Trash, deleting from the Trash page and the 30-day sweep don't ask this: a person, or the time they were told of, decided those.
- A server from before refuses the body, so nothing is deleted without looking. That is why it isn't a field beside `nodeIds`, which such a server would drop, and why the single `DELETE /nodes/:id` has none.

**Deleting something that doesn't open** sends `{ frozen: [{ id, changeSeq }] }` in place of `nodeIds`: one item to a request, since a folder deleted takes along what is in it, refused or not.

- The device puts it in the Trash first and then looks at it again there. Another device may have moved it with a key that opens since it was listed, and a move leaves it set aside. It asks only where that look too found, for certain, that nothing opens it, and at the change number it was looked at.
- Under the purge's own lock, it goes only while it is still set aside by a key change and still at that number, and only for someone who may delete it. Otherwise it stays in the Trash: `changed`, or `forbidden`. After a `changed` the device looks once more.
- Where a look finds that it opens, the device takes it out of the Trash again, if it is there since this device put it there. One that someone else put in the Trash, or put back, stays where they put it.
- Where a look can't say, it stays in the Trash, and the app says that it couldn't be deleted.
- A server from before refuses the body, as for `made`: the app says it couldn't be deleted, and the item stays in the Trash.

A purge costs a dozen statements a node.

- So a request stops purging once it has held the lock for 1 s, keeps what it purged and answers the rest `busy`.
- The web sends those again while that gets further.

How the web handles the answers:

- It counts a row answered `not-found` as gone (deleted from another tab, or by a request whose answer was lost).
- It sends a request turned away whole with 409 (the lock held elsewhere) once more after 1 s.
- A 429 is not retried, since its window runs a minute.

Empty trash keeps its own loop, one root per transaction in one request. Batching it would only hold the lock longer, since it has no round trips to save.

### Releasing objects and tombstones

- A version's bytes are released when it is purged.
- An object's row is replaced by a `drive_object_deletions` row when its last version is purged, in the same transaction, and the worker takes it from there.
    - A published object's primary copy waits for the replica, as the backups section says.
    - The row records whether the object was ever published, so that one that never was does not wait for a copy nobody scheduled.
- Tombstones, purged nodes with their envelopes cleared, stay 90 days for the change feed.
    - They are then deleted leaves first in batches, which the non-cascading parent FK enforces.
    - A mistake fails loudly rather than deleting live rows.

### Versions

Versions are created by every upload to an existing file, each with its own object. A file keeps at most one besides the current: the one it displaced.

- When a new version completes, the current version becomes superseded. The version that was superseded before it is purged in the same transaction, bytes released.
- The superseded version is kept 30 days and counts against quota.
- With `DRIVE_KEEP_VERSIONS_ENABLED`, which is off, none is purged as a file is saved but past 1,000. They all stay 30 days, then the last of each month stays longer (`docs/version-history-design.md`, sections 1 and 2). An upload is checked against the files alone, and earlier versions make room for it afterwards (section 3).
- `DELETE /api/drive/versions/:id` discards it early, for those who may ("Who may delete for good"), which is what freeing space means for versions.
- Restoring it is one statement: current and superseded swap, `superseded_at` cleared on the restored one and set on the displaced one.
- The purge job never touches a current version, whatever its timestamps say.
- A full history, and encrypted patches so that a small edit to a large file does not re-upload it, are later content suites and do not change this table.

## Upload protocol

Quota is reserved before any byte is accepted, confirmed against the real object on completion, and released on abort or expiry.

### 1. Begin

`POST /api/drive/uploads` with:

- the node (new or existing) and its envelopes;
- for a new node, the `metadataSignature`;
- the object's `contentSuite` (3; anything else is 409, "Update HushOS to upload");
- `chunkCount`, `ciphertextSize` and `contentNonce`;
- the version envelope and its `versionSignature` (see integrity-design.md).

The client knows the ciphertext size exactly before it begins, because the thumbnail is rendered first and sealed into the envelope with the size. Nothing about the object changes after begin.

What the server refuses:

- anyone who may not write there: asked of the new file's folder, or of the file replaced, under the workspace's lock, before anything is reserved;
- a suite it does not accept, with 400;
- a `ciphertextSize` that no object of `chunkCount` chunks can have:
    - every part but the last is `chunkSize + 16`;
    - the last must be between 16 bytes (an empty file) and a full chunk plus a full trailer, `chunkSize + 16 + 65536 + 16`;
- a file over the per-file limit, enforced on what the server can see, `ciphertextSize - 16 * chunkCount`, allowing for a trailer.

In one transaction it:

1. checks `base + live entitlements - used - reserved >= ciphertextSize`, and refuses with 402 if not;
2. adds `ciphertextSize` to `reserved_bytes`;
3. inserts:
    - the node if new, with no `change_seq`;
    - the object and the version as `pending`;
    - the upload row naming the object and the node's current `key_epoch`, with a 24-hour expiry.

It then starts a multipart upload at the store, and returns the upload id and presigned PUT URLs for the first batch of parts.

- Each URL is signed for one part number in `1..chunkCount`, with `Content-Length` as a signed header.
- That header is set to the exact length of that part, which the server derives from `ciphertextSize` and `chunkCount`.
- A PUT with any other length fails the signature at the store. So the reservation bounds what the store accepts and not only what the database admits.
- A store that ignores signed headers is caught at complete by the size check, with the 3-day lifecycle rule bounding what abandoned parts can cost.

### 2. Parts

- The client encrypts chunk `i` in the worker and PUTs it to part `i + 1`, up to four in flight.
- A failed part is retried with exponential backoff and full jitter, starting at one second and capped at a minute.
- A `Retry-After` header from the store or the API is honoured.
- Without the jitter, every client that lost the same store for a moment retries in the same instant and loses it again.
- The store returns an ETag per part; the client records it.
- `GET /api/drive/uploads/:id/parts?from=` returns more presigned URLs.
- URLs expire after an hour and can always be reissued. Those of an upload begun in a batch last 12 hours.

### 3. Resume

The client keeps an upload journal in IndexedDB:

- the upload id and version id;
- the file handle, where the browser allows it;
- the source's size and modification time;
- the ETags received;
- the sealed thumbnail trailer as the worker produced it at begin;
- a BLAKE2b hash of every plaintext chunk it has encrypted.

The trailer is journaled as ciphertext, never as the image.

- A resumed last part appends the same bytes, so a thumbnail is encrypted once under its nonce however many times the part is sent.
- A journal without the trailer the envelope promises is uncertain like any other.

The hash is written in a journal transaction with `durability: 'strict'`, and awaited before that chunk's PUT starts.

- Hash and ciphertext come from the same buffer.
- So the journal never lacks a record for a chunk that may have left the machine.

A journal that is missing, unreadable, or written by a browser that does not honour the durability hint is uncertain. An uncertain journal never resumes: the upload starts over with fresh material. Resuming is an optimisation; the nonce rule is not.

After a reload the client re-reads the source and checks it against the journal: size and modification time first, then the hash of every chunk already encrypted.

- If all match, it asks the server which parts the store has, re-encrypts only the missing chunks, and continues.
    - Encryption is deterministic given the key and nonce, so re-encrypted parts are byte-identical.
- If anything differs, or the source cannot be re-read, the client aborts the upload and starts a new one with a fresh object, key and nonce.

This rule is not about correctness of the file, though a mix of old and new chunks would authenticate chunk by chunk and assemble into a file nobody wrote.

It is that encrypting different bytes under a key and nonce that already produced a ciphertext, which left the machine as an uploaded part, is the one thing XChaCha20-Poly1305 forbids.

### 4. Complete

`POST /api/drive/uploads/:id/complete` with the part list, in three steps that arbitrate against abort, expiry, purge and each other:

1. In a short transaction, the upload moves from `open` to `completing` and records the time.
    - An upload in any other state is refused.
    - The version precondition is checked here to fail early.
    - The request may bring the file's name record, sealed again now that all its bytes were read (`docs/photos-design.md` section 11). Its signature has to be that of the account that began the upload, over the version after the one it replaces, or nothing starts. It is kept with the upload; a repeated request can't replace it.
2. The server completes the multipart upload at the store and reads the object's size.
    - If it differs from `ciphertextSize`, the object is deleted and the upload aborted as below.
3. Under the workspace lock, the server rechecks everything the upload assumed:
    - the node and its ancestors are not purged;
    - the node's `key_epoch` is the one the upload recorded;
    - for a new file, the node's `parent_key_epoch` is the parent's current epoch;
    - the file's `current_version_id` is still the one the upload named;
    - the account that began the upload may still write there, whoever or whatever completes it: an editor's share still live, or a family member who hasn't left and whom no manager has paused. Otherwise the upload is released and refused as any other write would be (404, 403, `held`), and the folder's owner is charged nothing.

The name record goes in with the file's version, in the same transaction and under the same change number, whether the route or the expiry job finishes it. It is left out, and the file lands under the name it has, when a rename or a key change came between, when the item has moved past the change number the request named, or when the file is in the Trash. Over an existing file it also has to come from the owner, someone who manages the family, or whoever sealed the name there: a name anyone else replaces is kept, a hundred at most, and saves are too frequent for that. What it replaces is kept as before a rename. Attach never uses it: it has a name of its own to give.

**Before and after this** (columns `name_*` on `drive_uploads`, all null for an upload without one):

- **An app from before it** sends none, and nothing changes for it.
- **An app that sends one to an older server:** the server ignores it and the file lands under the name it began with. The app can tell from the `metadataVersion` of the file it gets back.
- **An older server beside the new columns** (during a deploy, or after going back a release) never writes them. It finishes an upload that has a name record without looking at it. The file lands under the name it began with, and the sealed record stays on the finished row, where nothing reads it, until the hourly expiry job of a server with the columns clears it.

The answer is for whoever asks. Someone who completes another's upload and lost the folder while the store worked is refused, in the same transaction, whatever became of the upload.

Trash is deliberately not in that list.

- A file trashed while its upload was in flight completes into the trash, with the new version current, because trash is reversible and the person's bytes are not.
- Begin refuses uploads into trashed places, and that is where the trash check lives.

Step three is the check that counts. Two uploads that both started from the same version can both pass the first step and both finish at the store, but only one passes here.

If it passes, in that transaction:

- `used_bytes += size`, `reserved_bytes -= size`;
- the object and the version become `ready`, and the version becomes current;
- the displaced version is superseded and the one it had superseded is purged;
- the node takes the next `change_seq`, the upload becomes `completed`, and a `drive.replicate` job is queued.

#### Conflicts and attach

If the version or epoch precondition fails:

- the upload becomes `conflicted`, its bytes still reserved and its object still in the store;
- the client gets 409 with the winner.

The client resolves that before the upload expires, either:

- by aborting; or
- by attaching the finished object: `POST /api/drive/uploads/:id/attach` with a destination, a fresh content-key envelope and, for a new node, a fresh node-key envelope, each with the epoch it wrapped under.

Attach moves the bytes from reserved to used with no second upload, because the associated data names the object and not the node.

Attach validates what it is given against the tree as it is now, under the workspace lock:

- The destination is a new sibling node for a version race, or the same node for an epoch race.
- In both cases the envelope's epoch must equal the destination node's current `key_epoch`, and the destination's ancestors must not be purged.
- A same-node attach additionally requires the node's `current_version_id` to be the one begin recorded, because another upload may have published while this one was being rewrapped.
    - An attach that ignored that would be the silent overwrite the whole three-step dance exists to prevent.
    - If it has moved, attach fails into `conflicted` again and the client attaches as a sibling instead.

An attach that passes does what step three does:

- for a sibling, the new node is created and its first version published;
- for the same node, the version becomes current, the displaced one superseded, the older one purged;
- bytes move from reserved to used, the node takes the next `change_seq`, and replication is queued.

Either failure leaves the upload `conflicted`, and the client tries again with fresher keys. Expiry aborts a `conflicted` upload like any other.

#### Batches, and who may open the folder

A phone's backup finishes with nobody watching, so it sends its uploads through routes of its own (`docs/photos-design.md` 3.3 and 3.9). No client uses them yet.

- `uploads/begin-batch`, `uploads/complete-batch` and `uploads/attach-batch` take up to 50 files each, for members of the drive only, 60 requests of each a minute. A begin batch is for one folder.
- **Each file goes through the same code as one alone,** in a transaction of its own, and is answered for itself, in the order asked. One bad file stops none of the others. A batch may be sent again when its answer was lost.
- **Each names who the person agreed may open the folder** (`audienceDigest` in `packages/db/src/drive.ts`): a SHA-256 over the ids of the people it is shared with, its links and its family, for the folder and every one above it. Shares and links that ended, and links past their end date, don't count. A key change changes none of it.
- The server works out the same as the upload begins and **again in the transaction that would publish it,** under the workspace's lock. Making a share or a link, moving a folder and moving a link's end date take that lock too, so none slips in between. When the two differ it answers `audience-changed` with who can open the folder now, and publishes nothing. Attach asks too, of the folder the file goes to.
- A new version is also asked about its file's own shares and links.
- **A file that landed and was deleted for good since** is `completed` with no node, to whoever began its upload and may still write in that drive (`hadLanded`). The phone may never have heard that it landed; told `not-found`, it would send again what somebody deleted on purpose. Anybody else is told `not-found`. The upload's row goes with the deleted item after 90 days, and it is `not-found` from then on.
- Single uploads name nobody and are asked nothing. An upload begun with an audience is held to it on the single routes as well, and can't be attached there.

**A refused one is kept, not released,** as `conflicted` with the reason, for whoever began it:

| Refused because                                              | It lands by                               |
| ------------------------------------------------------------ | ----------------------------------------- |
| who can open the folder changed (`audience`)                 | completing it again with the new audience |
| the folder is in the Trash, or a manager paused its uploader | completing it again once that is over     |
| the file or a key changed (`changed`)                        | attaching it with new keys                |

- Nothing is sent again: the store has the whole object by then.
- It is kept for 72 hours from its first refusal, and a later refusal doesn't start that again. Its bytes stay reserved.
- One account may have 10 GiB waiting so, over every drive. Past that the oldest are let go. The newest stays, however large.
- A folder deleted for good, or access that ended, releases it as before.
- What waits counts against whoever owns the folder's space, for all that time. So a person a manager has paused still takes up to 10 GiB of a family's storage (or one larger upload) until their time is up.
- The expiry job leaves one alone until its time is up, also when it was the worker that found it refused.
- In content suite 4 it is kept for a week instead, also without an audience, as the worker may have finished it with nobody there. Such ones don't count towards the 10 GiB: their space is reserved. A move between drives keeps the time it began with, as its original is still there.

A large file may take longer than a day. Whenever whoever began an upload asks for more part addresses (`GET /uploads/:id/parts`), it has 24 hours again, but never past 7 days after it began. An upload begun in a batch has 60 hours each time instead of 24: its phone sends it in several lots, when the system likes. During a pause, or once their access ended, they get no more time, and a move between drives keeps the 24 hours it began with. The answer says until when (`uploadExpiresAt`; an older server leaves it out and gives no more time). The store drops unfinished ones after 8 days, and ours must be over before that. One that is never finished holds its reservation until its time is up, for up to 7 days if its sender keeps asking. A server from before the batch routes answers them with 501.

#### Retries and purge

- If the node was purged meanwhile, the upload is aborted and the object deleted.
- A retry after a failure in the middle finds the store already done.
    - `NoSuchUpload` with an object present at the right size is treated as step two having succeeded.
    - Step three runs with the same rules.
- A repeated call for a completed upload returns the same result.

### 5. Abort

`DELETE /api/drive/uploads/:id`, or the worker's hourly `drive.expire-uploads` job for anything past `expires_at`. Both first refuse an upload that is `completing`; otherwise they:

- abort the multipart upload at the store;
- release `reserved_bytes`;
- delete the pending version and object and, for a new file, its node, which nobody has seen: only one never published, with no other upload on it. (Begin refuses a second upload on such a node.)

Whoever began an upload may abort it while it is open or conflicted, even after their access to the folder ended or became a viewer's: the bytes it reserves are the folder owner's. Anyone else needs an editor's access and no manager's pause, and an editor's access is also needed for hearing that an upload is finishing or finished. Both are settled under the workspace's lock. The web aborts by itself an upload the server refuses for that reason.

Then:

- An aborted `conflicted` upload's object goes into the deletion outbox as never published, so it is deleted at once and waits for no replica.
- `drive.finish-uploads` finishes, every ten minutes, what nobody else will (`packages/drive/src/finish-uploads.ts`):
    - an upload that has been `completing` for an hour: its device had said that everything was sent. In suites 1 to 3 only if the store has made it one object already. The parts it lists aren't put together there: only the device knew which were its own, and the store may have refused them;
    - in content suite 4, one that is signed and past its time. The signature is over every part, so nothing more is needed of the device. Not a move, nor one with an audience: those only once their device had asked;
    - a move in content suite 4 only if the store compared its parts as they came (`part_check` of the upload). Else only their lengths are known, and finishing it would delete the original. It is left to its device, and let go of when its time is over.
- It takes those begun first before the others, a few at a time, and in content suite 4 asks the store for the parts of each:
    - all there, each of its length: they are put together, and it goes on as step three above. So does one the store had put together already;
    - no upload and no object there any more: it is let go of, and counted;
    - no answer: nothing changes, and it is asked about again in an hour.
- One that isn't whole is let go of. Only one of a phone's backup (it has an audience) stays `completing` and keeps its parts, as long as its own `expires_at` is ahead and its uploader is still a member: the phone asks again. Not one that was kept after a refusal.
- Taking one writes down when (`completing_at`), always later than what was there, and so does a device that asks again. What the store says counts only while that still stands, so a device that comes back in between goes on as if there were no worker, and two workers never finish the same one.

### Sizes and limits

- Sizes are trusted only from the store, never from the client.
- The reservation is what makes concurrent uploads honest: two uploads that would each fit alone but not together see the other's reservation.
- The per-file limit is `DRIVE_MAX_FILE_BYTES`, 32 GiB by default, reported by `capabilities`.
    - It is enforced at upload begin on the declared ciphertext size less its tags, with a trailer's allowance.
    - Raising it is an environment change, not a release.
- The server refuses a value above what 10,000 parts of 8 MiB can hold (83,886,080,000 bytes).
- A file itself can have 78 GiB less 65,552 bytes, and a higher value means that: past 64 GiB an object is padded to whole GiB, with room for a thumbnail, and 79 are more than 10,000 parts.
- Empty files are allowed and have one 16-byte chunk.

## Download

`GET /api/drive/versions/:id/url` returns a presigned GET URL valid for an hour, or 15 minutes for a node reached through a share, reissued on demand.

Before issuing it the server checks:

- the session;
- that the version and its object are `ready`;
- that the walk grants the caller at least viewer access to the node.

The client fetches with `Range` headers in chunk-aligned windows, decrypts each chunk in the worker as it arrives, and streams to disk without holding the file in memory:

1. through the File System Access API where the browser offers it;
2. otherwise through a service worker that turns the decrypting stream into a download response, the technique StreamSaver made common;
3. a blob as the last resort, for files under 256 MiB in a browser with neither.

Range and streaming are one mechanism: any chunk can be fetched and decrypted on its own. Previews, seeking in media and file-system hydration all use it.

Downloads are never blocked by quota. Being over the allowance stops uploads and nothing else, which is what the pricing page and the terms promise.

Presigned URLs mean the person's browser talks to the object store directly. So the store sees their IP address, and the bucket hostname appears in their network log.

That is the normal trade for not proxying terabytes through the app server. Proxying stays possible later behind the same API without changing the client protocol.

## Previews and thumbnails

The server cannot render anything. It holds ciphertext and does not know a PDF from a photograph, because the type is inside the metadata envelope.

Every preview is the client decrypting bytes it fetched by range and rendering them itself. That is also what keeps a preview from becoming a second copy of the plaintext somewhere.

### Thumbnails

Thumbnails are made by the uploader.

- For an image, a PDF's first page, or a frame of a video, the client renders a 256-pixel WebP of at most 64 KiB before the upload begins.
- The worker seals it as the trailer of the object, encrypted under `thumbnailKey`.
- The envelopes section derives `thumbnailKey` from the version's content key for this role alone.
- The trailer's length is in the associated data and in the version envelope.

The thumbnail is then bytes of the object like any other:

- it goes up in the last part, and is covered by the reservation, the signed part length, the size check at complete, the replica and quota;
- it lives and dies with its version;
- there is no thumbnail upload, no thumbnail object, no pointer, and no state the server keeps about it;
- a file whose render fails or whose type has none simply has a trailer length of zero in its envelope;
- a copy shares the object and therefore the thumbnail.

What keeps the trailer apart from the content is the key:

- the file's key does not open it;
- the trailer's associated data is its own.

So a server that reframes the object produces something the client refuses to open, rather than a thumbnail decrypting as the file.

#### Fetching thumbnails

`GET /api/drive/thumbnails?versions=` returns presigned URLs for the objects of up to 100 ready versions at once. The client asks only for versions whose envelope, opened when the folder was listed, says there is a trailer.

That much the server does learn: which versions are asked for, and so which files have a thumbnail, that is, which are images, PDFs or videos.

What it does not learn is the trailer's length, and with it the file's exact size:

- the worker fetches the same window for every thumbnail: the object's last 64 KiB and a tag (or all of it, when smaller), from the same URL a download would use;
- it cuts the trailer from its end and decrypts it;
- the page keeps decoded thumbnails in memory for the session, never on disk.

A thumbnail fetch does not bump `last_read_at`; opening the file does.

Files uploaded under suite 1 had their thumbnails in separate objects. Those objects were retired with the move to suite 2, and such a file shows its type's icon until it is uploaded again.

### Viewers

Viewers in the first release, each a client renderer fed by ranged, decrypted reads:

- **Images** decrypt to a blob URL that is revoked when the viewer closes.
    - SVG is shown through an `img` element and never inlined, because SVG carries script.
- **PDF** uses pdf.js in its own worker with a range transport.
    - pdf.js asks for byte ranges; the client fetches and decrypts the chunks that cover them.
    - The first page shows before the file has finished downloading.
    - Text selection and find work; saving annotations does not.
- **Text, Markdown and code** up to 8 MiB decrypt into the page.
    - Past that the first 8 MiB shows, with Load the whole file up to 32 MiB (the large-file card).
    - Markdown is rendered as data, never as code:
        - a CommonMark parser produces a syntax tree with raw HTML disabled;
        - the tree is rendered through an allowlist of elements and attributes;
        - links carry `rel="noopener noreferrer"` and open only after a click on the actual link;
        - image references are not fetched, since the page's policy blocks remote loads anyway.
    - The legal pages are not a model here. They compile trusted MDX into React at build time, which is exactly what must never happen to an uploaded file inside an unlocked session.
    - Code is highlighted client-side from the same data-only path.
- **Audio and video** seek through range.
    - Fragmented MP4 and WebM play through Media Source Extensions, decrypted chunk by chunk as the player asks.
    - Other containers play from a blob under 256 MiB and offer download above it.
    - There is no transcoding, because that needs plaintext on a server.
- **Office documents** preview on the device: Word as a sanitised document, spreadsheets and CSV as a clipped table, presentations as a text outline (see the top of this document).
    - Up to 32 MiB they open at once; past that the large-file card offers Open anyway up to 64 MiB.
    - A server-side converter never will.

Anything else shows its card, size and type, and a download button.

A file past its kind's comfortable size shows the large-file card: what continuing costs, an opt-in for that viewing, and past a ceiling only Download.

| Kind           | Large-file card past | Only Download past                                     |
| -------------- | -------------------- | ------------------------------------------------------ |
| Code to colour | 512 KiB              | 4 MiB                                                  |
| Text           | 8 MiB                | 32 MiB                                                 |
| Images         | 100 MiB              | 300 MiB or less on a device that reports little memory |
| Office         | 32 MiB               | 64 MiB                                                 |

PDF and media stream, so they have none.

What every preview holds to:

- decrypted bytes exist in memory and in blob URLs only, never in IndexedDB or the cache;
- renderers run in workers where they exist;
- the page's content security policy stops a preview from loading anything remote;
- a preview never sends bytes anywhere.

## Quota

```text
allowance = base_quota_bytes + sum(live storage_entitlements)
used      = used_bytes                 // every unpurged version's object size, copies included
free      = allowance - used - reserved_bytes
```

- An upload begins only if `free >= ciphertextSize`.
- After a plan ends, `allowance` drops and `free` goes negative:
    - uploads refuse;
    - reads work;
    - trash and purge work and reduce `used`.
- The worker's daily reconcile already keeps entitlements right.
- A second job, `drive.audit-usage`, recomputes `used_bytes` for a sample of workspaces each night and logs any drift, so an accounting bug is noticed rather than trusted.
    - It sums, over ready versions, each version's object size (a pending one's bytes are its upload's reservation).

## Sharing

Sharing is built after the first release, but the tree, the keys and the walk are shaped for it now so that nothing is rebuilt.

There are two kinds: a share to another HushOS account, and a link for anyone.

### A share is one node's key

A share is one node's key, sealed to one grantee, with a role.

- The grantee unwraps the node key and descends the subtree exactly as the owner does, because every descendant's key is wrapped under its parent's.
- A share is one row and one envelope whatever the size of the subtree.
- The workspace key is never involved.

Share envelopes come in three suites, told apart by length:

| Suite | Length     | Construction                                                                              |
| ----- | ---------- | ----------------------------------------------------------------------------------------- |
| 3     | 1256 bytes | An ephemeral X25519 key, ML-KEM-768 and the granter's signature (see integrity-design.md) |
| 2     | 1160 bytes | Hybrid X25519 + ML-KEM-768                                                                |
| 1     | 72 bytes   | X25519 alone                                                                              |

- Suite 3 is the only one written: a new share, a re-seal or a rotation in any other suite is refused with 409.
- What follows describes suites 1 and 2, which are served as stored.
- Suite 2 is hybrid: the X25519 agreement of suite 1 and an ML-KEM-768 (FIPS 203) encapsulation to the grantee's post-quantum identity key.
    - They are combined so the envelope opens only for someone holding both private halves and stays shut unless both problems fall.
- Suite 1 is still read, for shares made before the grantee had a KEM key, and still written for a grantee who has none yet.
    - It is never chosen when the grantee's KEM key is known.
    - A suite 1 share is re-sealed as suite 2 by the owner's device once the grantee's key appears (see re-sealing below).

```text
shareEnvelope, suite 1 (72 bytes; X25519 alone)
  key   = crypto_box_beforenm(granteePk, granterSk)   // X25519 identity keys, libsodium
  nonce = random(24)
  aad   = ["hushos/drive/share", 1, workspaceId, nodeId, keyEpoch, granteeUserId, granterUserId]
  body  = XChaCha20-Poly1305(nodeKey, key, nonce, aad)   // 48 bytes
  envelope = nonce || body

shareEnvelope, suite 2 (1160 bytes; hybrid X25519 + ML-KEM-768)
  pair    = crypto_box_beforenm(granteePk, granterSk)
  ct, ss  = ML-KEM-768.Encaps(granteeKemPk)             // ct 1088 bytes, ss 32 bytes; noble
  key     = HKDF-SHA-256(ikm = pair || ss, salt = ct, info = "hushos/drive/share-key/v2")
  nonce   = random(24)
  aad     = ["hushos/drive/share", 2, workspaceId, nodeId, keyEpoch, granteeUserId, granterUserId]
  body    = XChaCha20-Poly1305(nodeKey, key, nonce, aad)   // 48 bytes
  envelope = nonce || ct || body

linkEnvelope (to anyone with the link)
  linkSecret  = random(32), carried in the URL fragment, never sent to the server
  passwordKey = argon2id(NFC(password), link_salt) with the account layer's password profile, or 32 zero bytes without a password
  key   = crypto_generichash(linkSecret || passwordKey)
  nonce = random(24)
  aad   = ["hushos/drive/link", 1, workspaceId, nodeId, keyEpoch, shareId]
  body  = XChaCha20-Poly1305(nodeKey, key, nonce, aad)
```

### Pinned identity keys

The granter seals to the grantee's identity keys, which the server serves, and the grantee derives the same key from the granter's public key. Because the server serves those keys, a dishonest server could substitute its own and read the share.

#### Pinning

- The client pins a contact's keys when the person adds them, after both compare a fingerprint.
- A changed key is a warning that must be accepted, never a silent update.
- Nothing pins without that step.
    - A share from someone not pinned stays shut, shown as waiting for a words check, until the recipient adds the granter in Contacts.
    - Taking the served key on first use would let a server fake a share "from" anyone and plant its own key as theirs.
- Pins live in the person's encrypted settings on the server, sealed under a key derived from the identity encryption private key.
    - That key survives password changes, root rotation and recovery unchanged, so the settings never need rewrapping.
    - Every device they unlock sees the same pins.
- A pin kept in one browser would make each new device trust-on-first-use again, which is the attack the pin exists to catch.

#### The fingerprint and the KEM key

- The fingerprint (v2) covers the X25519 key and the Ed25519 signing key: SHA-256 over `hushos/identity/fingerprint/v2`, the X25519 key and the signing key.
- The ML-KEM key is vouched for by that signing key, so covering it is what authenticates the post-quantum half.
- A fingerprint over X25519 alone would let a server serve its own signing and KEM keys beside the real X25519 key.
- The vouching:
    - the identity signs `["hushos/identity/kem", 1, userId, x25519PublicKey, kemPublicKey]`;
    - the server refuses to store a KEM key without a valid signature;
    - a client verifies it against the pinned signing key, never the served one, before using the key.
- A pin records the KEM key's SHA-256 the first time it is seen valid.
    - A different KEM key served later is refused like a changed X25519 key.
    - A KEM key that goes missing is refused as a downgrade, so a server cannot quietly turn hybrid shares back into X25519 ones.

#### Where the pin applies

Every place the server, not the person, names the grantee goes through the pin:

- the share dialog looks the pinned contact up and seals to the served keys only when they match the pin;
- a rotation re-seals each remaining share to the pinned keys, and leaves a share whose served keys the pin refuses with its old envelope, which the rotation makes unopenable, rather than sealing to a key nobody vouched for;
- the background pass that re-seals older shares does the same.

Key transparency is a later layer on top of the same pin.

### Re-sealing older shares

Today every re-seal is to suite 3 (integrity-design.md). The owner's device seals again:

- any share still in suite 1 or 2;
- any share to a grantee whose pin followed a succession;
- after the owner replaced their own keys, every share in the ledger.

It finishes on a later open what an interrupted pass left.

What follows is how suite 1 shares became suite 2 before that.

An identity made before hybrid sharing has no KEM key.

- On its next unlock the device mints one (seed wrapped under the root beside the X25519 key, binding signed), and stores it once through `POST /api/auth/identity/kem`.
- From then on every share sealed to that person is suite 2.
- Shares sealed to them earlier stay suite 1 until the owner's device next opens Drive.
    - It lists what it shares out.
    - For each suite 1 share whose grantee now serves a KEM key the pin accepts, it re-seals the node key hybrid at the current epoch through `PUT /api/drive/shares/:id/envelope`.
- The repository accepts that only from the granter, only for a live share, and only at the node's current key epoch, so a rotation in flight is never raced.

### Authorization is the walk

Every node-addressed request already walks the ancestors.

- For a caller who is not a member of the workspace, the walk also looks for an unrevoked, unexpired share of any node in the chain granted to the caller, or matching the link token.
- The nearest one sets the role.
- A caller with neither gets 404, the same answer as for a node that does not exist.

| Role   | May                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Viewer | Read, list, download and follow the feed                                                                                                                                  |
| Editor | Also create, upload, rename, move and trash inside the share. A move must keep both source and destination inside the same share, since the mover holds no key outside it |
| Owner  | Alone shares, revokes, purges, restores, and moves nodes across the share boundary                                                                                        |

### Bytes belong to the owner

- Everything an editor uploads lands in the owner's workspace and counts against the owner's quota.
- Begin checks the owner's allowance and refuses with 402 whoever is uploading, and the editor sees the owner's free space.
- Node rows record `created_by`, so the owner can see who added what.
- A copy within the owner's workspace points at the same object, as the copy rule says. One brought in from another workspace is encrypted again under a fresh content key.

### Each share has its own feed

`GET /api/drive/shares/:id/changes?since=` is the owner's workspace feed filtered to rows whose ancestor chain contains the shared node.

- It is one walk per row over a page of at most 200.
- It is merged with the share's own membership events.

The filter alone would lie at the boundary:

- a node moved out of the share no longer has the shared node in its chain and would vanish without a word;
- a folder moved in announces only its root while its descendants keep sequence numbers below the cursor.

So a move whose source and destination chains cover different shares writes a `drive_share_events` row for each affected share: `left` or `entered` with the node id, at the workspace's next `change_seq`.

A client drops the subtree on `left` and lists it on `entered`, the same way it lists the shared node itself on first sync.

Revocation ends the feed with 410. A sync client mounts each share as a root of its own, and "Shared with me" is the list of the caller's live shares.

### A link is a share without a grantee

`/s/{token}#{secret}`

- The path token, hashed, finds the share; the fragment never leaves the browser.
- `GET /api/drive/links/:token` returns the shared node with its envelopes and, for a file, a presigned URL, with no session.
- The browser derives the key and decrypts in the crypto worker under an ephemeral session.
- Links are viewer-only in the sharing release, with an optional password and expiry.
- They are rate-limited per token and per address, because the token is the only secret the server ever sees.

### Revocation stops the server; rotation shuts the door

Revoking a share sets `revoked_at`. The server refuses that grantee on the next request, on every route, because the walk consults shares live.

The same write empties the row, a link's too, whichever way it ends: the sealed keys, salt, password mark, end date, use count and last use go. Its ids, who, and when it was made and ended stay. A repeated stop is then told it has ended, and the recipient's device that the share is over. A link past its end date hasn't ended: its maker can extend it.

Two things revocation does not reach, and the document says so rather than implying otherwise:

- Presigned download URLs already issued stay valid until they expire.
    - So URLs for shared content are issued for 15 minutes and reissued on demand, which a revoked grantee cannot do.
    - A member who kept a content key and an unexpired URL can still fetch and read that one object inside that window.
- Keys a former member cached are theirs.

So the owner's client then rotates:

- a new node key for the shared node and every descendant, `key_epoch` bumped;
- each child's key envelope rewrapped;
- each metadata envelope and content-key envelope re-encrypted;
- the share envelopes of the members who remain re-sealed under the new key.

Content keys and objects are not touched: re-encrypting terabytes to shut out one person is not something a client does.

The guarantee is about authorization: a revoked member gets nothing further from the API, and nothing further from the store once the last URL they held has expired.

It assumes an honest server. One that colludes with the revoked member can serve them the old envelopes and objects, and the content keys in those still open existing versions.

#### The sharing ledger

Which shares and links a rotation seals again is not the server's to say.

- The owner keeps a sealed ledger in their settings: the people each node was shared with and the links they made.
- It is written when they share or make a link, and cleared before a stop reaches the server.
- A rotation, and the pass that upgrades older shares to the hybrid suite, seal only what the ledger holds.
- A share or link the server lists that the ledger does not is left with its old envelope, which the rotation makes unopenable.
- A link the ledger holds is ended, not sealed again, when it can't be carried into the new epoch. Rotation work sends each link's `kdfVersion`, and every client (web, iOS, Android) reports such a link `unsealable` and the server revokes it:
    - its row names an older derivation;
    - it has no sealed secret;
    - its sealed secret no longer opens (an older derivation or a damaged row), which ends the link instead of failing the rotation on every retry. In the browser the owner's device, or a family manager's, first looks at the item for the keys kept for it: the item may be healthy and its link still be under a key someone swapped in and took out again;
        - One of several items that stopped before the last of its keys is looked at again by itself. A look that isn't answered ends no link: the change waits.
        - Such a look is for the link alone. The item opens, so nothing the look says of the item freezes it or keeps it from its new keys.
        - The link still ends where the look is refused, as it is to a family member who isn't a manager. Kept back, the item would leave this change and every later one of the drive waiting for a manager.
        - It still ends if the look by itself stopped at its own limit (20,000 rows or 200,000 tries) before the key was found.
        - It still ends if the kept key is under an older family key this device doesn't have.
    - it is a password link sealed before the password key was kept, which can't be sealed again without the password.
- A key change never ends a link of a kind the device doesn't know (`rotations.ts`, `knownLinkRoles`). A device may name the kinds it knows: `linkRoles` on the request for work (route 29 of the groups API too) and in each rotated node. One that names none, as no app does yet, is taken to know view links only.
    - Any other link is left out of its work, and its batch neither seals nor ends it.
    - A link that edits is never ended for being left out, not even by a device that knows the kind: only its maker's can seal it (`docs/editable-links-design.md`, 15, E1).
    - That link stays under the old key and opens for nobody, until a device that knows its kind seals it again. Its owner still sees it listed, and can give it an end date or turn it off; Who can open leaves it out.
    - Every link is a view link today (`drive_links.role`); this comes first so that no app already out ends the next kind.

### What a rotation must visit

Rotation is the one client-side job in Drive whose size is a subtree. It has to survive being interrupted and being raced.

A `drive_rotations` row names the root and the target epoch, which the server takes from the workspace's `key_epoch_seq`. Every epoch a node has ever carried came from that same counter, so the target is above all of them.

What the rotation has to visit is not "nodes below the target" but nodes that are either below it or wrapped under a parent key that is.

- A node carries its own key's epoch and, separately, the epoch of the parent key its envelope is wrapped under.
- The rotation is finished only when every node in the subtree has both at or above the target, except the root.
- The root's parent lies outside the rotation and never reaches the target.
- The root is done when its own epoch is at the target and its envelope is wrapped under its outside parent's current key, which the ordinary move precondition already states.

The distinction matters because the tree moves while a rotation runs:

- A node already at the target moved beneath an unrotated folder is wrapped under that folder's old key.
- A node created beneath an unrotated folder draws a fresh epoch above the target but is likewise wrapped under the old parent key.
- Judged by their own epoch both would be skipped, and clearing the parent's old key would strand them.
- Judged by the parent-key epoch both are visited and rewrapped, keys unchanged.

### Writes while a key change is walked

The device that walks a key change holds each item's new key from the moment it seals the batch, before the server has taken it. A write from that device, or another thread of it, that wraps or seals with that key under the old epoch's number makes something no other device opens: a new file under a folder whose batch is out, for one.

- So while a change is being walked, the server refuses with 409 `rotating` every write that would wrap or seal content under the key of a folder or file inside the change that the walk hasn't reached: a new file, folder, copy or version in it, and a move or a restore to the top folder into it (`underUnrotatedParent` in `packages/db/src/drive.ts`). Clients wait and try again, or say so.
- A rename, share or link of an item not reached yet goes on, and so do a move and a restore to the top folder of that item itself: an item whose name opens for nobody is renamed to let a walk that stopped finish, and the owner's device puts a name back (kept keys). A client that sealed one under a key the server hasn't taken loses only that name, which the owner's device puts back, or that link, which is closed. One that moved the item with that key loses nothing: the key the move replaced is kept, and the owner's device puts it back. Each client keeps its own writes out of its walk's batches.
- **Being walked** means the change started, a batch of it landed, or a device asked for its work, in the last ten minutes (`walked_at`, `ROTATION_WALKED_MS`). A walk asks before every batch. Only the first three asks after the start or the last landed batch count (`walk_asks`): a walk stuck on an item that never opens asks again at every opening of the app and lands nothing, and holds writes for about ten minutes after its last progress, no more. A walk taken up again after it made progress counts from its first ask. An ask moves the stamp at most every 30 seconds.
- **This narrows the window, it doesn't close it.** A device frozen, or a send hung, for more than ten minutes between its ask and its batch still sees writes go under the folder meanwhile. Only the client keeping its own writes out of its walk's batches closes it.
- **In a family folder** these writes are refused whether or not the change is walked: a node wrapped under a key a removed member holds would stay theirs (`docs/groups-server.md` 8). Its walk seals nothing under a key the server hasn't taken.

### What doesn't open

An editor can leave items in a shared folder that open for nobody, and the server can't tell. They can't take a new key, so they stay in the work for good. Every client goes past them, so what comes after them still gets its new keys.

On the web (`packages/drive/src/walk-pages.ts`):

- **Passed for the rest of the walk:** an item whose key, name or a version fails its authentication, or whose name opens to nonsense (an editor holds the key to seal it with), and everything inside it. Nothing more is asked for what is inside.
- **Tried again:** anything else, such as a parent not re-keyed yet, an item changed meanwhile, a folder in the Trash, attributes this client refuses or a newer format. Only those pages are read again, four rounds in a row with nothing re-keyed at most.
- **Waits for an update:** what the server doesn't take from this version of the app (`unsupported`, below) is tried again like the rest. If the walk ends with something left, the client reads the remaining work once more. If each item in it was last answered `unsupported` at the change number it has now, or is inside such an item, the app says that some keys haven't changed yet and that an update finishes it (`updateFinishes`, the same rule on the iPhone and Android). This version then doesn't walk the change again by itself, in a family's folder until something in the folder changed.
- **A failed request** ends the walk and says nothing of any item.

**What the server doesn't take.** `nodes/:id/rotation/nodes` answers for each item of a batch. One whose record is signed in a form the server doesn't take, by an older app, is `unsupported`: it keeps the key it has, the others get theirs, and the walk goes on. The key change stays open until that item has a new key too. The whole request is refused only, looked at in this order,

- with 400 `bad-signature` when a signature isn't by the account's present keys, which a device then looks up again;
- with 409 `rotating` while a manager's device is putting something back in this change;
- with 409 `unsupported` when the refused item already has its new key and was sent another (`againAt`).

What the server took of the batch stands then too, and the error lists each item's outcome.

The owner's walk (a manager's, in a family) then looks at those items and closes the change around them: [below](#items-that-dont-open-in-a-key-change). What follows is what a walk does that may not look (another member of a family, or one against a server from before), and what the owner still hears of an item no look could decide.

When only items that don't open are left, the walk stops. The rotation stays open on the server, so no other can start in the drive, and the tab doesn't try again until the files are next opened. A family member is told that it finishes once a family manager opens HushOS on an updated app.

The owner (a manager, in a family) is told what to do, once for each set of items (`apps/web/src/lib/drive/unopened-items.ts`). Each way out takes the item out of the work, so the next walk finishes:

- **Only its name doesn't open:** rename it. Not in a family folder, which takes no new name until the key change reaches it.
- **An earlier version doesn't open:** delete that version.
- **Its key or its current version doesn't open:** delete it forever. In the Trash it is still work.

### Items that don't open in a key change

Designed 2026-12-20 after two reviews; built on the server and the web 2026-12-21 (`packages/crypto/src/drive/look.ts` with `look-cases.json`, `packages/db/src/kept-repair.ts` `lookAt`, `rotations.ts` `freezeNodes`, the walk in `packages/drive/src/client.ts`, `apps/web/src/components/drive/frozen-line.tsx`). The phones do the same since 2026-12-22 (`crates/hushos-core/src/drive/look.rs` and `walk_looks.rs`, `Vault+Looks.swift`, `data/vault/Looks.kt`). It replaces section 4 of [owed-key-changes-design.md](owed-key-changes-design.md).

One item that doesn't open keeps its key change open for good: the next change in the drive is refused, and so are moves out of the folder. An editor can plant one on purpose. One rule ends that.

**The rule.** From one look at an item:

- **A key of it opens:** it gets new keys, so everything in it does too. Each of its parts (its name, each version) is
    1. sealed again from the first of its keys that opens it;
    2. else replaced by the newest kept one that opens;
    3. else carried as it stands, and marked.

    A name opens only as rule 9 in `kept-cases.md` has it: it is a valid name, or one refused for nothing but a later app's attributes. A version opens when it decrypts.

- **Nothing opens its key:** it is frozen, by one marked kept row. Only new keys or deletion end that.

#### The look

- **What it is:** for up to 200 items that failed on a page, or whose folder couldn't be listed (in the Trash, say), the server sends each with all that is kept for it, and every folder above with the same, previous envelopes included. It is the page of `workspaces/:id/kept`, for named items whether or not anything is kept, all of one moment.
- **Only a holder gets one:** the owner of a personal drive, or an active manager of the family.
- **The verdict is one pure function** over that page and the drive's key, with cases both twins run. What either it or the worker's session opens counts as opened.
- **It is decided per folder and epoch.** The keys a folder had at one epoch are fetched and tried once in a walk, whole or cut, and remembered. The next look names the ones the device has, and the server leaves out what is kept for them. The folders above an item come with every look all the same, as they are now: they say whether the item is this change's, however deep it is, and which key its folder has by now. So thousands of garbage children under one buried path cost one path.
- **A key is said not to open** only when the item's folder is itself at or above the target (or is the one outside the change), at least one key of that folder at the very epoch the item names was found, and every one found was tried on every wrap the item has: present, previous, kept. An envelope is bound to its folder and epoch, and a key swapped at the same epoch leaves the one it replaced among the kept. Nothing else need open with it: an editor can see to it that nothing does.
- **Or where the folder's key at that epoch is past finding.** After a member's batch gives a folder a dead key, she makes something in it, sealed under that key. Once the folder has another key, no envelope of the dead one is left anywhere, and the thing would wait for a folder's key for good. The same goes for what is in a folder that opened for nobody until her batch gave it a key that does. Such an item is frozen, never for certain (no Delete forever), only when all of this holds:
    - its folder opens as it is now, at a later epoch than the item names;
    - the page is whole, and every wrap of the folder's key at that epoch that is on it, if any, was tried and opened with nothing;
    - no other wrap of the item opens: one moved in there has its key from before kept;
    - nothing that leads to it is under a version of the drive's key this device lacks.

    **Why no honest item is frozen so.** Who sealed it had the folder's key at that epoch, and an honest device takes a folder's key only from an envelope the server has. While a key change runs, a folder it re-keyed can't be moved, so the one envelope of its new key stays as it is but for a manager's batch, sent only after a look opened that envelope with every key of the folder above. A swap at any other time leaves what it replaced among the kept, which outlive the change's work. On a page that is cut, that may be what was left out: the item waits, as before.

- **Under its folder's present key, with the label of the one before:** released Android could upload into a folder mid-change that way. Such a child doesn't open under its label's key, yet isn't lost. So no item is called certain not to open before its folder's present key was tried on it: that key is one of those a walk remembers. Only in a holder's look and walk, a child whose key nothing else opens is tried with its folder's present key at that old label. It counts only if its name and every version then open, and nothing is carried for it; it is wrapped again in the same batch under its true label, and its old key, wrapped as it should have been, is kept as its previous envelope (a holder's batch only), so a device that resumes the walk opens what is inside. A walk asks the worker for this only once the server has served it a look, which it does for a holder alone. Otherwise it goes on as before. A key swapped in can't pass, its envelope being made under the folder's key before. No reading path and no `judgeKept` gains the try.
- **`wait` is neither:** a newer format on the item or above it, or a key of the drive this device lacks (a family's older one) on the way to this very item. A step under an older version that leads to the top folder's key says nothing where that key opened some other way: a top folder has one key at an epoch. Else a member about to be removed holds the change up, on every device that opened the family since, with garbage she moved once. The change stays open. So it does after a failed request, a lock, or trust that didn't load.

#### Its key opens

- **Sealed again** raw, so a later app's fields go along. Bytes that decrypt and are no name don't count as opening: Carol has the key while she may edit, and junk sealed under it would otherwise end the search before the good kept name. A name from before names were padded gets its padding. In a family folder this is what every record gets already, with its origin.
    - In a personal drive it is signed in the form its check gives (`resealForm`) only when the raw bytes are what this app parsed and would write itself. Otherwise ordinary only where the owner's own signature on it verified, else re-sealed.
- **A kept name in its place:** the newest at the item's epoch that opens. Sent in the same batch, sealed at the next metadata version and signed as a put-back rename is. The server checks under its lock that the kept row is there. Without this, Carol renames everything to garbage before she is stopped, and the change drops the good names (`dropKeptNames`) as it re-keys.
- **A version has no kept one.** Only a key change ever replaces the record of a published version. The version before the broken one is a part of its own: sealed again, and there to restore for its 30 days, as today.
- **Carried:** the envelope stays byte for byte with its writer, signature and origin. The owner signs nothing. The batch names it `carried`, and the server marks it (`metadata_unopened`, `file_versions.unopened`). A holder alone may do that to an unmarked part. Once marked, any member's walk carries it again.
- **The mark is for every reader,** grantees, link visitors and the operators of a report (its snapshot keeps both marks) too: the part doesn't open, and no key is tried. Else a name Carol sealed under a key only she has would open once someone swapped that key in, and, as the oldest name at its epoch, say that hers is the right one. `judgeKept` never asks a marked name. A new name or version clears the mark.
    - Run against `judgeKept` without the mark: after one swap her key counts as the right one, with nothing put back yet (`repair`, `key` null, `newKeys`). After a second swap the owner's device puts her key back.
- **When the look was cut** (one path with over 20,000 rows), the part may open with a key out of reach. The item is re-keyed and the part carried all the same, but the finish and a confirm leave the item's kept rows while that part is marked, for an app that can read further.
- **A folder already at the target** whose envelope opens for nobody, but whose previous one does, gets a new key again from that, at a fresh epoch above the target, with its records from what still opens, their origins included. A holder only, and only while this change runs and the previous envelope is held. Families only: in a personal drive nobody but the owner sends batches. Otherwise one garbage batch by a member about to leave a family holds the change: the folder is no work any more, and its children can't be wrapped.
    - **Why a fresh epoch:** shares that batch sealed stand at the target with the dead key, and the ones not sealed again have to fall behind and end.
    - **Its name:** sealed from what still opens: the present name, its origin, or the name the member's batch replaced (served as `nameBefore` to the look and the walk), whichever opens with the key before.
    - **What that batch wrapped under the dead key** is work again: work also lists anything wrapped at an epoch its folder no longer has. It gets a key again too, from its own previous envelope. The worker says of such an item that its key doesn't open, as trying again changes nothing, and the walk looks at it.
    - **Sent by itself first,** before anything else in the work: what is further down is listed through that folder, and would find it shut.
    - **So does one made since the change began and then moved with noise,** at the target or above it with its key among the kept (families only). Wrapped again as it is, it would carry a key that may be known through a folder that lost its own; the server takes the batch where it holds a previous or a kept key of the item.
    - **The change still ends:** its work is what is below the target, by its own epoch or its folder's. The folder is above it, and its children are wrapped at its real epoch, above it too. The finish clears the previous envelopes as ever.
    - **A batch refused** leaves the folder as it was, and no work names it: the walk keeps it in mind, looks at it again, and gives it another key only if it changed since the last look. It goes before the work is asked for. While such a folder is left, the walk asks for the first page as a page after one, which never ends the change.
    - **With nothing else left,** each is looked at once more, and given another key if that can be done now. Otherwise it is set aside as that look had it, with the key, name and shares from before put back, and the change ends. A later look gives it new keys. Nothing of this says that it opens for nobody, so nothing offers to delete it. One that changed since the look is looked at once more. One a look can't judge, or the server doesn't set aside, stops the walk, and the change stays open.
    - **A link of it that opens under no key tried yet** is looked for by itself first (above), and the folder is sent after that.
    - **Released apps** read the folder by the epoch its row names. They can't wrap its children, as they couldn't before, and go past them until a newer app has finished.

`judgeKept` changes with this (rule 9 in `kept-cases.md`): where no name opens, the item gets new keys and the name is carried, instead of `newKeys` false or `stuck`, `name`. Where the present name is marked, every key is the same and no kept name opens, it is confirmed.

#### Nothing opens its key

The device sends the item and its change number (`nodes/:id/rotation/freeze`, up to 200). Under its lock the server checks: a holder, this change running, the item in its subtree, the change number (`stale`), its folder at or above the target (`parent-not-ready`), and not a family's top folder. It can't check that the item doesn't open. It keeps the item's envelope as a kept key, with the path above it, and marks that row `frozen`. The item gets a new change number, which the answer gives. Each item is answered for itself, a refusal (`forbidden`) included.

**A folder above the change's own item that opens for nobody** can't be frozen, being outside the change, and the item can't be wrapped under it. A member can make one, put an item in it, share the item and stop the share. So the walk, at its end, sets aside the change's own item instead, opened or not, while it still has its old key. The change closes. Where the item has a kept key, the manager's kept pass takes it out to the top folder and gives it new keys. The same where that folder opens only by a key no ordinary move puts back: it needs a change of its own, which this one holds up. Where a move does put it back, nothing is set aside: the kept pass does that, and the next walk goes through.

One this change gave a key already has its envelope from before put back first, and that is what is frozen: in a family, a member's batch can give a folder a key that opens for nobody, and a cut look freezes it without being sure. Else the finish would clear its previous envelope, the only key to everything in it, while the frozen row kept the dead one. The one it had from the change is kept as a step of the path, not with the item's own keys, for as long as it is frozen: such a look may have been wrong about it, and what was made in the folder since is under that key alone. Its name goes back with the envelope: a batch by a member who doesn't manage the family keeps the name record it replaces beside the previous envelope (`prev_metadata_*`), cleared with it at the finish. It is saved with its key's epoch and counts only beside a previous key of that epoch, so one that a container of the release before left behind never goes back in a later change. If a name was written over it since (an honest rename may be the only copy of that name), the present one stays, and the saved one is kept beside it as a kept name at its own version and the restored key's epoch, for a look to choose; a version never goes backwards for a reader. It isn't a kept name: one at the same metadata version would have every kept page refused, and the owner's devices would be sent to a kept pass after every member's change. A share on it gets back its envelope from before too, if the batch kept one. One with nothing to put back (made or sealed again at the dead epoch after the batch, not sealed again by it, or of an older suite's length) stays unreadable until new keys, and can be stopped. A link has one seal, under the key that was taken out: it opens nothing until new keys, which end it.

**An item is frozen while it has such a row at its key's epoch.** That follows the item, whatever envelope it is given and wherever it goes.

- **It and all in it are no work,** for any change and any app. So the change closes around it, with its path kept. A change that finishes leaves the previous envelopes of all that is frozen and in it, also one started on something inside; deleting it forever clears them.
- **Nothing in it, nor the item itself, is written, renamed, shared or moved, by anyone:** 409 `frozen` for a new folder, an upload, a copy or move into it, a new version, restoring an earlier one, a name or colour, a share or link and any change of one, and a key-change batch from an older page. What was sealed there would be under a key that is owed. Except:
    - the Trash, restoring in place, deleting forever, and stopping a share or link;
    - a move of the frozen item itself, by someone whose device opens it. It stays frozen;
    - a move out, to a folder that isn't frozen, of an item inside that has a kept key, by a holder who names its change number and doesn't say `sameKey`: the repair. It can't be confirmed before it has new keys.
- **An upload begun before** is refused at completion with the same 409. The server lets the upload go, deletes its bytes and gives the space back. The app's row says it failed, with the words below. The file on the person's device is untouched, and an editor keeps its draft.
- **Sealed documents** aren't in it: tags and a family's share list are one row each per drive, under the drive's key, and the top folder can't be frozen. So a tag can still be put on something in a frozen folder: no key of the folder's seals it.
- **Shares and links it has** stay as they are. A share that ends on something in it is still recorded as due in a family, but not listed, or older apps would start a change at every check.

**It gets new keys** once its key opens: after a move, or with an app that can read further. However it came to open, it can't be confirmed first (`needs-new-keys`): else someone who holds a key planted in it moves it with a wrap that opens, the owner's device finds nothing wrong, and the freeze is gone with her key in place. A kept name goes back in that change's own batch: before it, the server refuses every name for a frozen item. It isn't served by a change that covers it. The owner's kept pass finds it as it finds anything kept, and Try again asks at once. Either is a look first. Then a holder starts a change on the item itself, saying that it is frozen, which alone makes it work. Its folder has usually had new keys since: the walk looks again at an item whose folder key at the epoch it names isn't on the device, and takes its key from the steps kept for it; the new key is wrapped under the folder's key as it is now. Started any other way on it or in it, by an older app say, a change has nothing to do and finishes at once. The new key's epoch ends the freeze; the finish drops the row.

#### What people see

- **The owner, or a manager:** “Doesn’t open” in the item's row and in Info, under its name, with **Try again** and **Delete forever**. If it fails: “It still doesn’t open.” Nothing is said about keys. A look the server limits (429) waits and is asked again.
    - Delete forever is there only when a look by this very device, at this change number, tried everything and opened nothing. Never for `wait`, nor after a cut look. The server deletes it only while it is still set aside (“Delete forever for a selection”).
    - The mark comes with the owner's listing and change feed only. A share, a link and their feeds never have it.
- **A member of the family:** the item reads as unreadable, as today. Where their walk had to stop: “This finishes once a family manager opens HushOS on an updated app.”
- **Anyone refused:** “Nothing can be changed or added here until its owner or a family manager fixes a problem.”
- **A carried name** reads as an unreadable one does today, and can be renamed. The notice of #667 goes.

#### A folder above the target

Run on today's code, in a personal drive, with a folder made at epoch 50 during a change to 2:

- what is made in it is left out as fresh, and the change closes with the folder's own key never changed;
- an older item moved into it fails in the worker (“wrapped under an older folder key”) and never reaches the server. The change stays open.

In a family the second takes no malice, by the same code: make a folder during a change, then move an older file into it.

- **A personal drive draws targets above 10,000,** the highest epoch a client may name. No folder made during a change is above it, so each gets a new key. This cures released apps too. No app has a ceiling for an epoch: the server's column and its requests end at 2,147,483,646, the core counts to 2^53, the phones in 64 bits.
- **A walk wraps a child at its folder's real epoch.**

#### Other ways to hold a change open

- **`NOT_CARRIED`:** needs a node at the target under a folder not yet reached. The server refuses to make or move one there in a family, and a personal drive never checks. Not plantable.
- **`SHARED_IN_FAMILY`:** only where the app has no family list at hand. The web always has, and ends what it can't carry. Not plantable.
- **`unsupported`:** the client and the server read the same row under its change number and take the same branch. Not plantable.
- **An item in the Trash,** alone or with the folder it is in: walked all the same. A look opens the folders above it, and looks next at one of them that opens for nobody.
- **A path of over 20,000 kept rows, with a folder's key at the item's epoch behind it: plantable, and not closed here.** The page is cut, so nothing says that key is past finding, and the item waits. It is not marked, but it is named to the owner or a family's managers as what holds the change open. It is in its folder's list as unreadable, and once it is deleted forever the change ends.
- **A family's share list out of turn:** plantable, and closed by itself (family-sharing-design.md 3, "A list written out of turn"): items with a share or link wait for a manager's device to write the list again, and the rest get their new keys.

#### Tried against it

| Sequence                                                                                                      | What happens                                                                                              |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Carol, about to be stopped, puts garbage over a key or a name she knows, to keep it out of the change         | What it replaced is kept. The look opens it                                                               |
| She gives a folder a dead key, then makes something in it, or wraps what was in it under that key             | The folder and what was in it get keys again; what she made is frozen, not for certain                    |
| She makes a folder of noise, puts an item in it, and stops a share of that item                               | The item is set aside; one that opens comes out to the top folder with new keys                           |
| She moves a folder above the change's item with noise while the change runs                                   | 409 in a family, but for a manager. In a personal drive the owner's device puts the key back              |
| She buries a path under 20,000 rows                                                                           | Items that open are re-keyed; the rest are frozen. Nothing kept is dropped                                |
| She drags a file out of a frozen folder, or renames one in it, with a key she has                             | 409. What the owner repairs out of it ends with new keys                                                  |
| She fills names with junk sealed under the item's own key, before she is stopped                              | No name, so the kept one goes back                                                                        |
| She moves the frozen item itself under a key of hers                                                          | Still frozen. It opens, so the owner's device gives it new keys                                           |
| She plants a name under her own key, has it carried, then swaps the key in                                    | The mark: it is no witness                                                                                |
| She plants a garbage folder with more in it, or 5,000 garbage items in a good one                             | The folder is frozen, alone; the 5,000 are, each, after one path was looked at                            |
| Someone stopped has the old folder's key, and the server helps: an envelope of their making for a frozen item | It opens to their key and gets a new one. They gain an item they wrote, read as unverified, as today      |
| A server withholds kept rows                                                                                  | A part is carried, or an item frozen, that would have opened. It could have deleted the rows              |
| A server calls a good item frozen                                                                             | No Delete forever: this device's look opens it                                                            |
| A device is lost after the folder was re-keyed, or between a freeze and the finish                            | The previous envelope gives the key the child names; the next device reads the work that is left          |
| Two devices at once, or a move or a confirm between the look and the batch                                    | The change number: `stale`, looked at again. A confirm only ever drops copies of the same key             |
| A kept item in a frozen folder                                                                                | Comes out to the top folder once the change is over, then gets new keys                                   |
| A frozen item in a folder that is repaired or re-keyed later                                                  | Its own path still leads to the key it names                                                              |
| Garbage left in a family by Sam, removed, with only members online                                            | All else gets new keys. The change closes once a manager's newer app comes                                |
| Dave has a share on the frozen item                                                                           | It goes on opening for him, and he can only read                                                          |
| Carol's share is on the item itself                                                                           | The stop holds on the server; its keys are the old ones until it opens or is deleted                      |
| 1.15.1 or today's web walks a change with a new planted item in it                                            | It can't finish, as today, until a holder's newer app does                                                |
| 1.15.1 meets one already frozen, or a marked part                                                             | The frozen one isn't served. The part fails under the new key by itself; the change waits for a newer app |

#### What stays open

- Until it has new keys, a frozen item opens for whoever has its old key, if a server serves it to them. So does what a stopped person made during the change in a folder already re-keyed. The record of owed changes is for the second.
- A carry can't be undone, but where the look was cut.
- A leaving member's garbage batch on a file, or on a folder's name, loses it as the change finishes. They could have deleted it forever.

#### Still to do: one walk for both phones

A family folder's walk is mostly the core's: its ledger opens and seals each node, and the phones send what it gives them. A personal drive's walk is written twice, in Swift (`Vault+Rotation.swift`) and in Kotlin (`data/vault/Rotation.kt`), and asks the core only what a look came to. It should be the core's as well. The review of 2026-12-22 found four faults there, each in both copies or in one, that a family's walk doesn't have:

- an item that a kept key opens was left out when a version of it had to go along as it was;
- a folder whose name doesn't open counted as one whose key is unknown;
- a change that a turn before had ended by setting its own item aside was said to have given it new keys (the iPhone's);
- a version was opened by stricter rules than the look's before it was sealed again.

### What a member's batch replaced

Built 2026-12-22, on the server, the web, iPhone, Mac and Android. A key change in a family folder is walked by whichever member's device is open. The server can't compare what a batch seals with what it takes the place of. So before a batch from somebody who doesn't manage the family gives an item a new key, the server keeps what it replaces, sealed as it was, until a manager's device has compared the two (`packages/db/src/kept.ts`, `keepReplaced`).

**What is kept,** in four tables (`drive_replaced_keys`, `drive_replaced_parts`, `drive_replaced_steps`, `drive_replaced_history`):

- **A name** and **each version's record**, with their signatures and origins: one of each name (by its metadata version) and of each version, the first since the item was last confirmed. A later batch only adds its sender to `replaced_by`: a version's content key never changes, and a name only with its version number, so the first says all there is.
- **The item's wrapped key,** only with a part that wasn't kept yet, and the wrapped keys of the folders above it as they stood.
- **A file's past keys** (`docs/version-history-design.md` section 4): of each entry replaced, the first since the last confirmation.
- **What a move or a rename left waiting** goes along, since a new key ends that.
- **Nothing** of a manager's own batch, but a name it puts an earlier one in place of, nor of the top folder, whose key is the member list's to check. A batch that only wraps an item again keeps its key as a move does.

**It costs** one record for each name and version, however many changes there are, and at most one key for each of those. These records count in nobody's storage. **The files behind them do:** an earlier version, or something in the Trash, that the clean-ups would have deleted stays until it is compared, and takes up the family's space until then. Every page of the feed asks whether anything waits, with two small indexed queries (`anyReplaced`).

**Somebody can wait for a manager here in one case.** No batch is refused for what is kept. But the names and keys count towards `MAX_KEPT_BY_OTHERS`, with what moves and renames left of the item themselves: at 100 of an item, only a manager moves or renames it until it is compared. They can't be left out of that count. A key change ends what moves and renames left and takes it along here, so the count would begin again with each change, with no bound on what a manager's device has to compare for one item. In ordinary use it takes a hundred renames of one item, or as many changes with something new in each, with no manager's device open in all that time.

**How long:** until a manager confirms the item, with no limit in time. It goes with the item, the version, the family folder or the family. The clean-ups of the Trash and of earlier versions pass such an item over, and so does a new version of the file, which otherwise deletes all but the one before it. A person who may delete it still can, and an editing session's later save still takes the place of its own earlier one.

**A manager's device** is told by the feed (`replaced`) and lists the items a page at a time, the ones it replaced itself left out while somebody else manages the family too. With each page come the manager's own grants of the folder's earlier keys that the steps name. A grant is opened by the member list its giver signed (`openEarlierAreaGrant`), whoever gave it and whether or not they are still in the family.

- **The comparison** is one pure function in two steps, `judgeReplaced` and `settleReplaced`, held to `crates/hushos-core/fixtures/replaced-cases.json` with the rules in `replaced-cases.md`. What the envelopes hold is compared byte for byte: a key change seals each record again as it was.
- **The same:** confirmed at the item's change number, and what was kept is dropped.
- **Not the same, a version:** the stored file decides, never a signature. It is asked with each record's content key: the thumbnail behind the file if there is one, 64 KB, else the file's last chunk, which fixes its size as well (`stored-file.ts`). A record that doesn't open the file is never written. The file isn't asked only where the present record opens with none of the item's keys, all of them being here, and the kept one's own writer signed it and is in the family.
- **Not the same, a name:** the present one stays while it is what its writer signed and that signature holds. Else the kept one goes back, at the same metadata version. A name given since stands if it opens; if nothing opens it, the newest kept one that does goes back as a new version, signed in the form it verifies in itself.
- **Something goes back** in an ordinary key change of the item, or of the folder above it that has no key, sealed from the kept record and checked by the server against it (`fromReplaced`, `metadataFromReplaced`), at the change number it was compared at. That drops nothing: the item is compared once more, and confirmed then. The writer's name and signature stay on a record that had them. One that never had a signature, or whose writer can't be checked, reads "Unverified" as it did.
- **That change is the managers' for ten minutes** from its start or its last batch (`drive_rotations.repair_until`). Else the first batch in it could be another device's, and the one that puts something back would come too late each time. A manager's device alone can start one so (`repair`), and only on an item with something kept, in itself or inside it. Anybody else's batch gets 409 `rotating`. Asking for its work doesn't extend the time, and an hour after its start it is over whatever still lands. Once it has passed it is an ordinary change for good, and the family's folder list says so (`left`), so that any member's device finishes it. If nothing had gone back by then it ends by itself (`rotationRuns`): it changed nothing, what it was for may open for nobody else, and the next look starts another, three times on one device at the most. A time the server or the network didn't answer isn't one of the three. Every other change, one that a manager began and left included, takes anybody's batches from the start.
- **Not certain,** a key out of reach or a file that can't be asked: the item waits as it is, and what is kept stays.

**Pace** (`packages/drive/src/replaced.ts`, `apps/web/src/lib/drive/kept-items.ts`; `Vault+Replaced.swift` and `Replaced.kt` on the phones, which read the files on Wi-Fi only): in the background, one tab at a time, ten pages a pass, one file at a time in idle time and the smallest first, 256 MB of files a pass. At most 25 key changes a pass: with more to do, the items in one folder go back with that folder. An item is put right three times on a device, those nobody answered not counted, and then left for another, or for the next start. One that waits isn't looked at again until it, a folder above it, the member list or the account's own keys have changed; the browser keeps that beside what it keeps of moves.

**While a change runs,** a manager's walk that meets an item that doesn't open tries this first: what was replaced goes back in the same change, so nothing is set aside that needn't be. It reads no file for it; where one has to be asked, the item goes on and is put right afterwards. If the server doesn't take what goes back, with the item as it was, the item goes on once more as if nothing of it were kept, and what is kept stays for a later pass. The walk goes on without comparing in three cases: the server says that this isn't the account's to see (403 `forbidden`, as every other member is told), it says that there is no such thing (404 `not-found`, or 501 `unsupported` for a route it doesn't have), or this device can't compare what it sent. After any other answer, a proxy's page included, the walk stops and is tried again. It stops too while a phone may not write to the family because its guard is still being stored. A look goes by the same three answers. If one of these was said falsely, that is delay and nothing more: what was replaced stays until a manager's device has compared it.

A share or link of an item whose own key was lost isn't among what is kept: it ends with the change.

### Moves while a rotation runs

- A node cannot leave the subtree while the rotation runs.
    - A move whose source chain contains the rotation root and whose destination chain does not is refused with 409 until the rotation finishes.
    - The two walks a move already does decide that with no extra cost.
    - Letting a half-rotated folder leave would strand its children: the folder's new key is rewrapped under the destination, its children still hang off its old key, and the previous envelope that reached that old key is cleared when the rotation ends.
- Moves within the subtree, and into it while nobody walks it, stay allowed for nodes the rotation has not reached yet, since the parent-key epoch is what the rotation looks at. Into a folder the walk hasn't reached, while it is walked, they wait (above).
- In a family folder, a folder above the rotation's own item stays where it is until the rotation finishes, but for a manager.
    - The item's new key is wrapped under a path that opens from the top. Noise over a wrap of that path stops the walk, and only new keys may mend it, which wait for this rotation.
- A node the rotation has already reached, one that still carries a previous envelope, cannot move at all until the rotation finishes. Its own row decides that in constant time.
    - A move rewraps only the current key.
    - The previous envelope would stay wrapped under the old parent's old key and bound to the old parent id.
    - So a client that unlocked fresh and walked down through the new parent could reach the node's new key but never its old one.
    - The unrotated children beneath it, which still hang off that old key, would be unreadable and unfinishable.
    - Rewrapping both keys instead would need the previous envelope wrapped under whichever of the destination's keys a reader on the old path holds. That is not a single answer, so the rule is refusal.

### One rotation at a time, in batches

- One rotation runs per workspace at a time.
- Starting a second is refused until the first finishes, which keeps the frontier a single line.
- The client works top-down in batches of 200 through `POST /api/drive/nodes/rotate`.
- Each batch is a set of nodes whose parents have already reached the target epoch.
- A batch is sent in parts of at most 4 MiB, in order, each node whole (`rotationParts` on every client). A node heavier than that goes alone.
    - Why: a page of widely shared files runs to megabytes (a hybrid share is about 6 KB), and the server applies each node on its own, so nothing ties a batch to one request.
    - The part size is `ROTATION_REQUEST_BYTES` on the web and Android and `rotationRequestBytes` on iOS; each client's tests hold it at or below the server's cap.
    - The server's cap on the route is 20 MiB, above the heaviest node its schema accepts (about 17.4 MiB). `heaviest-body.test.ts` holds the two together.
    - What one part applied is kept even if a later part fails. Tests: `a part that landed stays applied when a later part is lost` (web), `aPartThatLandedStaysAppliedWhenALaterPartOfTheBatchIsLost` (iOS `RotationTests`, Android `ContactTrustTest`).
- The node's `change_seq` as the client read it is the precondition on every row.
- A fresh subtree is not work (`listRotationWork`): nodes made after the rotation began, each wrapped under its parent's current key, the top one under a parent already at the target.
    - Why: a node made after the rotation began was made after the share it answers was stopped, so its key and envelopes were never served to the person shut out. Counted as work, a writer who kept adding nodes would keep the rotation from finishing.
    - It goes together: a folder and what is made inside it. Left out alone, the folder would never be re-keyed, and its children, below the target under it, could never be.
    - A node whose parent was re-keyed since it was made is not fresh: wrapped under a key the finish forgets, it is re-wrapped.
    - A node moved there keeps its own `created_at` and its old key, so it is work. While it waits for its turn, the whole fresh subtree above it is work too, parents first.
    - The residual is the one a re-wrap of a node at the target already accepts: a fresh node moved for a while under a folder not yet re-keyed had an envelope under that folder's old key. It was never served to the person shut out, and the next rotation that covers it re-keys it.
    - The next rotation that covers it re-keys it like any other node below its target.
- A new file whose upload hasn't finished is not work either (see the work set below): it has no `change_seq` for a batch to name, so it would hold the rotation open until the upload ended, up to a day.
    - Test: `a new file still uploading isn’t work, and lands only under the new key` (`drive.rotations.test.ts`).

Epochs alone are not enough for that check.

- A whole rotated subtree shares one epoch.
- So a node moved between two of its folders, or renamed, changes neither epoch and would have the client install an envelope bound to the old parent or the old metadata version.
- Every write to a node advances its `change_seq`, so a stale row is refused and the client re-reads it on the next pass.

### Previous envelopes and grants

The server keeps each rotated node's previous envelope beside the new one, in `prev_key_envelope` with `prev_parent_key_epoch`, until the rotation finishes. So a reader who holds the old parent key can descend through rotated nodes to the ones still below the frontier.

That reader must hold both keys of the root, which is the part a previous envelope alone does not give a grantee. The shared root's old envelope is wrapped under a parent outside the share, a key the grantee never had.

- So when a rotation starts, the owner re-seals every remaining share with both the new root key and the old one, in `key_envelope` and `prev_key_envelope`.
- A grantee who unlocks mid-rotation opens the previous envelope to reach unrotated children and the new one for rotated ones.
- The previous grant is cleared with the previous envelopes when the rotation finishes.

The work set is a paginated server query, `GET /api/drive/nodes/rotate?root=&cursor=`, over every published node in the subtree whose own or parent-key epoch is below the target.

- A file whose first upload is still in flight has no `change_seq`, is in no feed, and is not work either.
- It is safe to skip because completion checks the folder's key: a file nobody has seen yet whose folder was re-keyed since begin is `conflicted`, never published there, and is attached as a new file under the new key (`settleCompletion`, and the same-file attach refuses it). An upload that finishes before its folder's turn publishes the file, which is then work like any other.
- A crashed client resumes from the same query.
- When it returns nothing, the rotation row is finished and the previous envelopes and grants are cleared.

### Writes that race a rotation

Writes race it in one way that matters: an upload begun under the old node key would publish a content-key envelope nobody can open. So:

- every upload records the node's `key_epoch` at begin;
- complete requires it unchanged under the workspace lock;
- a mismatch is the `conflicted` state above.

The client fetches the new node key from the feed, rewraps the content key, and attaches. Attach checks the epoch of the envelope it is handed against the node as it is now, never the epoch begin recorded.

Renames, creates and moves already carry the epoch of the key they wrapped under, so an editor writing with a stale key is refused rather than accepted unreadable.

## Object storage

Any S3-compatible store works. The server uses the AWS SDK's S3 client and presigner, which already sit beside the SES client in the dependency tree.

Settings:

| Variable                                                                                                                                             | Purpose                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_ENDPOINT`                                                                                                                                   | S3 endpoint URL                                                                                                               |
| `STORAGE_REGION`                                                                                                                                     | Region name the endpoint expects                                                                                              |
| `STORAGE_BUCKET`                                                                                                                                     | One bucket per instance                                                                                                       |
| `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`                                                                                                 | Credentials scoped to that bucket                                                                                             |
| `STORAGE_FORCE_PATH_STYLE`                                                                                                                           | `true` for Garage and most self-hosted stores                                                                                 |
| `STORAGE_REPLICA_ENDPOINT`, `STORAGE_REPLICA_REGION`, `STORAGE_REPLICA_BUCKET`, `STORAGE_REPLICA_ACCESS_KEY_ID`, `STORAGE_REPLICA_SECRET_ACCESS_KEY` | The replica bucket; all optional, and without them replication is off, the worker says so at start, and deletions do not wait |
| `DRIVE_MAX_FILE_BYTES`                                                                                                                               | Per-file limit, default 32 GiB, reported by `capabilities`                                                                    |

- The bucket needs a CORS rule allowing `PUT` and `GET` with `Range` from `APP_ORIGIN` and exposing `ETag`.
- The Compose stack gains a Garage service with a bootstrap step that creates the bucket and the CORS rule, so `bun run selfhost:up` works unchanged.
- For the hosted service, the primary is Cloudflare R2 with the EU jurisdiction restriction, so content stays in the EU.
    - R2 charges nothing for egress, which is what every presigned download and every replication read is.
- The replica is Backblaze B2 in its EU region through its S3 endpoint.
    - Ingress is free and storage is the cheapest of the credible options.
    - That is the right shape for a copy that is written once and read in an emergency.
- Both are S3-compatible, so the choice is configuration, and the replica credentials live only on the worker.

Object keys carry no information: `ws/{workspaceId}/{objectId}`.

The store holds ciphertext only. A listing of the bucket reveals workspace ids, object ids, sizes and timestamps, nothing else.

## API and packages

A new `@hushos/drive` package with the same split as auth and billing:

| Entry        | Holds                                                               |
| ------------ | ------------------------------------------------------------------- |
| `./server`   | The Elysia handlers' logic: tree, uploads, storage client           |
| `./client`   | The browser orchestration: listing cache, upload journal, streaming |
| `./api`      | The contract implemented over the shared Treaty client              |
| `./protocol` | The constants                                                       |

Content and envelope primitives go into `@hushos/crypto` under a new `drive.ts`.

The crypto session gains requests for node keys, metadata, and chunk encryption, so that keys stay in the worker.

### Routes

Under `/api/drive/`:

- `capabilities`
- Workspaces:
    - `workspaces/:id/root`, `workspaces/:id/changes`, `workspaces/:id/trash` (empty);
    - `workspaces/:id/trash-batch`, `workspaces/:id/restore-batch`, `workspaces/:id/purge-batch`;
    - `workspaces/:id/documents/:kind`;
    - `workspaces/:id/kept` (cursor-paginated, or `?item=` for one alone), `workspaces/:id/kept/confirm`;
    - `workspaces/:id/copies/check`: whether up to 200 files, each at a version the device names, are really here and in the right place (`docs/photos-design.md` 3.5). For members, and for an editor of a shared folder about what is in the folder they name. 120 requests a minute. It changes nothing;
    - `workspaces/:id/move-out/check`: which of up to 200 files the person asking may not move out of the drive ("Moves across workspaces"). For members. 120 requests a minute. It changes nothing.
- Nodes:
    - `nodes/:id/children` (cursor-paginated), `nodes` (create);
    - `nodes/:id/metadata`, `nodes/:id/parent`, `nodes/:id/copy`;
    - `nodes/:id/trash`, `nodes/:id/restore`, `nodes/:id` (purge);
    - `nodes/rotate`.
- `uploads`, `uploads/:id/parts`, `uploads/:id/complete`, `uploads/:id/attach`, `uploads/:id` (abort)
- `uploads/begin-batch`, `uploads/complete-batch`, `uploads/attach-batch`: up to 50 at once (section "Batches, and who may open the folder")
- `versions/:id/url`, `versions/:id` (discard a superseded version)
- `thumbnails`
- `shares`, `shares/:id`, `shares/:id/changes`
- `links/:token`, without a session

All are session-bound and Origin-checked like billing. Bodies carry envelopes as Base64url with tight length limits.

### The protocol is versioned from the first release

A native client cannot be redeployed. A File Provider extension or a CLI that someone installed keeps running for months after the server moved on.

- `GET /api/drive/capabilities` returns:
    - the protocol version;
    - the content and envelope suites the server accepts;
    - the chunk size;
    - the per-file and depth limits;
    - the name length;
    - the tombstone window.
- So no client hardcodes a number it will later be wrong about.
- Every client sends `HushOS-Client: <name>/<version>`.
    - The server refuses versions below a configured minimum with 426 and a message that names the fix.
    - It refuses unknown suites on upload begin.
- Policy, meaning quota, limits, validation of preconditions, and what a state transition allows, lives on the server only.
- A client carries cryptography and presentation, never a rule the server would have to trust it to apply.

### Worker jobs

| Job                                        | Runs                                                                                                                                                                                                  |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drive.expire-uploads`                     | Hourly                                                                                                                                                                                                |
| `drive.finish-uploads`                     | Every ten minutes: uploads left unfinished (section 5, Abort)                                                                                                                                         |
| `drive.purge`                              | Daily, for trash and superseded versions past 30 days and for tombstones past 90                                                                                                                      |
| `drive.purge-subtree`                      | The fan-out queue a purge request pushes its node onto                                                                                                                                                |
| `drive.empty-trash`                        | A workspace's trash roots in batches                                                                                                                                                                  |
| `drive.replicate`, `drive.replicate-large` | Copy every completed object the replica does not hold, small and large ones beside each other, and set `replicated_at` on the object row, and `replicated` on its outbox row if purge got there first |
| `drive.delete-objects`                     | Drains `drive_object_deletions`, deleting the primary copy only for rows whose object is on the replica, or at once when no replica is configured, and the replica copy 30 days after the primary     |
| `drive.audit-usage`                        | Nightly                                                                                                                                                                                               |
| `drive.audit-objects`                      | Nightly, sampling the replica weekly                                                                                                                                                                  |
| `drive.repair-objects`                     | Nightly, with a replica: puts it in the place of a damaged primary copy                                                                                                                               |
| `drive.tier`                               | Nightly                                                                                                                                                                                               |
| `drive.clean-halves`                       | Weekly                                                                                                                                                                                                |
| `drive.orphan-sweep`                       | Weekly                                                                                                                                                                                                |

Account deletion writes every object of the workspace to `drive_object_deletions` inside the transaction that removes the rows, as the purge of a family folder does (`retireWorkspaceObjects`).

- The outbox is a table, not a queue message, so it needs nothing from the job library's transaction support.
- Each row carries the key, the replica state and the dates, so the sequence finishes after every other record of the object is gone.
- A failed transaction destroys nothing; a committed one cannot be forgotten.

## Native clients, sync, and file-system providers

Desktop apps on the operating systems' cloud-file frameworks (File Provider on macOS and iOS, Cloud Files on Windows), a FUSE mount on Linux, mobile apps and a CLI are all planned on top of the same store and API.

Nothing in them needs a different storage backend. The store holds opaque ciphertext that any client fetches by presigned URL, and every byte of protocol lives in the API and the crypto suite.

What they need from this design, and what it provides:

- **A change feed, not re-listing.**
    - `GET /api/drive/workspaces/:id/changes?since=<seq>&limit=` returns nodes with `change_seq` greater than the cursor in order, envelopes included, tombstones included, and the new cursor.
    - A node without a `change_seq`, a file whose first upload has not completed, is not in the feed and cannot leave a ghost when its upload is aborted.
    - A sync engine keeps one cursor per workspace and never walks the tree after the first sync.
    - A cursor older than the tombstone window forces a full listing.
    - Trash and move are one row in the feed. The client applies them to its local copy of the subtree the way the server derives effective state from ancestors.
    - Only purge fans out into one tombstone per descendant.
- **Placeholders and on-demand hydration.**
    - File-system providers show files before their bytes are local and fetch content when opened.
    - Chunk-aligned `Range` reads on the presigned URL, with the chunk index authenticated, mean a client can hydrate any 8 MiB of a file independently and cache chunks by `(versionId, index)`.
- **Whole-version writes.**
    - A save from a desktop app is an upload of a new version, with `current_version_id` as the precondition; the framework's own conflict path handles a 409.
    - Small edits to large files re-upload the file in the first release.
    - Content-defined chunking and per-chunk deduplication can be added as a later content suite without changing the tree.
- **Offline creation.** Node and version ids are client-generated, so a client can create folders and stage uploads offline and reconcile when back, with 409s resolved as conflict copies.
- **Stable identifiers.** Renames and moves never change a node id or a version's object key, which is what keeps a provider's local database consistent through them.
- **Portable cryptography.**
    - Every Drive primitive is libsodium: XChaCha20-Poly1305 with JSON associated data, random keys and nonces.
    - There is no Web Crypto in the Drive suite, so a Rust or Swift implementation is a direct transcription with test vectors from the web client.
    - The account-layer HKDF stays where it is; a native client reaches the workspace key through the same grant.
- **Sessions for native clients.**
    - The API today is bound to an `HttpOnly` cookie.
    - Native clients need the same session presented as a bearer token.
    - That is an auth-package change (a session issued to a device, sent in a header, revocable from Account settings) and a prerequisite for the first native client, not a Drive change.
- **Pagination.** Children listings and the change feed are cursor-paginated, so a folder with a hundred thousand entries is usable from a mount.
- **Backoff everywhere.**
    - Every retry, of a part, an API call, or a change-feed poll, uses exponential backoff with full jitter and honours `Retry-After`.
    - An idle sync client polls the feed no more than every 30 seconds, jittered.
    - A thousand mounts that all retry in lockstep after a blip are the outage that follows the blip.
- **Capabilities, not constants.** A native client reads limits and suites from `capabilities` at startup and sends its version on every request, as above.
- **Shares are extra roots.** Each live share is mounted as its own root with its own feed and cursor, and a revoked share unmounts on the 410.

FUSE and File Provider both want fast metadata and lazy content.

- The tree in Postgres with one round trip per folder and the change feed give the first.
- Ranged chunk reads give the second.

A CLI is the same client library without a window.

## Operations: lifecycle, tiering, and backups

The store is the only copy of every file, and the ciphertext cannot be regenerated from anything else. That makes the operational rules part of the design rather than a deployment detail.

### Cleanup has two layers

The worker is the first:

- `drive.expire-uploads` aborts multipart uploads past their expiry, 24 hours, or 60 for a batch's, up to 7 days for one sent in lots;
- `drive.finish-uploads` finishes the ones whose device is gone, or lets go of them;
- `drive.purge` removes trash and superseded versions past 30 days;
- `drive.delete-objects` drains the deletion queue with retries.

The bucket's own lifecycle configuration is the second, for the cases where the worker is down or the database and the store disagree: abort incomplete multipart uploads after 8 days, and nothing else.

No expiration rule ever deletes a completed object. Only the application does, through the queue, because the store cannot know what a row still references.

### Orphans are swept, slowly

`drive.orphan-sweep` runs nightly over a bounded number of pages of the bucket listing.

- It continues from a cursor it keeps in `drive_sweeps`, starting over once the listing is exhausted.
- It deletes objects that neither `drive_objects` nor an open row of `drive_object_deletions` names and that are older than 7 days.

Why both tables and the age bound:

- Both tables, because account deletion removes the object rows on purpose while the outbox may still be waiting for a replica that is down. A sweep that checked only the first would delete the only copy after a week.
- Not a row that is done: nothing is left to delete of its object. An upload that the store was still putting together when its account was deleted can arrive after that, and only the sweep finds it.
- The age bound protects an upload whose completion is in flight.
- It also protects a database restored from a backup: after a restore, the sweep is paused for the length of the backup window. So objects the restored database no longer knows about are not destroyed before someone decides whether they matter.

The replica is listed too, by the same rules and from a cursor of its own, but only counted. Versions of the worker before the deletion covered every copy could leave some there, of accounts deleted since. The event says how many objects and bytes under `leftAtReplica`, without a key or an account, and nothing is deleted. Beside them it says how many objects were `listed`, and how many of those that no row names were `tooYoung`, so that none left can be told from none seen. An object whose deletion is still owed counts as named: it goes with the outbox. A pass that takes several runs is the sum of theirs, up to the one that says `completed`.

The inverse check runs too. `drive.audit-objects` takes the `ready` and `missing` objects least recently confirmed (`audited_at`) nightly, and:

- confirms each exists with the recorded size;
- marks any miss `missing`, so the UI can say the file is unavailable rather than failing to decrypt;
- puts an object back to `ready` when a later pass finds it again.

### Storage tiers are a cost lever, not a product feature

Because content is opaque, moving an object between classes changes nothing for the client.

- `drive.tier` runs nightly and moves objects not read in 90 days to the provider's infrequent-access class where one exists, recording `storage_class`.
- A read moves it back on the next access.
- Only classes with immediate retrieval qualify. Archive tiers that need a restore request are excluded, since the download path assumes a presigned GET works now.
- Hetzner has one class today, so this job is a no-op there; on R2 it maps to Infrequent Access and on AWS to Standard-IA.
- Objects referenced only by superseded or trashed versions are the first candidates, since they are rarely read and already scheduled for purge.

### Backups

Database backups are already an operator duty; Drive adds the bucket.

- Replication is the application's, driven by the database.
- Bucket versioning at the store stays off wherever it can be turned off. Backblaze B2 always keeps versions.
    - A store that keeps them only hides what is deleted by name. So the worker lists the versions of the object's exact key and deletes each by its id, markers included, at the primary and at the replica. The outbox row is closed only then.
    - R2 and Garage answer that they don't know the listing; there the object is deleted by name. When a store that lists no versions says that it put a marker over the object, the deletion counts as failed: the bytes are still there. The worker remembers that of the bucket until it is started again, and deletes nothing more by name there, or every try would add a marker. It can't ask instead whether the object is hidden already: AWS says so in its answer to `HEAD`, Backblaze's documentation doesn't.
    - A deletion that a store refuses (a missing right, Object Lock) stays open, comes after all the others in the next run, and is counted for the operator.
    - What earlier versions of the worker only hid is found by the nightly sweep, which lists the markers under `ws/` and deletes what has been hidden for a week and no row names.
    - Evidence copies are still deleted by name, as Object Lock is advised there and refuses anything else until it ends.

The two are different things: file versions are rows in `file_versions`, and the store's versioning would only make deletes undoable, which the replica does instead.

- When an upload completes, `drive.replicate` copies the new object to the replica and sets `replicated_at`.
    - Objects are immutable, so a copy is never stale and a retry is harmless. The upload that made an object wrote it, and nothing writes it again. The tiering job rewrites an object in place, with the same bytes.
- Objects over 64 MiB have a job of their own, `drive.replicate-large`, so no small file waits for a large one.
- An object is copied in the parts it was uploaded in (8 MiB), four at once, so a copy holds about 32 MiB in memory.
- A copy that a deploy, a crash or an error cut off goes on from the parts the replica has.
    - The unfinished upload at the replica is the only record of how far it got. The worker lists it and its parts, and takes over those with the right number and size.
    - There is never a second upload beside it. One that can't be gone on from (a store that doesn't name parts by their MD5), or can't be finished (a store that won't replace a part, or won't put the parts together), is ended, and the next run begins anew. The job's event says which it was. One refused for its rights or a quota is kept: a new one would be refused as well.
    - A run lasts until nothing is left to copy, up to 23 hours, and ends at once when the worker is told to stop. After a crash another begins within about two minutes, once pg-boss misses the job's heartbeats.
    - The 30 minutes that Drive's jobs otherwise have never ended a copy: pg-boss only calls such a job failed, and the code in it runs on until it heeds the job's signal, as copies now do.
    - A replica whose credentials may not list uploads gets each object in one go, as before.
- `replicated_at` is set only once the whole object is known to be there:
    - the store checks each part against its MD5 as it arrives (`Content-MD5`);
    - R2, Garage and S3 name a multipart object by the MD5 of its parts' MD5s. So the parts the replica lists, those taken over included, are compared with the primary's own name for the object, without reading it again;
    - where the primary's name can't be made from those parts, the worker reads the object a second time and compares each part. A restart in the middle of that begins it again;
    - the object at the replica then has to have the primary's size.
- One worker at a time runs each of the two jobs, under a lock in the database.
- A finished copy is written down first and tidied up after. A worker that is told to stop still writes it down.
- Deletion goes through `drive_object_deletions`: the primary copy is deleted only once the row says the object is on the replica.
    - So an upload that is purged before replication caught up keeps its only copy until the replica has it.
    - The promised recovery copy always exists.
- The deletion covers the replica whether or not anybody wrote down that a copy is there, since a worker can be killed between the store's answer and the row.
    - Before the first byte of a copy goes out, the object's row says `copy_begun`, in one statement with the check that the copy is still owed. The transaction that retires the object takes it over into the outbox row.
    - With a replica configured, every deletion also deletes there, but for an upload that never became a file. Deleting what isn't there does no harm.
    - Without one the row is closed, as before. Should a replica be configured again, the rows whose object it had or may have are opened again (`reopenDeletions`), with what is left of their 30 days.
    - Rows that wait, for a copy or for the end of their 30 days, hold up no other: each step reads only the rows it can act on.
    - When the primary holds nothing to copy of a deleted object, or an object of another size than was stored, its deletion waits for no copy. The job's event says so, for the second with both sizes. For a file that is still there, both stay a failure.
- A version from before these columns neither reads nor writes them. This holds beside it during a deploy, and after going back to it:
    - A row it writes says nothing of a copy (null), which counts as "one may be there".
    - It closes the row of an object that was lost at the primary without asking the replica. This version opens the rows closed that way again.
    - Copies it makes or records are read as before. Rows that this version left open it finishes itself, or leaves.
- The replica copy is deleted 30 days after the primary.
    - That is the window for undoing a bad purge or a compromised token.
    - It is kept as a row rather than a lifecycle rule someone has to have configured.
- No key that an object has is ever deleted, whatever an outbox row says. The deletion lists leave such rows out, and each key is looked up again right before the store is asked. Ids could be used twice before `insertObject`; the migration removed the rows this left for a key that an object has, and gave those for another key an id of their own, so that no two things share one.
- Five failures in a row, each on another object, end a run of copies or deletions, so that the queue's own waiting applies. What failed goes to the end of the next run's list (`copy_failed_at`, `failed_at`).
- A request that is given up, because the store took too long or the worker is told to stop, is cut off as well. A store that got it all the same may still put an upload together after the lock is free: the parts were checked before, so that can only be the right copy, and a deleted file's deletion covers it.
- Without a configured replica the primary is deleted at once, and the worker has said so at start.
- `drive.audit-objects` samples the primary nightly and the replica weekly, and re-enqueues the copy for any miss on the replica.
    - A lost primary copy is brought back in the same way as a copy is made, and goes on after a restart too. When its file is deleted meanwhile, it is deleted again.
- **In content suite 4 the bytes are held to their writer's signature** wherever they are read for another reason. No stored file is ever read only to check it.
    - Each part that is copied, either way, is first compared with the list of hashes the signature is over. That takes the place of the comparison of names above, so one that is found whole at the replica and isn't written down is made anew. A part that doesn't fit is read once more, one part of an object in a run, as it may have been damaged on its way.
    - A primary copy that doesn't fit is marked (`damaged_at`), and so is one of another size, once the store said so twice in one run. From then on every job but one leaves it alone: it isn't copied, nor moved to another storage class, its deletion waits for no copy, and an operator sees it. A reader's app refuses the damaged part by itself.
    - `drive.repair-objects` puts the replica's copy in its place, nightly, unless that one is known not to be good (`copy_fits` is false). It asks also where no copy is written down, as a restored database doesn't know of the later ones. Each part is compared before it is sent, and the primary's is replaced whole and at once, as the last step. Right before it the row must still be as it was listed, and no report may hold the object. The mark goes in the same update as the rest, and only if the row is still the same. The audit, too, writes a miss or a recovery only then.
    - A replica copy that doesn't fit, or has another size, said twice in one run, is `copy_fits = false` and isn't read again. One that is gone is no copy any more. Where the store refuses to say, or gives no answer, nothing is noted.
    - `copy_fits` is a fact of its own: what a copy that compared every part found the replica's to be, null where none did.
    - A lost primary copy is brought back only where nothing is in its place and each part fits. If one doesn't, that is `copy_fits = false`, and the replica isn't asked for it again.
    - Evidence is copied as it is found, damaged or not, and marks the object if it is.
    - A list is lost when it is gone, or isn't the one that was signed. Such a file is never copied nor brought back, and its deletion waits for no copy. Readers are told that there is no list, and make it from the whole file. Only an operator puts one back, from a backup of the database. The events (`listsLost`) and the admin page count them. One of the right length that isn't the signed one only the events do, which name the first few (`lostLists`): the database can't tell it.
    - The copy of a deleted file is compared with the list alone, as the row with the root is gone. If it doesn't fit, its deletion waits for no copy.
    - Evidence copies (`reports.evidence`) are still made one part at a time, and begin anew when they are cut off.

This works the same on R2, B2, AWS and Garage and never lists a bucket.

- Provider-native replication exists only on AWS, where it requires versioning on both buckets, and on neither R2 nor B2 in the form we would need. So it is not a second code path.
- Replication lag is queue lag, and R2 charges nothing for the read.

The replica's credentials live only on the worker and are used by nothing but the copy and the delayed delete. So a token that can delete from the primary cannot reach the replica.

The database backup and the bucket replica are independent; consistency between them is the orphan and audit jobs' job, in that order:

1. restore the database;
2. pause the sweep;
3. run the audit to list objects that are missing;
4. recover those objects from the replica.

### Encryption at the store

The store sees ciphertext only. Server-side encryption is still turned on at the bucket where offered, so a disk or snapshot leak at the provider is protected by a second key held by the provider.

The replica is encrypted the same way.

### What the operator can see

- A bucket listing shows workspace ids, object ids, sizes and timestamps.
- Access logs at the store show which client addresses fetched which object ids.
- Neither reveals names or content.
- The database does reveal the shape of the tree: parent ids, kinds, sizes, counts and timestamps, and which nodes changed together.
- The share rows show who shares with whom, which links exist and when they were used.
- Hiding structure would mean the client storing the tree as one encrypted document, which is a different design.
    - This one hides what things are called and what they contain, not how many there are or how they nest.
    - The self-hosting guide will say so alongside the retention of those logs.

## Client

The Drive page is a folder view with breadcrumbs, an upload button and drop target, a per-transfer progress list that persists across navigation, and the trash.

- Uploads run in the crypto worker from a `File` handle streamed in 8 MiB reads; the main thread only forwards progress.
- A closed tab leaves the journal behind, and the next visit offers to resume or discard.
- All names, sizes and dates render from decrypted metadata; the server's timestamps fill in where metadata has none.
- Known issue, Safari: a drop made right after a cancelled drag can land on nothing.
    - WebKit never sends the cancelled drag's last `dragleave`, then hands it to the next drag.
    - pragmatic-drag-and-drop's Safari enter/leave counter takes it for the pointer leaving the window and forgets the target.
    - The next `dragover` finds the target again, and a held pointer fires one every few hundred milliseconds. So only a drop made within moments of arriving misses.
    - That reproduces under automation (`e2e/helpers.ts` `dragOnto` waits for the drag card instead); it has not been seen by hand.
    - The count lives inside the library, so the app cannot clear it on `dragend`. The fix belongs upstream.

## What the prototype taught

The earlier prototype worked, and its tree idea, per-node keys wrapped by the parent, is kept.

Its defects are each answered above, and they are the tests to write first:

| The prototype                                                                           | Here                                                                                                                      |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| The root folder key was the master key itself.                                          | The root folder key is random and wrapped under the workspace key; the account root wraps only the grant.                 |
| Envelopes had no context; a node's bundles could be swapped or replayed.                | Every envelope binds workspace, node, and parent or version into its associated data.                                     |
| Moves never updated descendant paths and allowed cycles.                                | There are no descendant paths to update; the cycle check walks the destination's ancestors under the workspace lock.      |
| Metadata updates were unauthenticated by node id.                                       | Every route is session-bound, Origin-checked, and scoped to the caller's workspaces.                                      |
| Client-declared sizes were trusted at commit; a size check existed but never ran.       | Reservation on begin, the store's own size on complete, and `used_bytes` written only there.                              |
| Quota was a read-then-write check, so concurrent uploads overshot.                      | `reserved_bytes` is added in the begin transaction and visible to the next check.                                         |
| Cancel updated a status and never aborted the multipart upload; parts accrued silently. | Abort and expiry both call the store's abort; the worker sweeps anything past its expiry.                                 |
| Every folder listing minted a 24-hour download URL for every file.                      | A URL is minted per download request, valid for an hour.                                                                  |
| 64 KiB secretstream chunks, sequential only: no ranged reads, no resume.                | 8 MiB independently authenticated chunks: ranged reads and resumed uploads by arithmetic.                                 |
| Encryption ran on the main thread despite a worker being present.                       | Encryption and keys stay in the crypto worker; the page forwards bytes and progress.                                      |
| Trash was a status with no restore or purge; sharing was a boolean flag.                | Trash, restore and purge are specified; sharing is designed with sealed grants, roles and key rotation, and built second. |

## Limits and invariants

- A node's key envelope is bound to its parent, so an envelope from another position cannot be substituted.
- A metadata envelope is bound to its node and version, so an old name cannot be presented under a new version number.
- The server can still roll a node back wholesale, old envelope and old version together.
    - A client that remembers the last version it saw notices the number going backwards; a fresh client cannot.
    - Freshness beyond that needs something signed and is not claimed here.
- The root cannot be moved, renamed away, trashed or purged; a workspace has exactly one.
- No node can be moved into its own subtree, into a trashed folder, or into another workspace, and the check runs under the workspace lock that every tree write takes.
- No request costs more than a fixed number of rows:
    - depth is at most 64 by the height check on creates and moves;
    - the ancestor walk stops at 128;
    - a batch trash or restore names at most 200 nodes;
    - listings and the change feed are paginated;
    - purge and empty-trash are the only server-side subtree operations, fanned out by the worker.
- The server accepts only the suites and protocol versions it advertises in `capabilities`, and refuses clients below the configured minimum version.
- `used_bytes` changes only in the complete, attach, copy, purge and version-discard transactions.
    - Every one that adds to it checked the allowance first, at begin or in the same transaction.
- `reserved_bytes` changes only in begin, complete, attach, abort and expiry.
- Neither is ever set from a client-supplied number.
- A version is `ready` only after the store confirmed its size.
- An upload is completed or aborted, never both: `completing` is a persisted state that abort and expiry refuse to touch.
- A current version is never purged, whatever its `superseded_at` says.
- A file has at most two versions, current and the one it displaced.
- A node without a `change_seq` is invisible: not listed, not in the feed, deletable without a tombstone.
- No plaintext is ever encrypted under a key and nonce that already produced a ciphertext for different bytes; a resumed upload proves the source unchanged or starts over.
- Over-quota blocks upload begin and copy, and nothing else; a move within one pool that adds no bytes is not blocked.
- Every object key in the store corresponds to a `drive_objects` row, or to an open `drive_object_deletions` row, and the orphan sweep deletes no key that either names.
- An object id is used once, for good. An upload that begins under one that `drive_object_deletions` names, done or not, is refused as one under a taken id (`insertObject`): what is deleted at the stores by that id would be the new file's bytes.
- That is the whole rule for who may delete what:
    - a published object's primary copy goes only after the replica holds it, or at once when no replica is configured;
    - its replica copy goes 30 days after that;
    - an object that was never published has no replica and is deleted at once;
    - the sweep deletes only keys that neither table names and that are older than 7 days.
- The store accepts a part only at the length the server signed for it.
- Authorization for every request is the walk: membership of the workspace, else the nearest live share in the ancestor chain, else 404.
- A revoked share is refused on the next request; URLs it already obtained expire within 15 minutes.
- Every write that wraps a key states the epoch it wrapped under and is refused if that epoch has moved.
- An envelope the server stores is always one a current key can open, or sits beside one that can while a rotation finishes.
- Epochs come from one counter per workspace, so a rotation's target exceeds every epoch in it.
- A version's envelope names its object and carries the plaintext size and the thumbnail length; the server stores neither, and infers a file's kind from nothing.
- No object can be served in another object's place, and the thumbnail opens only under a key derived for that role.
- The server accepts uploads in content suite 3 only and reads suites 1 and 2 forever.
- The envelope's length follows the object's suite, and a copy keeps the source's suite.
- Every write that sets a metadata or content-key envelope carries the writer's signature.
    - It is verified against the writer's current signing key inside the writing transaction.
    - One that does not verify is refused with 400 and changes nothing.
- A rotation is finished only when every node in its subtree has its own epoch and its parent-key epoch at or above the target, the root judged by its own epoch and its outside parent's current key.
    - Creates and moves within or into the subtree are allowed and are visited, not skipped.
    - Nothing leaves the subtree until the rotation finishes, and a node still carrying a previous envelope does not move at all.
    - Every rotation row carries the node's `change_seq` as its precondition.
- A same-node attach requires the version precondition begin recorded; a sibling attach never overwrites anything.
- Trash never blocks a completion; purge aborts it.
- Decrypted bytes for a preview live in memory and blob URLs only.
- Every write states the version it saw and is refused with 409 if that is stale.
- `change_seq` is strictly increasing per workspace, and a tombstone outlives its node by 90 days.

## Decisions

1. **Hosted store**: Cloudflare R2 with the EU jurisdiction restriction as the primary; Backblaze B2 in the EU as the replica.
2. **Retention**: 30 days for trash and for a file's superseded version, both counting against quota. A person can empty the trash, delete one item forever, or discard a file's previous version and get the space back at once, the way an operating system works. In a family folder that is for managers, and for others only what is theirs alone.
3. **Per-file limit**: 32 GiB by default, `DRIVE_MAX_FILE_BYTES` to change it.
4. **Download path**: presigned URLs with ranged reads and streaming decryption; a blob only as a last resort.
5. **Versions**: a new version on every upload; a file keeps the current version and the one it displaced, nothing older. History and encrypted patches are later content suites.
6. **Copies count against quota once per copy** although the bytes are stored once. Making them free later is one line in the copy transaction and a sentence on the pricing page.
7. **Sharing** is designed above and built second; **previews** are in the first release.

### Sealed copies

Info offers a sealed copy of any item. It is a zip holding:

- `manifest.json`;
- every record under the item as the server stores it: ids, epochs, key and metadata envelopes, the current version's content key envelope, suite, chunking, nonce and sizes;
- `objects/<objectId>`, the ciphertext of every ready file, fetched through the same short-lived URLs a download uses.

Nothing in it is decrypted and no key is included, so it is as opaque as the store itself. Paired with the key file from the same dialog, it can be read without HushOS.

Records are listed parents first. So a reader can open each key envelope under its parent's key of the named epoch, the top one under the workspace key.
