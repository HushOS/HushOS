# One identity upgrade: larger keys, signed bytes, large files

Status: proposed 2026-12-22, for the owner. Nothing here is built, apart from a prototype of section 2 on a branch that never merges. Read against main at `0e23a1387`, with the item freeze work (#679) and links that let people edit (#686) as they stood that day.

Settled before this note: ML-KEM-1024 and ML-DSA-87, file and folder signatures that are hybrid and cover the stored bytes, one upgrade for all apps, and people who compared their twelve words don't do it again. Sign-in (OPAQUE) is not part of it.

## In short

- **"Verified" carries over, with nobody comparing words.** Tested, against an honest server and twelve lies by a dishonest one (section 2).
- **An app that isn't updated must be stopped first.** Today's app reads the larger keys as "Maya's account changed", a false alarm. So the server has to refuse old apps before the first person upgrades (section 8).
- **ML-DSA-87 inside every file row is out of the question:** 201 MB to list 20,000 files, against 15 MB today. Fetched only when it is needed, it costs a listing next to nothing, and then 87 is better than 65 there too (section 4).
- **File size:** keep the sealed chunk at 8 MiB and let the _part_ grow, not the chunk. Memory stays as it is and the limit becomes the store's: 4.9 TiB on R2 (section 6).
- **The hosted limit should not go from 32 to 78 GiB today.** The format allows it. The 24-hour upload window, the replica job and the phones don't (section 6).
- **The weakest part** is section 5, the list of hashes and who has it when. It is the most new code, on every client, and a mistake there means files that don't open.

## 1. The identity, version 3

|           | Version 2          | Version 3           | Public        | Secret, as kept | On the wire                |
| --------- | ------------------ | ------------------- | ------------- | --------------- | -------------------------- |
| Exchange  | X25519, ML-KEM-768 | X25519, ML-KEM-1024 | 1,184 → 1,568 | 64-byte seed    | ciphertext 1,088 → 1,568   |
| Signature | Ed25519, ML-DSA-65 | Ed25519, ML-DSA-87  | 1,952 → 2,592 | 32-byte seed    | with Ed25519 3,373 → 4,691 |

The lattice sizes are those of FIPS 203 table 3 and FIPS 204 table 2, and the web's library gave the same numbers when run. The Rust one is still to be checked against them. NIST has listed small corrections to FIPS 204 for a later revision; read the list before building.

- **The Ed25519 key stays.** It signed every file there is. Replacing it would put "an earlier key" behind all of them.
- **X25519, ML-KEM and ML-DSA are new**, and the key version goes up by one. X25519 must be among them. A client tells a followed change from a swapped key by "new X25519, higher key version"; an upgrade that kept it would read as tampering, and a later key replacement would find the wrong link first and fail.
- **The old identity goes to the history**, as in any key replacement, so what was sealed to it still opens.
- **The keys statement goes to version 2** and names the parameter sets, so a version can't be passed off as the other.
- **A new context string**, `hushos/identity/v3`, for signatures by the new key.
- **The twelve words' formula and the pin's form don't change.** They hold digests, so larger keys add nothing to the 64 KiB settings document.

Sizes come from the tables in `primitives/sizes.ts` and `sizes.rs`: a new suite is a new row in each.

| Sealed or signed                     | Now     | Then    |
| ------------------------------------ | ------- | ------- |
| Share (suite 5), family folder grant | 4,565 B | 6,363 B |
| Family key, sealed to a member       | 4,597 B | 6,395 B |
| Consent to a key replacement         | 6,746 B | 9,382 B |
| Report key (suite 3)                 | 1,224 B | 1,704 B |
| The upgrade link (section 2)         | -       | 8,000 B |

"Shared with me" at its cap of 1,000 items grows by about 2.4 MB of JSON. It carries 6 MB of seals already. If that matters, the seal of an item not yet opened can be fetched when it is needed; this design doesn't depend on it.

## 2. Why "Verified" carries over

### The link

The old identity signs one statement naming the new keys:

```
["hushos/identity/upgrade", 1, userId, oldKeyVersion, newKeyVersion, ed25519,
 oldX25519, oldMlDsa65, newX25519, newMlDsa87, sha256(newMlKem1024)]
```

It carries three signatures: Ed25519, the old ML-DSA-65, and the new ML-DSA-87. The Ed25519 key is named once, because it is the same before and after. The last signature proves that whoever made the new key took part, and doubles as the consent a family's member list asks for.

### On paper

1. Comparing the words, Sam's device recorded Maya's Ed25519 key and the digest of her ML-DSA-65 key.
2. A link that holds under both was made by someone with both secret keys. That is Maya's device, unless both schemes are broken or her keys were stolen.
3. The link names every new key, all of them. Sam's device compares them with the ones served, and refuses if one differs.
4. So Sam's device ends up with the keys Maya's device made. That is what comparing the new words would have told him.

This is no weaker than any key replacement people follow today. It isn't stronger either: someone who stole Maya's old keys can sign a link too, exactly as now.

### In a test

The prototype (`proto/identity-v3-carry-over`, 20 tests) uses the real crypto worker, settings document and guard, and a made-up server. Only five places in today's code needed to learn the larger keys. The comparing, the pins, the guard and the settings were left as they are.

| Server             | What happened                                                                                                                                                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Honest             | Verified stays Verified. Someone never checked stays that. Files signed before still read as hers. A key replacement before the upgrade, and one after it, are followed in one go. Both people see the same new words.                                                        |
| Lying, twelve ways | No link; its own keys beside the real link; one lattice key swapped; a forgery with only Ed25519 broken, or only ML-DSA; a link for another account; a raised key version; a link renamed or added after hers. No contact moved, and nothing was sealed to the server's keys. |
| Going back         | The old keys, served after the upgrade was followed, are refused.                                                                                                                                                                                                             |
| Saying nothing     | A server that hides the upgrade leaves the old, checked keys in use. Nothing is lost but the larger keys.                                                                                                                                                                     |

Taking out any one of the five checks (either old signature, the new one, the account id, the comparison with the served keys) made its test fail.

### What must change with it

Today's rules would still bother people, and three things have to be fixed in the same release:

- **Follow an upgrade silently.** Today any key replacement waits for the person to act, and their shares pause until then. That is right for new keys after a stolen phone. It is wrong for this. A valid upgrade link is followed on sight.
- **Don't say she replaced her keys.** Contacts would say so today, for everyone, in one week.
- **Serve the link beside the identity.** Asking for it separately tells the server whom a device has pinned.

And one that needs care: **the words themselves change**, since they stand for all the keys. Two people comparing in the middle of it must first both follow, or the words differ and look like an attack. The compare screen follows the link before it shows words, on both ends, and says "Maya's app has to finish updating" when only one side has.

The test to keep in the real build is the prototype's, in Rust and TypeScript over one fixture file.

## 3. Shares, families, reports, links

- **Shares, suite 5:** suite 4's construction with the larger keys. It is written only to someone with a version 3 identity. To someone still on version 2 the device goes on writing suite 4, and the ledger's pass seals it again once they upgrade. The server refuses suite 4 to a version 3 person, so an app can't fall back by mistake.
- **What a lying server can do** is say "she hasn't upgraded". Then a share is sealed with ML-KEM-768, as today. A device that has seen version 3 refuses version 2 (the rollback marks hold both numbers).
- **Families:** the family key goes to the larger sizes with an ordinary family key replacement, once every manager is on version 3. A person's upgrade changes their entry in the member list and needs their seals made again, by a manager's device. Until one comes online, that member goes on opening everything with their old, kept keys. The family's words come from its first key and don't change.
- **Member lists** hold digests, so each grows by its signatures only (about 2.6 KB a version). The cap of 10,000 entries stands.
- **Children:** child accounts aren't built. Their guardian seals are written in the new sizes from the start.
- **Reports:** suite 3, with a new operator key. An operator reading a report can then check that the bytes are the ones the writer signed.
- **Links:** view links don't change. Edit links are in section 7.

## 4. File and folder signatures

### What each form would cost

Measured on this Mac (M3 Pro) with rows shaped like `NodeView`, random keys, and Brotli as a proxy would send them. Lattice signatures don't compress.

| Each row carries                            | JSON a row | 1,000 files | 20,000 files |
| ------------------------------------------- | ---------- | ----------- | ------------ |
| Today: Ed25519                              | 1.9 KB     | 0.7 MB      | 15 MB        |
| Hybrid with 65, both records                | 10.7 KB    | 7.4 MB      | 148 MB       |
| Hybrid with 87, both records                | 14.2 KB    | 10 MB       | 201 MB       |
| Ed25519 and the bytes' hash, 87 when needed | 2.1 KB     | 0.9 MB      | 17 MB        |

| In Postgres 18, 20,000 rows, table and index | Each    | A million files, one signature each |
| -------------------------------------------- | ------- | ----------------------------------- |
| Ed25519                                      | 160 B   | 0.2 GB                              |
| Hybrid with 65                               | 4,255 B | 4.3 GB                              |
| Hybrid with 87                               | 5,641 B | 5.6 GB                              |

| Time, one signature             | Sign, median | Check      |
| ------------------------------- | ------------ | ---------- |
| Web (`@noble/post-quantum`), 65 | 13 ms        | 2.3 ms     |
| Web, 87                         | 19-29 ms     | 3.5-4.7 ms |
| Rust core, 65                   | 0.6 ms       | 0.11 ms    |
| Rust core, 87                   | 0.9 ms       | 0.19 ms    |

The Mac was very busy (load 50 to 130), so these are upper bounds; the check times are close to the fastest seen. **No phone was measured.** Even ten times slower than here, a check in the Rust core is 2 ms.

**So 87 in the rows hurts, and so does 65.** The way out isn't the smaller key. It is not sending the signature until something needs it.

### The form

- **Ed25519 stays in the row**, over each record on its own, as today.
- **The lattice half is one signature over up to 256 records** written together: their digests go in a hash tree, the root is signed with ML-DSA-87, and each record keeps its path (at most 256 bytes). A new file's name and contents share one signature. A key change of 200 records makes one, not 200.
- **It lives in its own table** and is asked for by record, up to 64 at a time.

When a device checks it:

| When                              | What is checked                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A row is listed                   | The Ed25519 half, as today                                                                            |
| A row is on screen                | The lattice half, fetched in the background. Remembered by the statement and keys it was checked with |
| A file is opened, saved or copied | Both halves, before anything is shown                                                                 |
| The half is missing or withheld   | "Couldn't check". Never taken as fine                                                                 |
| It is there and wrong             | "Unverified"                                                                                          |

**The cost of this:** until the second row has happened, a list shows a name on Ed25519 alone. That is what it does today, and it matters only to someone who can break Ed25519. A fake name could stand for a moment.

**Why 87 and not 65 here.** With the signature out of the rows the listing is the same for both. What is left is 1.4 GB per million files and a millisecond or two. Against that, 65 for files would mean every person having two ML-DSA keys, both in the words, the links and the member lists. One key is simpler and safer.

### What is signed

```
metadata: ["hushos/drive/sig/metadata", 2, form, writer, workspaceId, nodeId, kind,
           metadataVersion, sha256(metadataEnvelope)]
version:  ["hushos/drive/sig/version", 2, form, writer, workspaceId, nodeId, versionId,
           objectId, contentSuite, sha256(contentKeyEnvelope), bytes]
```

- **`writer`** is `["account", userId, keyVersion]` or `["link", linkId, generation]` (section 7).
- **`form`** is one of today's: `written`, `saved`, `resealed`, or `rekeyed`, which also names the origin.
- **`bytes`** is `["sha256", contentRoot]`, or `["unread"]` for a file from before this. `unread` is refused on suite 4, so nobody can make a new file whose bytes aren't covered.
- **Version 2 says hybrid.** A record with version 2 and one half is not valid. An app can't be talked into the older form: once a record is version 2, or its file is suite 4, version 1 is refused for it.

### Key changes, and what doesn't open (#679)

- **In a key change** the bytes don't change, so the same `contentRoot` is carried and compared. The writer's record stays as its origin, with its own lattice half, and the re-keying device signs a `rekeyed` statement that names it. It needs to check only the origin's Ed25519 half: a reader can still check the other, since it was kept.
- **A carried part** (`metadata_unopened`, `file_versions.unopened`) stays byte for byte with its writer, signature and origin, as #679 has it. So a version 1 signature can stay for good on something that opens for nobody. The server must go on taking that.
- **A frozen item** takes no writes, so the pass below skips it. When it gets new keys it is signed like anything else.
- **`prev_metadata_*` and `drive_kept_names`** each need the new columns too, or putting a name back would put back half a signature. This is the likeliest place to miss.
- **`wait`**, #679's answer to a newer format, is what an app says when it meets suite 4 and doesn't know it. That is right: it never freezes one.

### Files from before

- **Whoever wrote a record signs it again**, on their own device, in the background: check the old signature, sign the new statement with `["unread"]`. In batches of 200. 20,000 files take 200 signatures.
- **Nobody signs someone else's as their own.** For a member who left, a manager's device signs a `rekeyed` statement over the kept record.
- **This does not raise the change number.** Raising it would send every device of every member the whole tree again. The Lean proofs know a row by its parent, kind, order, trash state and key epoch; signatures aren't in there and stay out. The price is that a device keeps the old signature until it next reads the row. That is harmless while version 1 still counts, and the cutoff release does one full listing.
- **Old bytes stay unhashed.** Hashing them means every device downloading everything. They are what they are today: nobody without the file's key can alter them, and someone with it, helped by the server, could. The security page has to say "files added since" a date, not "every file".

## 5. Signing the stored bytes

### The hash

Suite 4 is suite 3 with a list at the end of the object, and a short list of that list:

```
object = chunk_0 … chunk_(n-1) | thumbnail | list | groups
list   = sha256(chunk_0) … sha256(chunk_(n-1))          32 bytes each, over the sealed bytes
groups = sha256 of each 1,024 entries of the list       32 bytes each
contentRoot = sha256(["hushos/drive/content-root", 1, objectId, chunkBytes, n, objectBytes, sha256(groups)])
```

- **To read any part** a device fetches the groups and one stretch of the list (at most 32 KiB), checks them against the signed root, then checks each chunk before opening it. A file of one chunk (up to 8 MiB) skips the list: its one hash is computed from the chunk itself.
- **Size:** 32 GiB has a list of 128 KiB. A terabyte has 4 MiB, of which a reader needs 4 KiB and one stretch.
- **The thumbnail's hash goes in the sealed envelope**, beside the file's size. The device opens that anyway. If it were in the open, the server would learn which files have a thumbnail, which the padding hides today.
- **The version envelope grows** from 84 to 120 bytes: the thumbnail's hash, and the chunk size (section 6).
- **The hash covers the sealed bytes**, so it says nothing about the contents, and anyone who only holds the sealed file can check it.

### When it is checked, and what the screen says

| Action                              | What is checked before it is shown                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Photo, document                     | All of it                                                                                                                               |
| Video, sound, a large PDF           | Each piece before it plays. The person who wrote it signed that piece, so nothing is shown first and doubted later                      |
| Download                            | Each chunk before it is written to disk. The number of chunks and the size are signed, so a cut file is an error and never a short file |
| Range read by the Mac's file system | The chunks it touches                                                                                                                   |
| A chunk that doesn't match          | It stops: "This part of the file doesn't match what Maya saved." Try again fetches it once more. Nothing of that chunk is shown         |

So a preview never has to say "not checked yet". The reason for hashing chunks and not the file is exactly this.

**The cost:** one more request, of at most 33 KiB, when a file over 8 MiB is opened. In a browser 8 MiB hashes in about 5 ms. The Rust core took 30 ms (278 MB/s) on this Mac, without the processor's SHA instructions. On a phone that would be felt on a fast connection, so they are switched on and measured on a phone before anything is written.

### Uploads

- **The signature moves from the start to the end.** Today the version is signed when the upload begins, before a byte is read. The hash isn't known until the last chunk is sealed. So `complete` carries the signature, and an upload without one is never published, also not by the hourly job.
- **The phones** seal before they send, so they can sign then, and a background upload still finishes with the phone locked. That needs the iPhone to save the signature with the parts. Android seals as it sends and signs at the end, while the app is running, as now.
- **The browser** signs at the end. If HushOS was locked meanwhile, the file waits, sent, for the next unlock: "Unlock to finish 3 uploads." New, and unavoidable.
- **The server checks the end of the object before it publishes:** it reads the list and the last chunk back from the store and refuses if they don't give the signed root. It needs no key for that. It is there to catch our own mistakes, not to be trusted.
- **Resuming:** the record of an upload keeps each chunk's hash. A resumed chunk is sealed again and must give the same hash, or the file has changed and the upload starts over. That record is rewritten for each part today. With 131,000 hashes that is megabytes each time, so they become rows of their own.
- **An upload begun before the switch** finishes in suite 3, with version 1. The server takes it until it expires.
- **Copies and saved copies** are sealed again under a new object id, so they get their own hash. The copier's device checks the original's first.

### What it does and doesn't stop

It stops someone who has the file's key but didn't write it, with the server's help, from changing the contents under the writer's name: a viewer, a former member, whoever holds a link. Today the signature covers the key and not the bytes. It doesn't stop the server from serving an older signed version, or none.

## 6. Files of any size

### Why there is a limit, and the better way past it

A store takes an object in at most 10,000 parts (R2, S3), and today a part _is_ a sealed chunk of 8 MiB. So: just under 80 GiB.

The question was whether the chunk can grow with the file. It can, but it is the wrong thing to grow. **A chunk has to be in memory whole before one byte of it may be shown.** A terabyte needs 128 MiB chunks. Four at a time is 512 MiB in a browser tab, and more while sealing, and jumping to a new place in a video would fetch 128 MiB.

**So the chunk stays at 8 MiB and a part holds more of them:** 1, 2, 4 and so on up to 128, the smallest number that fits.

| File                  | A part  | Parts | Chunk in memory if the part grows | If the chunk grew instead |
| --------------------- | ------- | ----- | --------------------------------- | ------------------------- |
| Up to 78 GiB          | 8 MiB   | 9,984 | 8 MiB                             | 8 MiB                     |
| 100 GiB               | 16 MiB  | 6,400 | 8 MiB                             | 16 MiB                    |
| 500 GiB               | 64 MiB  | 8,000 | 8 MiB                             | 64 MiB                    |
| 1 TiB                 | 128 MiB | 8,192 | 8 MiB                             | 128 MiB                   |
| 4.9 TiB, R2's largest | 1 GiB   | 5,056 | 8 MiB                             | 1 GiB                     |

- **Nothing changes for a file under 78 GiB:** one chunk is one part.
- **Reading isn't affected at all.** A reader asks for chunks by place and never knows what the parts were.
- **The part's size needs no protection.** It is only how the bytes travelled.
- **The chunk's size does,** and suite 4 records it: in the sealed envelope, in every chunk's own authentication, and in the signed root. The only value any app takes is 8 MiB. If a later app has a reason for another, the format has room and old apps refuse it cleanly.
- **What it costs:** a part that fails is sent again whole, up to 1 GiB. Parts in the air are limited by bytes and not by number: four of 8 MiB as now, one of 1 GiB. A phone already keeps a part in a file. A browser has to build the larger part as a Blob, which browsers may keep on disk; that must be measured before a browser may send files over 78 GiB.

### The stores' limits, from their own documentation

| Store  | Largest object     | Parts                                             | Also                                                                                                                                                              |
| ------ | ------------------ | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R2     | 4.995 TiB in parts | 10,000, of 5 MiB to 5 GiB, equal but for the last | An unfinished upload is dropped after 7 days unless the bucket says otherwise                                                                                     |
| S3     | 48.8 TiB           | 10,000, of 5 MiB to 5 GiB                         |                                                                                                                                                                   |
| Garage | None stated        | None stated                                       | Slows with the square of the number of blocks, and "uploads eventually stalling". Raise `block_size`, and keep a part a whole number of blocks. Test, don't trust |

[R2 limits](https://developers.cloudflare.com/r2/platform/limits/), [R2 uploads](https://developers.cloudflare.com/r2/objects/upload-objects/), [S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html), [Garage](https://garagehq.deuxfleurs.fr/documentation/reference-manual/known-issues/).

Sealed parts are 16 bytes a chunk longer than a whole number of MiB, so on Garage every part ends in a small extra block. That is so today.

### What has to change besides the format

| What                          | Today                                                                                                     | Then                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| The upload window             | 24 hours from the start, whatever arrives                                                                 | 24 hours from the last part, 7 days at most (R2's own limit)               |
| The server's size check       | At most 10,000 chunks, and the padded size                                                                | At most 10,000 parts, the padded size, and the exact length of the list    |
| `DRIVE_MAX_FILE_BYTES`        | 32 GiB by default, 80 at most                                                                             | The store's largest by default. The person's space is the limit            |
| Padding                       | A large file is rounded up by 1.6% at most, which counts as space                                         | The same. Above 4 TiB the steps are 64 GiB, so R2's real limit is 4.94 TiB |
| The replica and evidence jobs | One object at a time in 64 MiB parts, 30 minutes for the whole job, and a file starts over if it runs out | Parts that grow, and a copy that goes on where it stopped                  |
| iPhone                        | Seals the whole file to disk before sending, and hands iOS every part at once                             | A few parts at a time                                                      |
| Android                       | One chunk at a time in memory; starts over if the app is stopped                                          | Goes on where it stopped, before it may send files over 32 GiB             |

A terabyte in 24 hours needs 102 Mbit/s without a pause, so the window is the first real limit most people would meet.

### Downloading more than a browser can hold

Memory isn't the limit. Chrome, Safari and Firefox get the file through HushOS's service worker, chunk by chunk, straight to disk, and the page waits for each to be written. Only where that is off (some private windows) and the browser can't save a file directly does it fall back to memory, and there it stops at 256 MiB and says so.

The real limits in a browser are the disk, and that **the tab has to stay open: a dropped chunk is fetched again, but a download whose tab closes starts from the beginning.** At 100 Mbit/s a terabyte takes a day. For files that size people should use the Mac app, and the web should say so before it starts, not after ten hours. This is from reading the code; I have not downloaded a file of that size.

### May the hosted limit go from 32 to 78 GiB today, with no code change?

**No.** Nothing in the format stops it: the same suite, the same chunks, under 10,000 parts. What is around it does:

1. **24 hours, fixed.** 78 GiB needs 7.8 Mbit/s all day. Someone with 5 Mbit/s up loses the whole upload at the end of it. (32 GiB needs 3.2.)
2. **The replica job.** 78 GiB in 30 minutes needs about 47 MB/s, each way, on its own. If it can't, the job is given up and the file starts over. It copies the oldest first, so newer files then have no second copy while it tries. (Read in the code, not run.) Whether hosted runs a replica I haven't looked at.
3. **iPhones** need as much free space again as the file, and hand iOS 9,984 uploads at once.
4. **The wording.** A file between 78 and 80 GiB passes the size check and fails as "Invalid chunk count". If the limit is ever raised on this format, 77 GiB is the number that never says that.

To raise it before suite 4 I would first fix 1 and 2, both small server changes, then test: a 77 GiB upload from a browser at 10 Mbit/s with one reload; the replica copy of it; its download in Chrome, Safari and Firefox, compared byte for byte; the same from an iPhone with little free space. Then 64 GiB, for a round number with room.

## 7. A link as the writer (#686)

The field is there: `writer` is inside what is signed, and its first element says what kind of writer it is.

- **A closed list of kinds**, in one fixture file both twins read: `account`, `link`. A later one (a device, an importing service) is added there.
- **A kind an app doesn't know is never tried as a person.** The app checks no keys and names nobody: "Update HushOS to see who changed this." It doesn't guess from the row's other columns.
- **The kind chooses the keys and the context string**: a link signs under `hushos/drive/link-writer/v1`. So a link's signature can't hold as a person's even if the server calls the row a person's and even if the keys were the same.
- **The server refuses a record whose signed writer isn't the one asking,** and stores the kind in its own column. The account column stays empty for a link.

Where it fits as #686 has it: the writing key from the whole address and the password, generations, the maker's vouching statement, the server's checks. The link's key pair is Ed25519 and ML-DSA-87.

Where it clashes, and what I propose:

| #686                                                                                                   | Here                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Its own domains, `…/metadata-link` and `…/version-link`, and also the `["link", …]` field              | Only the field. One statement form for all writers; the context string does the separating. Two ways to say one thing can disagree                                                                                                                                       |
| A key change signs a link's record again as "saved", and needs an exception so a manager can't launder | Not needed. The record stays as the origin with its link as writer, and the `rekeyed` statement names it. In families that path exists, and it loses nothing. The re-keying device checks both halves of a link's signature then, because later the generation has ended |
| Personal drives don't write `rekeyed` records today                                                    | They must before edit links ship. The columns are there; the scope rule (`rekeyedFor`) is widened in the release that raises the floor                                                                                                                                   |
| "Can add files" doesn't wait for this                                                                  | Right, but its sealed box should have a place for `contentRoot` from the first day. The maker's device signs a file it hasn't read; with the hash in the box, the server can't swap the bytes in between                                                                 |
| Its write ticket lasts 30 minutes                                                                      | An upload is now signed at the end, so the page must renew the ticket while it sends                                                                                                                                                                                     |

A visitor on a link checks the bytes against the hash list but is not told who wrote them, as today: they have nothing to check a person against.

## 8. The change-over

### An app that isn't updated

Run against main as it is, with the larger keys served:

- Sharing with Maya, or opening what she shared: "Maya's account changed." **A false alarm of the worst kind.**
- Continue, and They match, both fail: "Maya needs to sign in to HushOS once more". She has.
- Nothing is lost or sealed wrongly: her pin stays, and nothing goes out.
- Maya's own old phone can't open her identity at all: "Your keys could not be upgraded. Try again." This is from reading the code, on the web's side. The Rust core refuses the lengths the same way; I haven't run it.

So **the server must refuse old apps before the first version 3 identity exists**, for everyone and not just for those who upgraded: Sam's old app is the one that raises the alarm about Maya.

`DRIVE_CLIENT_MINIMUMS` does that for Drive (426, "Update…"). It isn't enough:

- **The sign-in and contacts routes don't check it.** They must, or an old app asks for Maya's keys there.
- **It is a setting.** A self-hosted server that updates and doesn't set it would have it off. The lowest version that knows version 3 has to be in the code.
- **A phone that can't update** (Android 10, once it is dropped) is out of HushOS for good. Those people have the web. They should be told in the app, by name of the version, while it still works, and not on the day.

### Order

1. **Every app reads everything new, and writes nothing.** Version 3 identities, upgrade links, suite 5, version 2 statements, suite 4, writers that are links.
2. **Wait** until the counts by app version show almost nobody left. The owner decides what "almost" is.
3. **The floor goes up,** everywhere, the same day the server starts taking version 3.
4. **Each account upgrades on its next unlock**: one request, all or nothing. Two devices at once: the first wins, the other is told `stale` and takes the new one. Cut off halfway: nothing happened, or it is done.
5. **Then the slow passes**, each resumable, 200 at a time: shares, a manager's seals, own signatures.
6. **New files** go out as suite 4 with version 2 statements, on a second switch, some days after the first. If something is wrong with either, we know which.

**No writing in both forms.** It would double the data and leave the older form as the one a server serves.

### Going back, and letting go

- **After the first upgrade the server can't go back to a release that doesn't know version 3.** The release before it does, by step 1, so one step back is safe. Two isn't.
- **An account asleep for a year** is on version 2 until it signs in. It can always sign in and upgrade; version 2 reading stays for one's own identity. After a year, sharing _to_ it could stop until it does. Not before.
- **Version 1 signatures** stop counting in a release of their own, after the counts show the pass is through. It has to be well before Ed25519 is weak: after that, an old record can't be told from a forged one. Carried and frozen parts keep theirs and read as Unverified.

## 9. What breaks if we are careless

| Case                                                    | What happens                                                                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| One old phone, everything else updated                  | That phone says Update. Nothing on it is lost, offline files open as before                                                  |
| Shared with someone who hasn't opened HushOS since      | Suite 4 to them, suite 5 once they have                                                                                      |
| An upload half done at the switch                       | Finishes in the old form                                                                                                     |
| A family where only a member is online                  | Works. Their new seals wait for a manager                                                                                    |
| A family key change running while a member upgrades     | The grants name the key version they were sealed to. The member opens with the kept old key; a manager's pass makes new ones |
| Master key changed during the upgrade                   | One of the two gets `stale`. A master key change wraps the version 3 seeds and all of the history again                      |
| Recovery phrase                                         | Brings back the new seeds like the old, since they are wrapped the same way                                                  |
| "Start over with new keys"                              | As today: no link, so contacts are asked. This isn't an upgrade and must not look like one                                   |
| The server says version 2 to a device that knows better | Refused                                                                                                                      |
| The server withholds lattice signatures                 | "Couldn't check" on files. Sharing isn't affected                                                                            |
| The server withholds the hash list                      | The file doesn't open. It could withhold the file too                                                                        |
| Random numbers fail while a phone makes its keys        | Same risk as today. The seed is opened again and compared before it is sent                                                  |

## 10. Tests

- **The prototype's twenty**, in both languages, over one fixture.
- **The standard's own vectors** (ACVP) for ML-KEM-1024 and ML-DSA-87, on both libraries. They hold 768 and 65 now.
- **Statements:** changing any one field, form or writer kind breaks both halves; a link's signature never holds as an account's, with the very same keys; an unknown kind names nobody.
- **The tree:** a record in the wrong place, a path too long, a batch of 1, 2, 255, 256, 257.
- **Bytes:** one bit flipped in each of a chunk, padding, thumbnail and list, at each end of a group; a chunk moved; an object cut; files of 0, 1, 8 MiB - 1, 8 MiB, 8 MiB + 1 and 8 GiB + 1 bytes.
- **Large files:** the server's arithmetic at 78 GiB, 1 TiB and 4.94 TiB without the bytes, and one real one of 100 GiB on R2 and on Garage by hand.
- **Database:** #679's carry, freeze and put-back with version 2 records, both halves present after each.
- **Old and new together:** the last released app against the new server gets 426 on every route, sign-in and contacts included.

## 11. The weakest part

**Signed bytes put a second thing between a person and their file.** Today a file opens if its key does. Then it also needs the list, and the list to be right. A bug in an uploader, one wrong length at one size, gives files that upload fine and never open, found out when someone needs them. The server's check before publishing (section 5) catches a wrong layout or list at the moment of upload, while the person still has the file. It doesn't catch a wrong hash in the middle. For the first releases the uploader should also read one chunk back at random.

Second: the change-over depends on _everyone_ updating by a day. There is no soft version of it that doesn't show false alarms.

Third: on this Mac the old and the new forms were compared on random data. No phone has been measured and no real drive listed.

## 12. Decisions for the owner

1. **Follow a contact's upgrade silently, with no notice?** Recommended: yes. It is proven by the keys already checked, and a notice for every contact in one week would teach people to ignore the one that matters.
2. **87 for files as well, sent only when needed?** Recommended: yes. In every row it would make a list of 20,000 files 201 MB. Kept apart it costs next to nothing there. The other way, 65 for files, saves about 1.4 GB per million files and means a second key for everyone.
3. **Turn old apps away on a set day, on every screen?** Recommended: yes, with at least one release before it that can read everything, and a notice in the app two weeks ahead. Without it, people see false warnings about each other.
4. **Leave the bytes of existing files unhashed?** Recommended: yes. Hashing them means downloading everyone's whole drive. The security page says from when it holds.
5. **Files up to what the store takes (4.9 TiB on hosted), as long as there is space?** Recommended: yes, after suite 4, and with the web sending people to the Mac app for very large ones.
6. **Leave the hosted limit at 32 GiB until then?** Recommended: yes. If larger files are wanted sooner: fix the upload window and the replica job, then 64 GiB.
7. **Keep the chunk at 8 MiB and grow the parts?** Recommended: yes. The other way costs memory and makes video slow to jump.
8. **How long may an account sleep before others can't share with it?** Recommended: a year.

## 13. Order of PRs

Web, Rust, iOS and Android go together in each, unless it says otherwise. #679 goes in first, on every client.

1. **Sizes from one table** (`refactor/crypto-sizes`). No change in any byte.
2. **Larger keys in the core and the web's crypto**, with the ACVP vectors. Unused.
3. **Upgrade links:** reading, following silently, the compare screen. The prototype's tests.
4. **Suite 5, family seals, reports:** reading.
5. **Statements version 2:** writer kinds, the tree, the second table and its route, the columns on #679's rows. Reading and checking.
6. **Suite 4:** the list, checked reads for previews, video, downloads, the Mac's file system. Reading.
7. **The floor:** on the sign-in and contacts routes, and a lowest version in the code. Server and web.
8. **Release: reads all, writes nothing.** Wait.
9. **Writing identities:** the upgrade on unlock, the passes for shares and families, behind one switch.
10. **Writing files:** suite 4, signing at the end, the server's check before publishing, the new upload record, `rekeyed` in personal drives, own records signed again. Behind the second switch.
11. **Large parts:** the size check, the upload window, the replica job. Then the limit.
12. **Later:** the cutoff for version 1 signatures.

Edit links (#686) can be built on 5 and ship after 10. "Can add files" needs nothing here but the place in its box.

The security page, `docs/drive-design.md`, `docs/integrity-design.md` and `docs/identity-pq-design.md` change with the PRs that make them true, and not before.
