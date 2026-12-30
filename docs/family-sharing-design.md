# Sharing from family folders

Status: agreed by the owner 2026-12-01; built on `feat/family-sharing` (formats as built below). `docs/groups-design.md` §3.4 points here.

## What the owner decided (2026-12-01)

1. **The family's managers choose who may share** from family folders, with people outside the family and by link: **Off**, **Managers**, or **Everyone** in the family. Every family starts at **Off**.
2. **Turning sharing off, or narrowing it, ends the shares and links it no longer allows, at once.**
3. **A share belongs to the family, not to the person who made it.** It stays when that person leaves or is removed. Managers see every share made from the family's folders and can end any of them.
4. Tags in family folders are shared with the family (a separate change, not here).

## Why it is off today

Sharing is refused in family folders on the client, on the server (409 `family-sharing`, `inGroupArea` in `packages/db/src/drive.ts`) and in key changes (`SHARED_IN_FAMILY`, TS `rotation-records.ts` and Rust `area_ledger.rs`).

When a family folder's keys are replaced (after a removal, say), a manager's device gives every item a new key. It hands that new key to outsiders only for shares it knows to be legitimate. In My files, the owner's own sealed sharing ledger says which shares those are. In a family folder no member's ledger knows the others' shares, and trusting the server's list would let the server add recipients. So a shared family item blocks the key change rather than being closed silently.

## The design

### 1. Group policies, signed in the member list; sharing is the first

The owner asked (2026-12-01) for this to be a general group policy feature that companies can build on, not a one-off setting. So the member list (the roster, `packages/crypto/src/groups/groups.ts`) gains a third format with a **policies** list. Family sharing is its first policy.

```
["hushos/group/roster",3,groupId,kind,rosterVersion,previousRosterDigest,groupKeyVersion,signerUserId,members,areas,policies]
policies = [[name,value],...]   sorted by name, each name once
```

- **A policy** is a name and a value. Each name is defined once, in one registry shared by the TS crypto, the Rust core and the server (shared fixtures), which says:
    - which group kinds may carry it;
    - its allowed values, or that it names one member, and its default when absent;
    - which role may change it;
    - whether the server can enforce it, and on which routes.
- **The first policy:** `sharing`, with values `"off" | "managers" | "everyone"` and default `"off"`. Families may carry it; a member with `members` changes it.
- **The second policy:** `standIn`, with the value `none` (default) or the account id of one member. Families may carry it; a member with `members` changes it. Whoever is named may take over once nobody who manages the family comes back (`docs/groups-design.md` 3.7).
    - On every list that names them, they are active and don't hold `members`. Any other list is refused.
    - A list that takes them off, or lets them manage, says `none` by itself. So does one that lets them back in with Continue under keys the signer's device hasn't verified. That is done beside a policy the device doesn't know, too: a removal never waits for an update.
- **Who changes policies:** whoever the registry names for that policy, in a new roster version signed by them and sent through the staging gate and outbox on every client, as role changes are.
- **Why it's safe:** every client checks the policies along the member list's chain, so the server can neither switch a policy on nor widen it. The server enforces what it can see (refusing a share, ending disallowed ones), and clients enforce the rest.
- **Format:** rosters on format 1 or 2 have no policies: every policy reads as its default. A group moves to format 3 the first time a policy is set.
- **Unknown policies:**
    - A client that meets a policy name it doesn't know still verifies the roster.
    - When it signs the next version, it carries that entry unchanged, so an older device never drops a newer policy.
    - It refuses to change policies at all, and says "Update HushOS to change these settings".
    - What the unknown policy governs is enforced by the server and by newer clients.
- **For companies:** they add policies to the registry: link expiry limits, downloads, outside sharing by role, and the child policies already proposed (`publicLinks`, `sharesOutsideFamily`, §3.6 of the groups design). None needs a new roster format. Later, per-member policies can be a policy whose value names members.
- **In the apps:** family settings show the family's policies as plain settings ("Who can share outside the family: No one / Managers / Everyone"). A company's admin pages would list more.

### 2. Each share carries a record signed by whoever made it

A member who shares an item in a family folder signs a record with their identity key (hybrid, as other statements). The record is kept beside the share:

```
["hushos/group/share",1,groupId,workspaceId,nodeId,grantee,granteeKeyDigest,role,granterUserId,granterKeyVersion,rosterVersion]
```

- **The grantee:** a user id, or `link:<linkId>` for a link.
- **The roster version:** the member list under which the granter was entitled to share by the family's setting.
- **When it's accepted:** a record is accepted only if the granter is active and allowed to share on that member list, and the record's signature checks against that granter's keys as listed there.

### 3. Each family folder keeps a sealed list of its live shares

This is the new part, and it is what makes rule 3 (shares outlive the sharer) safe.

- **What it holds:** each family folder has a workspace document, `family-shares`, sealed under the folder's key like its tag list. It lists the digest of every live share record.
- **Adding and removing:** a member adds the digest when they share and removes it when anyone ends that share. A write another member's came before is made again over theirs.
- **The rule for key changes:** a key change carries forward a share only if its record verifies (2) and its digest is on this list.
- **Why a removed member can't add shares afterwards:**
    - Whatever they put on the list while they were in the family, they were allowed to share then, so it's a share like any other they made (decision 3).
    - Once they're removed, the first key change re-seals the list under the new key, and from then on they cannot write to it.
    - A record they forge afterwards, back-dated to an old member list, still verifies, but its digest isn't on the list, so it is never carried.
- **Signed by its writer:** each version of the list is signed by the member who wrote it and names the version before it.
- **The removal window:** in a removal's key change, the walker refuses any version written by the person being removed after the last version this manager's device had already seen. That closes the gap between removal and key change, when they still hold the old key and a hostile server might accept their write. So that what they did share outlives them (decision 3), the manager's device reads every folder's list as part of the removal, once the person is paused and while the member list still has them, and every member's device does at each family check, since any of them may walk the key change that follows, for someone who leaves on their own too. A list read once someone has left, while the member list still has them, never counts as seen (As built: what counts as seen).
- **Older copies:** the list carries a version number, sealed with it. The walker uses the newest copy and checks that it follows the one the key change began from. That prevents the server replaying an older copy that still holds an ended share.
- **What the walker reports:** it shows the manager running it how many shares it is carrying. Whatever it cannot verify is ended and reported, never silently kept.

### 4. Ending shares

- **Ending one share:** anyone allowed to share ends their own shares. Managers can end any. The server deletes the share as it does today and the digest leaves the list.
- **When a manager turns sharing off or narrows it:** their device sends the new member list. The server then ends every share and link from the family's folders whose granter is no longer allowed, in the same transaction as the new roster. It can do that without keys, because ending a share deletes the server's copy of the wrapped key. Clients drop the digests on their next write.
- **Ending replaces keys (owner, 2026-12-02):** as Stop sharing does in My files, ending a share or link from a family folder gives the item (a file, or a folder and everything in it) new keys. The device that ended it starts the key change; when a setting ends many, the manager's device re-keys each in the background, and any manager's device takes up one left unfinished. The key change carries the family's other listed shares on that item, sealed again. A recipient who already downloaded the file keeps that copy.

### 5. Who sees what

- **Managers:** a "Shared outside the family" list in family settings, with each item, who shared it, to whom or by link, and an End button.
- **Members:** see and end their own shares.
- **Who can open:** the column ("Shared with" on the web) and Info on an item list the family plus everyone it is shared with.
- **Recipients (owner, 2026-12-02):** someone outside the family sees a share from a family folder as "<sharer> in <family>", whoever sealed it last, and their device checks the share's record against the sharer's identity it trusts (a pin, or one pinned on first sight): signed by them, for this item, this recipient and their keys. "Unverified" shows only when that check fails. The recipient learns the family's name and the sharer's, nothing more.

### 6. What changes where

- **Crypto (TS `packages/crypto/src/groups`, Rust `crates/hushos-core/src/groups`):**
    - roster format 3 with the policies list, its registry and the `sharing` policy;
    - the share record (sign and verify);
    - the `family-shares` document (seal, open);
    - the walk re-sealing verified, listed shares and links under each item's new key, replacing the `SHARED_IN_FAMILY` refusal.
    - Shared fixtures keep TS and Rust in step.
- **Server:**
    - `inGroupArea` refuses a share or link only when the family's current roster doesn't allow this granter;
    - it stores and serves the record beside the share;
    - it ends disallowed shares in the roster's transaction;
    - it lists a family's shares for its managers.
- **Clients (web, iOS, Android):**
    - the sharing setting in family settings, managers only;
    - Share and links in family folders through the folder capability table (`docs/folder-capabilities.md`: `share` becomes "allowed by the family's setting");
    - the managers' list;
    - copy that says the family can see who shares what.
- **Docs:**
    - `docs/groups-design.md` §3.4 is replaced by this;
    - hushos.com/security gets a line on family sharing;
    - the roadmap gets an entry.

### 7. Tests (each fails on a real defect)

- **Roster:**
    - a format 3 roster whose setting the server changed fails its signature;
    - a format 1 or 2 roster reads as off.
- **Records:**
    - a record by a granter whom the named roster didn't allow is refused;
    - one with the wrong grantee keys is refused.
- **Key change:**
    - only listed shares whose records verify are carried, and the rest are ended and reported;
    - a back-dated record from someone removed is not carried;
    - a replayed older list is refused;
    - a removed sharer's earlier shares are carried (decision 3).
- **Server:**
    - turning sharing off ends every family share and link in the same transaction;
    - narrowing to Managers ends only members' shares;
    - a share by someone not allowed is refused.
- **Clients:**
    - the setting is managers only;
    - Share appears in family folders only when allowed;
    - the managers' list ends a share.

## What remains

- **Copies already made:** a recipient keeps whatever they downloaded before a share ended. A member who was removed keeps what they could open before the key change. This is the same as My files.
- **A device that never saw the list:** a manager's device that never saw an earlier version of the list can't spot a removed member's last-moment write in it. If the device it's running on has never opened the family's sharing list, the walker shows "shares carried: N, from people now removed: M" for the manager to look over.

## Settled with the owner's OK (2026-12-01)

- **Members see outside shares:** every member sees, in a file's Info, who outside the family it is shared with, since it is the family's file. The list of all the family's shares stays managers-only.
- **Links:** family links take passwords and expiry exactly as in My files; there are no family-level link rules.

## As built

**Formats.** Both twins make and accept the same bytes, pinned by `crates/hushos-core/fixtures/web-family-sharing.json` (the web's) and `packages/crypto/src/__fixtures__/core-family-sharing.json` (the core's).

- Roster format 3: format 2's ten fields, then `policies`, `[[name,value],...]` sorted by name, each name once, at most 64; a name `^[a-z][a-zA-Z0-9]{0,31}$`, a value 1 to 1024 printable ASCII characters other than `"` and `\`. A known name must be one the group's kind may carry, at a value the registry allows. Formats 1 and 2 carry no policies. A chain never goes back to a lower format. A changed known policy needs a signer who held its role (`changedBy`) on the roster before.
- The registry (`packages/crypto/src/groups/policies.ts`, `crates/hushos-core/src/groups/policies.rs`, both held to `crates/hushos-core/fixtures/group-policies.json`): `sharing`, families, `off | managers | everyone`, default `off`, changed by `members`; the server enforces it on `drive.share`, `drive.link` and `groups.roster`.
- The share record: `["hushos/group/share",1,groupId,workspaceId,nodeId,grantee,granteeKeyDigest,role,granterUserId,granterKeyVersion,rosterVersion]`. `granteeKeyDigest` is SHA-256(X25519 key ‖ ML-KEM-768 key), base64url; a link's is `""`, its grantee `link:<linkId>` and its role `viewer`. Signed hybrid under the granter's identity. Stored beside the share or link with the granter's ML-DSA key (whose digest must be their entry's on the named roster). A record's digest is SHA-256 of its statement.
- The list (workspace document kind `family-shares`, sealed under the folder's key like `tags`): the JSON `{"format":1,"statement","signature","mlDsaPublicKey"}` over `["hushos/group/family-shares",1,groupId,workspaceId,listVersion,previousDigest,writerUserId,writerKeyVersion,rosterVersion,[[recordDigest,addedAt,nodeId,grantee],...]]`, entries sorted by digest, each digest once, at most 4,096 (about 760 KB in the document). `grantee` is a user id or `link:<linkId>`: each entry names the item and recipient its record is for, and what an end takes off is found by them, whatever record is served ("What an end takes off", below). Writers send the entries they want: `familySharesCheck` / Rust `family_shares_check` return `{digest, nodeId, grantee, addedAt}` entries, and `familySharesSign` / `family_shares_sign` take them. One handed back with the `addedAt` it was read with keeps it; any other is listed now, at this version, also where the list held the very same record. Released versions send none and keep the one a digest on the list has. The writer is active on the roster named. The list's own version is in the statement; the envelope's version is the server's compare-and-set and moves when a key change re-seals the document.
- The device's mark: per folder, `{"seen":[[rosterVersion, listVersion, digest, records],...]}`, at each member list version the newest list version seen, its digest and its record digests (sorted), at most 64 rows (the newest kept) and 4,096 record digests in all: past that the oldest rows' `records` become `null` first, and a row without them judges as no mark. A row of three (a mark from before the sets) reads as `records: null`. The mark moves on each check of the list (`familySharesCheck`) and on each write of it: `familySharesSign` (Rust `family_shares_sign`) takes the mark and returns the one for the version it signed, which the client keeps only once the server stored that version, so the list before an edit cannot be replayed to this device. Never `addedAt`: it is only what the list's last writer claims. The mark also keeps `documentVersion`, the highest number of a document it took a list from, in the same value as the rows, so it only moves with them. The number is the one the envelope is sealed to and opened under (`driveOpenDocument` returns it), never the server's word beside it. A mark from before it was kept reads as one without it.
- Freshness against the newest list in the mark: an older one, none, or another at that version is refused (`OLDER_LIST`); the very next version must name the seen one as its previous (`UNLINKED_LIST`); a list further on (versions this device never saw) must be written by someone active at the chain's head (`GAP_WRITER_LEFT`), and then a record by someone the head marks `left` is carried only if the newest list seen held it. Two exceptions make a list refused as out of turn (`UNLINKED_LIST`) rather than older: one behind the mark under a document number above the mark's (below), and one more than 2^32 versions above its document's number (`LIST_VERSIONS_AHEAD`).
- What a key change carries, each share or link judged in this order (the first failure ends it, with its reason): a record (`no-record`); the record verifies (`record`); a grantee active on no member list from the record's through the head (`grantee-member`; `no-roster` when one in that range was not served: a share made to a member ends, even after they leave; one made to an outsider who has joined since ends, even if they left again before this key change; one made to someone after their last departure is an outsider's and carried, until they are readmitted; the server refuses a share only to an active member, which agrees); its digest on the list (`not-listed`) under the record's own item and recipient (`list-mismatch`); every member list from the record's through the head served (`no-roster`) and letting its maker share by the roles their entry had on each (`not-allowed`, so narrowing and widening again does not revive a share); for a maker the head marks `left`, its digest in the records of the newest row this device saw before the roster that marked them (`added-after-removal`), or, with no such row, carried and counted in `fromRemoved`. A node naming one id twice across its shares and links is refused whole (`DUPLICATE_GRANT`).
- A list that does not open, or does not verify against the rosters served (`list-unreadable`): a key change never stalls on it. Every share and link it judges ends (`list-unreadable`), and a fresh, empty list is written in its place, signed by the device running the key change: in a roster call by the manager, sealed with the call's documents; in a walk returned by `driveRotateNodes` as `replacement` (Rust `AreaLedger::family_shares_replace` with the walk's `FamilyCarry`), which the client puts back at the served version once the server took a node of the batch, keeping its mark only once stored. Its version is one more than the larger of the served document's version (which moves with every list write, so it is never below the list's own) and the newest list version in the mark; its previous digest is the mark's newest when it is that list's very next version, otherwise SHA-256 of the served envelope's bytes (naming what it replaced; other devices read it across versions they never saw, its writer active at the head). Only the server can damage the list, and it could delete those shares anyway; a server that withholds the rosters a list names makes it unreadable the same way. Outside a key change (check, sign) an unreadable list is still refused.
- The mark after a key change: a walk judges with the mark it was given and returns the mark after the list it read (`driveRotateNodes` `familyShares.mark`, Rust `FamilyCarry::mark()`), which the client keeps after the server takes a node of the batch; a roster call returns it per folder in `carries[].mark` (Rust `FamilyCarryReport.mark`), to keep once the call is stored. The web keeps the mark in the browser's storage; the phones in their app storage.

**A list written out of turn** (every client: the web, and the phones over the Rust core, held to `crates/hushos-core/fixtures/family-share-repair.json`). Any active member can sign the next version of a folder's list. One that doesn't follow what a device saw stopped every key change of the folder for good on that device, so a removed member's keys were never replaced. That happens when a member signs a version over some other (`UNLINKED_LIST`), signs another list at a version everyone saw (it would read as `OLDER_LIST`), or writes versions nobody saw and is then removed (`GAP_WRITER_LEFT`). The last one happens without malice too: a member shares twice while the manager's device is away, then leaves.

- **Telling it from an older copy.** The server adds one to a document's number at every write, and the envelope is sealed to that number, so the server alone can't serve an earlier list under a later one. A list behind the mark under a number above the mark's was written later, by someone with the folder's key: out of turn, never a replay. At the same number or below it, it is refused as older, as before. A mark from before the number was kept can't tell the two apart and refuses it (`OLDER_LIST`). Its walk's shared items then wait for another device, and the family's page says a manager's device finishes it.
- **The version limit.** A list may be at most 2^32 versions above its document's number. Each write adds one to both, and a key change's reseal adds one to the number alone. So a list is above the number only after a server went back to a backup, and then only by the writes the backup lost. A list further out is refused as out of turn and repaired. A mark's rows beyond the limit, of its own number or of the document read, were taken by a release that let them through and judge nothing; nothing else drops a row, since the server chooses which document it serves, and an older one's lower number must never drop the rows that refuse it. A list is never taken where a row was dropped: it is refused as older, or, when it was written after everything the device took (or the mark has no number), as out of turn for a manager's device to repair. A device left with only such rows takes no list until a manager's device writes one past them. A mark from before the number was kept refuses every list behind its rows as older, as before, and a server gone back to a backup stays refused as older until the document's number passes the mark's. Measured from the number, the room is never used up.
- **The repair** (`repairFamilyShares`, `familySharesRepair`), by a device of someone who manages the family. An entry stays only when all three hold: the served list has it, the newest list this device saw has it (the mark's record digests; where it saw that list at two member list versions, the newer row's, since an edit may have kept fewer under the older), and the managers' list (`GET /api/groups/:id/shares`) shows its share or link as live. What this device ended and still owes the list comes off as well, by the same rule as in an edit. The repaired list names the served one as its previous and takes the next version past the document's number, the newest version seen and the served list's, counting the last two only where they are within the limit. So it is within the limit of the document it goes into, a device that took the refused list reads it as the next version, and every other device, released ones too, reads it as further on by a writer who is here. A mark with no record digests repairs nothing, and the list stays refused there. So does a mark, a list of what is owed, or a managers' list that is there but doesn't read whole: it is never "nothing seen", "nothing owed" or "nothing shared".
- **Where it runs.** Wherever a manager's device reads the list: the family check, a share or end, each batch of a walk, and before a member list change seals the list again (`settle` in the rotation source). It runs at most three times a read. A member's device leaves it to a manager's.
- **Meanwhile.** In a walk, an item with a share or link waits until a list that vouches for it is stored, and everything else gets its new keys. A share sealed again by a list nobody else has could be missing from the next one, so carrying it is not allowed. The walk ends without failing (`RotationWaitsError`), counts no attempt, and is tried again two minutes later (on a phone with the app closed, at the next hourly check). The family's page says "A manager’s device needs to update this folder’s sharing first. Until then it can’t be shared, or a share ended, from here.", or, on a manager's device that lost the race, that this device finishes it. The words hold where no device repairs anything too: a member signs list A at some version, then B at a lower one over it, and a device that read A refuses B as older while a manager's device that never saw A reads B as further on and only finishes the change. That device then stays refused until the list is written again, as it would today. A storage key of its own keeps the mark's number (`hushos.family-shares-number:`), since a tab of an earlier release writes the mark back without it. Someone who wins every race holds up only the shared items, and inside a shared folder everything below it, until a manager pauses or removes them. A removal pauses their writes first, and its own call seals the list with the member list.
- **Member list changes are never refused over the list.** The list is read and repaired before a removal's rotation is built. If the call still can't judge it (an older copy, a mark that can't be read, a list the server left out), the top folder's shares and links end, and the list is sealed again as it is. A walk the change has to finish first ends what the list can't vouch for instead of waiting, and leaves the list as it is (`endUnvouched`).
- **What it costs.** Shares added since the repairing device last counted the list as seen (its last family check) leave the list, and end at their item's next key change. That includes one made on that device since that check. The manager whose device did it is told once, by name where the device can open the items: "Some shares of “Beach” in “Family” will end. If someone loses access, share with them again." With nothing left out, nothing is said.
- **A document that opens to nothing** is no list at all, told apart from one never stored by its number: it reads as a list that doesn't check, as damaged bytes do, and is replaced at the next key change.

**What the server does.**

- `drive_shares` and `drive_links` gain `shared_by`, `record`, `record_signature` and `record_ml_dsa_key` (migration `20261201180508_family_share_records`). The server checks a record before storing it, as clients do (`packages/db/src/family-shares.ts`).
- A key change seals a carried share under the walker's own keys: the row's `granter_user_id` becomes the walker (whom the recipient then opens it as); `shared_by` keeps who made it. The previous envelope stays where the walker sealed it. Where another member did, the recipient could not open it under the walker's keys, so the walker also seals the item's old key to them at the old epoch (`prevShareEnvelope` on each rotated share; every walk in a family folder sends it, and the server keeps it only when the share's granter was not the walker, at the epoch it was sealed for). What is still under the old key then stays open to them until the key change finishes, which clears it. A client that sends none leaves none, as before.
- A departure (leaving or removal) no longer ends the shares and links its person made with a record; it still ends those from before records, and every share made to them.
- Nor does a deleted account take any with it (migration `20261228102405_former_sealers`): `granter_user_id` and `shared_by` become null, and the row stays. A link needs nobody. A share opens under the keys of whoever sealed it last, so where that was the deleted account, `drive_former_sealers` keeps its public keys and the links that lead to them, and `former_sealer_id` on the share says whose. The recipient is served them as before, with the name “Someone” and an empty address, so released apps open it too. The key change a departure owes seals the share anew under a member who is there; the kept keys go at the next cleanup (every five minutes) once no live share needs them. Who made such a share is then only in its record: a manager ends it, the setting judges it by the entry of the account the record names, and the recipient, who has no keys to check the record with, sees it as “Unverified”.
- Ending a share or link in a family folder is for its maker or a manager (403 `forbidden` otherwise). One with a record no longer marks the folder due for a key change; a row from before records still does.
- Every format 3 roster stored ends, in its transaction, the live shares and links whose maker its sharing policy does not allow (role changes included, so a manager whose role is taken loses "Managers"-only shares at once).
- `GET /api/groups/:id/shares` lists the family's shares and links for its managers.
- Making or changing a share or link reads the setting with the group's row held `for key share`, which every roster write holds `for update` until it commits: a share either waits for a roster that narrows the setting and is refused, or the roster waits for it and ends it.
- Changing a link's password or expiry checks its maker's standing under the folder's lock, as making one does: a member a manager paused, or who left, changes neither; ending it stays theirs.
- An item's own shares and links, and the managers' list, serve each record itself (`record`: statement, signature, ML-DSA key) beside `recordDigest`. Route 25's running rotation names who started it (`startedBy`, null for a roster's own).
- A live family share is its maker's: sharing the same item with the same person again by anyone else, managers included, is refused (409 `conflict`); a manager ends it first. A share to an active member of the family is refused (409 `invalid`): they open the folder as members. A share to the person walking a key change (one made before they joined) is ended by that key change, never sealed to themselves.
- A family share or link stays out of its maker's Shared by me once they leave the family; it stays the family's (managers' list).

**Ending re-keys.** A family share or link with a record that ends (End by its maker or a manager, or a setting that no longer allows it) marks its item due in `family_rekeys_due` (migration `20261201204048_family_rekeys_due`), in the same transaction. Any active member may start the Drive key change of a due item (managers may start any); the key change clears it, only for a node the server takes. The device that ended it walks it at once; a manager's device takes up the rest after each check of the family (`GET /api/drive/workspaces/:id/rekeys`). A folder's own top folder changes keys only with the member list, so a due top folder is re-keyed by a manager's Replace keys.

**What a recipient sees.** `GET /api/drive/shares` carries, for a family share, the family's name, its maker with their served identity, and the record. The recipient's device checks the record (`checkRecordAsGrantee`, Rust `share_record_check_as_grantee`) under the maker's identity as it trusts it, and shows "From <sharer> in <family>", with "Unverified" only when that check fails.

**What an end takes off** (`endsFamilyEntry`, Rust `ends_family_entry`, held to the same fixture; the web's edit, a later try and the repair all go by it, the phones follow). An end takes off only the record it ended. It names the item and recipient, and:

- **Up to which version.** It takes off what the list held then, by `addedAt`: the version read just before the end is sent, or the newest in this device's mark where the list isn't read within 3 seconds. The end itself never waits longer than that. A share listed later stays, whoever listed it, also with the very same record, since sharing again lists it at a new version.
- **Which record,** where that version didn't show the one ended, or there was none to go by: that record alone, up to the version it is first looked for in. Where the list isn't read and the row names no record, it goes by item and recipient, up to the version first read.
- **Never the record shared in its place.** What a new share replaces is owed the same way, and names the new record as one that stays. So does whatever else is still owed for that item and recipient.

An end with no version yet is closed at the first version read for it, and kept so before anything is written. Before a repair is sent, an end with no version and no record is replaced by one for each record it takes off the served list, still with no version, and kept so; one that takes nothing stays as it is. A repair settles what it was given once it is stored, unless that changed since, and its own version never limits an end. One an earlier release kept names only its item and recipient, and is closed the same way.

**When the list falls behind (every client).** The server grants or ends first, then the client writes the list. A share or link whose digest the list didn't take still stands and is reported as such ("Shared, but it may end by itself later. Share it again to fix that."). What an end or a new share still has to take off the list is held on the device per account and folder (the web in `hushos.family-shares-pending:<user>:<folder>`, the phones in their family files beside the mark), so it survives a restart, is cleared at sign-out and when the family is left, and is taken off at that device's next list write or the family's next check; until then the ending says it isn't finished. It is done, and owed no more, once the list is read or written without it, whoever took it off. On the web it is owed from the server's answer on, before the list is asked (the phones follow), and everywhere also when an end got no definite answer (the network, a server error): it may have landed, and the row may never be shown again to end it once more, so its entry is owed off the list although the failure is said. The server answers a second end 404 `ended`, only to someone who may end it, and the client finishes as for any end; a folder this person can't open and an unknown id stay 404 `not-found`, which, like any other refusal, changes nothing on the list and owes nothing. A share that has ended and was made again with the same person since answers 409 `conflict` ("It was shared with them again since. Check who can open it."): the new one stands, in the list and in My files' own record. On the web a family folder's share never ends through this account's own client, which keeps no list. An end's recipient is the row's the person pressed, and the list is looked at even where the server serves that row without its record. A new share (a new role included) takes the pair's entries off and lists its own in one edit; on the web what it replaces is owed before the list is asked. The mark is merged into what the browser holds, per member list version keeping the newer list version, under a Web Lock per account and folder, so a tab that read an older list never puts the mark back. An item's key change that stopped part way (the device ending a share closed) is walked again by its starter's device or any manager's, and a manager's then takes up the rest that is due. Info's Who can open lists grants on the folders above an item too, and leaves out links past their end date. A key change reports carried and ended shares only for nodes the server took; `fromRemoved` comes from the worker per batch and is counted with any node of the batch the server took, capped at what was carried.

**Limits.** An item takes at most 1,000 shares and 1,000 links not yet ended (a link past its end date counts until it is stopped, since a key change carries it), what one node of a key change carries (`MAX_SHARES_PER_NODE`, `MAX_LINKS_PER_NODE` in `packages/db/src/drive.ts`, the rotation batch's schema too). One past it is refused under the workspace's lock, 409 `too-many-shares` ("It’s shared with as many people as it can be. Stop sharing with someone first.") or `too-many-links` ("This has as many links as it can have. Turn one off first."), in My files and family folders alike; a new role for someone already there is not. A family's top folders count together: a change to the member list that gives them new keys seals every share and link on all of them again in one request, so together they take as many as one item does (`MAX_TOP_SHARES`, `MAX_TOP_LINKS`).

**What counts as seen** (every client). Someone who leaves still holds the folders' keys until a manager marks them left, and a record they add meanwhile reads like one from before they left, so the next key change would hand its recipient, an outsider, the new key. So a list read for the removal or at a family check moves this device's mark only while nobody is departing: nobody the manager is told to mark left (route 3's `due.markLeft`), and nobody active on the signed member list whom the server no longer lists as active, which is how a member's device sees it. It is asked before the lists are read and again after, every list is checked in between and none kept, and only the second answer keeps them. Both answers and every list are held to one member list version, the one accepted as the check began (route 3's `head.version`): were a list marking someone left accepted between the two looks, or they were let back in, the second would find nobody departing, and what was listed on the way out would count (the web's `lib/families/see-shares.ts` and `lib/groups/departures.ts`). A mark that can't be stored keeps no other folder's from being, and never stops the check or the removal. Nor does a look the server doesn't answer, a list that can't be read, or lists whose every read outlasted the hold: nothing counts as seen by it, and the removal goes on, so that no server can keep someone in by staying silent there. It costs what they shared since this device's last family check, which ends with them; what it saw before then is carried. A removal marks anyone who left first, then places the hold again, then reads the lists, and reads them again under a new hold when they took over 10 of the hold's 15 minutes. If someone left while they were read it goes round again. A check reads through the folders as the latest accepted sync left them, never opening one again for it.

Every other read of a list keeps a mark too (the check before an edit, the edit once stored, a walk's batch, the empty list put back, a landed roster call), and may be made while someone is departing. It moves only the newest version this device refuses to go behind: the records of its row are those seen before (the newest held row's that has them, at no later a member list version) that are still listed, never one more. On a device that has seen none, the first list it reads counts, and nothing listed after it does. A list counted as seen later, at a version already moved to, takes its place whole, so on a tie the later mark's records win (the web's `movedMark` and `mergeMarks`, the phones' `keepMark`). What it costs: a share only an edit or a walk of this device ever read, with no family check between it and its maker's departure, ends at this device's next key change, as for an offline one.

**A mark this device can't store** (web). One that the browser's storage refuses (full) stays in the tab, which goes on judging by it, and is stored with the next that fits. What a write makes of the stored mark is worked out under the folder's lock, from what is stored then: another tab may have seen the same version whole meanwhile. Marks and owed removals belong to the sign-in that read them: one that waited for its lock or its answer past a sign-out, here or in another tab, writes nothing, and what is in memory goes with it.

**A walk reads the list before every batch** (every client): after it fetches the page of work, the first included, so a share or link the page holds that was listed while the walk runs is carried. Every batch is judged by the device's mark as the walk began, and each list read is checked against the newest mark (one that is older or doesn't follow it stops the walk, with nothing ended): the stored mark moves with each batch the server took, and judged by that, a list that skipped versions would look unbroken from the second batch on and carry a departed person's share the first one ended. The manager's report counts a link the worker carried but could not seal again (`unsealableLinks`) as ended.

**Still open.**

- A server that lies about a stop a device never saw (serves the ended share as live, and the list before the stop) brings that share back at a repair, as it already can by serving the device the list it last saw: a repair carries nothing that list doesn't. Only a lie the managers' list repeats can do it, so the person is not asked; nothing on the device can tell it apart.
- A member's device refused as above, with no manager's device seeing anything to repair, stays refused until someone writes the list again; its shares and ends don't reach the list meanwhile. A cure would let a manager's device tell from the managers' list and every member's last-seen versions (the server could keep them, as numbers) that some device is behind a version nobody else has, and write the list again.
- Any member can end every outside share of a folder by signing a valid, linked, empty next version: the list trusts every active member to take entries off. A repair adds no new way to do that.

- The roster call's own report of the top folder's shares (`carries`) is computed but not shown on the web; the walk's report is.
- The worker reports `fromRemoved` per batch, so a batch the server takes in part can count it twice (capped at what was carried); a per-node figure would make it exact.
- A server that shows an active member an old fork of the list, and has them sign on from it, could bring back an ended share of someone who left at a later key change, as it already can one whose maker is still there.
- A device judges a departed person's shares by what it saw itself. One that was offline between a share and its maker's departure, and then walks part of that key change, ends the share there (reported to a manager as ended), although the device that removed them would have carried it. Deciding it once for every device would need the member list that marks them left to commit to the folder's list.
- A family check made outside the app doesn't read the lists: the iPhone's Files extension and share sheet, and Android's document provider and Save to HushOS. A phone that only ever checks the family from there has seen no more than one that was offline, with the same result: if it then walks the key change after a departure, a share made in between ends (reported to a manager) and has to be made again.
- Two tabs of a browser without Web Locks could put a mark back (each reads, merges and writes). Every browser HushOS supports has them (Chrome 69, Firefox 96, Safari 15.4 and later), and saving and the file tools already refuse to start without them, so nothing is built for one that doesn't.
- What a phone still owes a list names only the item and person. The phones follow the web's rule ("What an end takes off") in a change of their own.
- The device's mark is cleared at sign-out (no account data after sign-out); a browser without it walks as one that never saw the list and says so.
