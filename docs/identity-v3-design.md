# One identity upgrade: larger keys, signed bytes, large files

Status: accepted 2026-12-22. Built so far: the keys, the upgrade and the key replacement of sections 1 and 2, in both crypto libraries. Nothing calls them yet. Turning older apps away on a set day (decision 3 of section 12) is still the owner's to decide: where this note speaks of that day, it is a recommendation. A prototype of section 2 is on a branch that never merges. Read against main at `0e23a1387`, with the item freeze work (#679), links that let people edit (#686, at `fe6f94981`) and version history (#688) as they stood that day.

Settled before this note: ML-KEM-1024 and ML-DSA-87, file and folder signatures that are hybrid and cover the stored bytes, one upgrade for all apps, and people who compared their twelve words don't do it again. Sign-in (OPAQUE) is not part of it.

## In short

- **"Verified" carries over, with nobody comparing words.** Tested, against an honest server and twelve lies by a dishonest one (section 2).
- **An app that isn't updated must be stopped first.** Today's app reads the larger keys as "Maya's account changed", a false alarm. So one release holds everything, switched off, and on one day the server refuses every app older than that (section 8).
- **ML-DSA-87 inside every file row is out of the question:** 201 MB to list 20,000 files, against 15 MB today. Fetched only when it is needed, it costs a listing next to nothing, and then 87 is better than 65 there too (section 4).
- **File size:** keep the sealed chunk at 8 MiB, and store a file over 64 GiB as several objects of 64 GiB. Memory, parts and checks stay the same at any size, and the only limit left is the person's space (section 6).
- **The hosted limit should not go from 32 to 78 GiB today.** The format allows it. The 24-hour upload window, the replica job and the phones don't (section 6).
- **A file that uploads fine and never opens** is the worst thing we could ship. The store itself checks each part against the hash that gets signed, and each chunk is opened again before it is sent. On the web that takes less time than today's upload does (section 5).
- **One statement form** for this note, edit links and version history (section 4).
- **The weakest part** is now the change-over: everyone has to update by a day (section 11).

## 1. The identity, version 3

|           | Version 2          | Version 3           | Public        | Secret, as kept | On the wire                |
| --------- | ------------------ | ------------------- | ------------- | --------------- | -------------------------- |
| Exchange  | X25519, ML-KEM-768 | X25519, ML-KEM-1024 | 1,184 → 1,568 | 64-byte seed    | ciphertext 1,088 → 1,568   |
| Signature | Ed25519, ML-DSA-65 | Ed25519, ML-DSA-87  | 1,952 → 2,592 | 32-byte seed    | with Ed25519 3,373 → 4,691 |

The lattice sizes are those of FIPS 203 table 3 and FIPS 204 table 2, and both libraries give the same numbers. NIST's lists of corrections to the two (read on 2026-12-22) change no computed byte.

- **The Ed25519 key stays.** It signed every file there is. Replacing it would put "an earlier key" behind all of them.
- **X25519, ML-KEM and ML-DSA are new**, made from the old ones (section 2), and the key version goes up by one. X25519 must be among them. A client tells a followed change from a swapped key by "new X25519, higher key version"; an upgrade that kept it would read as tampering, and a later key replacement would find the wrong link first and fail.
- **The old identity goes to the history**, as in any key replacement, so what was sealed to it still opens. The history holds 1,000 (`IDENTITY_HISTORY_LIMIT`), and an account that is full could then never upgrade. So the upgrade may add one more, and the master key change takes 1,001.
- **The keys statement goes to version 2** and names the parameter sets, so a version can't be passed off as the other:
  `["hushos/identity/keys", 2, "ml-dsa-87", "ml-kem-1024", userId, keyVersion, x25519, ed25519, mlDsa87, sha256(mlKem1024)]`.
- **A new context string**, `hushos/identity/v3`, for signatures by the new key.
- **Replacing version 3 keys has one statement, and both identities sign it,** the old one first:
  `["hushos/identity/replacement", 1, userId, oldKeyVersion, newKeyVersion, …the old X25519, Ed25519 and ML-DSA-87 keys, …the new ones, sha256(newMlKem1024)]`. Version 2 has two, the succession and its consent, because the consent came later. Version 3 of the succession is spoken for (a link for a restart, `groups-design.md`), so this has a name of its own.
- **The twelve words' formula doesn't change,** and it and the pins hold digests, so larger keys add nothing to the 64 KiB settings document. A pin gains one thing, for key replacements after this one: today it keeps only the Ed25519 key of each identity somebody has replaced. Beside it go the key version and the digest of the ML-DSA key (section 4 needs both).

Sizes come from the tables in `primitives/sizes.ts` and `sizes.rs`: a new suite is a new row in each.

| Sealed or signed                        | Now     | Then    |
| --------------------------------------- | ------- | ------- |
| Share (suite 5), family folder grant    | 4,565 B | 6,363 B |
| The same, to someone still on version 2 | 4,565 B | 5,883 B |
| The same, by someone still on version 2 | 4,565 B | 5,045 B |
| Family key, sealed to a member          | 4,597 B | 6,395 B |
| Consent to a key replacement            | 6,746 B | 9,382 B |
| Report key (suite 3)                    | 1,224 B | 1,704 B |
| The upgrade link (section 2)            | -       | 8,000 B |

**"Shared with me"** has no cap (1,000 is the cap for one item), and each row repeats the whole public identity of whoever shared it. A thousand rows would grow by 2.4 MB for the seals and 3.1 MB for the keys, and the upgrade links would add 11 MB. So people are listed once beside the rows, each with their keys and link, and rows name them by id. Then a thousand shares from ten people are smaller than today, seals and all. The server answers so on two routes of their own, `GET /drive/shares/received` and `/drive/shares/given`; the older two go on for older apps.

**Request limits come from the same tables.** A full batch of 256 folder grants would be 2.2 MB, over today's 2 MiB (`GRANTS_BODY_BYTES`). The batch stays at 256 all the same, and the limit grows to about 2.3 MiB: released apps send that many, and the server counts a full call by the same number, so a smaller one would turn them away before anything is switched on. Every other fixed limit in `packages/groups/src/protocol.ts` and `body-caps.ts` is worked out again from the table, with a test that a full batch fits.

## 2. Why "Verified" carries over

### The link

The old identity signs one statement naming the new keys:

```
["hushos/identity/upgrade", 1, userId, oldKeyVersion, newKeyVersion, ed25519,
 oldX25519, oldMlDsa65, newX25519, newMlDsa87, sha256(newMlKem1024)]
```

It carries three signatures: Ed25519, the old ML-DSA-65, and the new ML-DSA-87. The Ed25519 key is named once, because it is the same before and after. The last signature proves that whoever made the new key took part, and doubles as the consent a family's member list asks for.

### Every device makes the same keys

The new keys aren't random. They are made from the four old seeds:

```
seed(name, length) = HKDF-SHA-256(
    ikm   oldX25519 || oldEd25519 || oldMlKem768 || oldMlDsa65       32 + 32 + 64 + 32 bytes, as they are kept
    salt  "hushos/identity/upgrade-seeds/v1"
    info  ["hushos/identity/upgrade-seeds", 1, name, userId])

"x25519" 32 bytes, "ml-kem-1024" 64, "ml-dsa-87" 32
```

- **Why:** with random keys, a laptop and a phone that both unlock on the day each make their own, and both links are honest. A server could show one to Tom and the other to Sam. Sam would then hold a "Verified" Maya whose keys no device has. The same after a recovery, if a new device is shown the old identity. Made from the seeds, the second device's keys are the first one's.
- **Two links that name the same keys are one link,** whatever their signatures: ML-DSA may sign the same thing differently each time. The server answers a second device "done". Everything that compares links compares the keys, as a family's walk already does (`keysOf` in `succession-path.ts`).
- **What the new keys rest on:** all four old seeds. They stay secret as long as one of the four was never learned. X25519 alone wouldn't do, since a quantum computer gets its private key from the public one. From a broken Ed25519, ML-KEM-768 or ML-DSA-65 it gets a key that works, but not the seed, which key generation hashes first.
- **It is not a cure for a stolen identity.** Whoever copied the four old seeds can make the new ones too. Somebody who fears that uses "Replace your keys", which goes on using fresh random ones. The old seeds stay in the account's history as after any replacement, so there is no new place to steal them from.
- **Every account has all four.** The database refuses a version 2 identity without them, and every app opens each seed and compares it with its public key. **An account still on version 1** has no ML-DSA key, and the oldest have no ML-KEM key either. It goes to version 2 first, as today, but from this release the missing seeds are made from the ones it has, in the same way with `hushos/identity/missing-seeds` in place of `hushos/identity/upgrade-seeds` and the names `"ml-kem-768"` and `"ml-dsa-65"`, and no longer at random. Otherwise two devices would again end up with different keys. Nobody has such an account as Verified, since pins from that time don't count.
- **Nothing stored on a device changes.** Every app opens the seeds from the account's own record, and recovery and a master key change wrap the same bytes again.

The key version isn't in there. It is the one input the seeds don't fix, and two accounts never share seeds.

One fixture for both languages holds old seeds, new seeds and new public keys, for version 1 accounts too.

### On paper

1. Comparing the words, Sam's device recorded Maya's Ed25519 key and the digest of her ML-DSA-65 key.
2. A link that holds under both was made by someone with both secret keys. That is Maya's device, unless both schemes are broken or her keys were stolen.
3. The link names every new key, all of them. Sam's device compares them with the ones served, and refuses if one differs.
4. So Sam's device ends up with the keys Maya's device made. That is what comparing the new words would have told him.

**Someone who holds Maya's old signing keys, and the server with them, gets further than today.** It takes her old Ed25519 and ML-DSA-65 secrets. The other two seeds aren't needed: the new keys in a forged link can be anybody's. Any device still on her old keys then moves to theirs without a word, and goes on saying Verified. With the same theft today they can sign a key replacement, which carries Verified over as well, but it waits until Sam himself opens or shares something with her, and most times tells him then that Maya updated their account. This is the price of nobody comparing words again.

- **Whom it hits:** contacts who still have Maya's old keys pinned.
- **Only with the server's help:** it has to show Sam the forged link and keep the real one from him.
- **What ends it is her real upgrade, one device at a time.** Once Sam's device has followed it, the old keys count for nothing there any more. A device the server never shows it to stays open to this for as long as it holds the old keys.
- **The end of the old kind of signatures doesn't end it.** A year after the day at the soonest (section 12, decision 8) files, and shares by somebody who has upgraded, stop counting under the old keys. An upgrade link goes on being followed, or whoever was away that long would see Maya as changed.
- **Why it isn't bounded in time:** upgrades could stop being silent from then on. That would buy next to nothing, since a replacement is followed at the next open or share anyway, and each device would need a rule about dates.
- **Why we accept it:** all four seeds lie in the same sealed place, and the apps open them together. I looked for a place on the web, the phones and the Mac that keeps the two signing seeds without the others, and found none. So whoever has two has four. A proof over all four would stop nobody real.
- **What shows it:** the contact's details say "Maya updated their account on" and the date, for an upgrade as for a replacement. No warning and no notice.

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

Today's rules would still bother people, and four things have to be fixed in the same release:

- **Follow an upgrade silently.** Today any key replacement waits until the person next opens or shares something with her, and what is shared pauses until then. That is right for new keys after a stolen phone. It is wrong for this. A valid upgrade link is followed on sight, and noted with its date in the contact's details, where a replacement is noted today. What a thief of the old keys gains by the silence is under "On paper".
- **Don't say she replaced her keys.** Contacts would say so today, for everyone, in one week.
- **A pin from before ML-DSA** must follow the link too (`firstSeenOfLegacy`; `followIdentityLinks` leaves it alone). Such a person has a new X25519 key now, and the code before this called that "changed". It holds the link's old keys against the pin, then follows it to a first-seen pin, never to Verified.
- **Serve the link beside the identity.** Asking for it separately tells the server whom a device has pinned.

What a pin gains by it is two fields, which every app since 1.12 keeps when it saves a pin and none of them reads:

- **`keysUpgradedAt`**, the day it followed an upgrade. It has a field of its own because `keysReplacedAt` is what makes People say somebody replaced their keys.
- **`replacedKeys`**, each identity the pin has moved on from: its key version, its Ed25519 key and the digest of its ML-DSA key. `previousSigningKeys` can't say this. It has no versions, and an upgrade changes the version and the ML-DSA key and not the Ed25519 one.

Contacts may be so full that a followed upgrade can't be saved. Then it is used and not saved, and the link is checked again each time. Saving is tried again once the settings have changed.

And one that needs care: **the words themselves change**, since they stand for all the keys. Two people comparing in the middle of it must first both follow, or the words differ and look like an attack. The compare screen follows the link before it shows words, on both ends, and says "Maya's app has to finish updating" when only one side has.

The prototype made random keys. The real build adds two devices that upgrade at once, and a new device shown the old identity: same keys, one link.

The tests to keep are the prototype's, in Rust and TypeScript over one fixture file.

## 3. Shares, families, reports, links

- **Shares, suite 5:** suite 4's construction, signed with the key the sender has and sealed to the key the recipient has. Suite 5 is every pair with at least one of the two on version 3. Between two people on version 2 it stays suite 4. The length says which pair it is, and the statement names both parameter sets.
- **The sender may be the one on version 2.** They may have unlocked before the switch and not since, or `identity` may be off again while the recipient has upgraded. With suite 5 for senders on version 3 only, they could share nothing with anybody who has upgraded.
- **The server takes a share only in the form the two people's keys ask for,** by the versions it has for them. One made just before either of them upgraded is refused as out of date (`stale`). The answer doesn't say whose keys are behind, and it is the same as for an item that changed. So the app reads both people's keys and the item again before it tries once more: its own too, since another of its devices may have upgraded the account. In a key change that holds the item up until then. It must not count as a share the sharer left out, for those end. The work of a key change names the recipient's keys without the link that leads to them, and a pin from before would refuse them. So the app asks for the person's links then, once, and stops the key change if it can't. The server learns nothing by it that the share doesn't tell it already.
- **What a suite 5 share names:** the statement and the seal's own authentication hold both people's key versions, which suite 4 doesn't, and the derivation has a name of its own.
- **So someone who hasn't opened HushOS for a year can still be shared with,** for as long as we like, and the person sharing sees nothing. When they come back, their app is a new one (section 8) and reads suite 5, their old key opens the seal, and the sender's next pass makes a new one to their new keys. **Nobody has to keep or make old keys for this:** the only thing that lags is the recipient's key, never their app. The other ways are worse. Sealing in suite 4 means every upgraded person goes on signing with their old key, and every new account is made with two sets. Refusing means "Maya hasn't opened HushOS in a while. Ask her to open it, then share again."
- **Suite 4 is only read** after the switch. A share made before Maya upgraded is signed by her old key, and today only her present one counts (`trustGranter`), so it would stop opening until her device sealed it again. So a seal from before her upgrade also holds under the ML-DSA key her upgrade link replaced: suite 4, or suite 5 if the recipient had upgraded first. That key is no longer in the pin. It counts because the link names it, and the link is signed by both keys that are pinned, which is as true for somebody first pinned after the upgrade. It stops counting when the pin moves on through a real key replacement. Her pass makes them all again long before.
- **A replaced key's seals end too, a year after the day at the soonest.** From the release in which version 1 signatures stop counting, a share by somebody on version 3, suite 4 or 5, no longer holds under the ML-DSA-65 key their upgrade replaced. The server counts how many are left first, as it does for the files. A share by somebody still on version 2 goes on: it is signed by the key they have. In a family there is nothing to end: a folder key or a family key is taken only if it is the one the list names, whoever sealed it. So an old signature can't bring in another one, and dropping it would shut a grant that nobody has sealed again.
- **What a lying server can do** is say "she hasn't upgraded". Then a share is sealed with ML-KEM-768, as today. A device that has seen version 3 refuses version 2 (the rollback marks hold both numbers).
- **Families:** the family key goes to the larger sizes once every manager is on version 3, by itself ("How a family gets the larger key"), or as soon as an upgraded manager has to change it anyway. Members still on version 2 get it sealed to the key they have, as with shares. A person's upgrade changes their entry in the member list and needs their seals made again, by a manager's device. Until one comes online, that member goes on opening everything with their old, kept keys. The family's words come from its first key and don't change.
- **Member lists** hold digests, so each grows by its signatures only (about 2.6 KB a version). The cap of 10,000 entries stands. What an upgrade does to a list is in "Member lists" below.
- **Children:** child accounts aren't built. Their guardian seals are written in the new sizes from the start.
- **Reports:** suite 3, with a new operator key, to operators on version 3 only: one still on version 2 gets suite 2, and the server takes no other. An operator can then check that the bytes are the ones the writer signed, but only if the report keeps the proof: the snapshot in `drive_report_items` takes the statement's fields, `contentRoot`, the lattice half with its path, the writer's public keys, and for a `rekeyed` record the origin and its proof. Today it keeps an origin's signer only, and shows `rekey: null`. These go when the report lets go of the rest.
- **Links:** view links don't change. Edit links are in section 7.

### Member lists

The list's form doesn't change. An entry names the ML-DSA and ML-KEM keys by digest, and a digest is as long for the larger keys. What changes is what checks a signature: the digest in the entry says which key counts, and that key's length says which parameter set. So nobody can pass one off as the other.

#### An app that doesn't know version 3

Run against 1.16.0 with one manager upgraded: the web's family code, the iPhone's HushOSKit and the Android app, each with a list really signed by the larger key. All three do the first two of these. The third was run on the web's code alone.

- **A list that names her is accepted.** Digests are all it reads.
- **The first list she signs with her new key is refused, and every list after it,** also by a device that has kept the family up to then. From there on that app is stuck.
- **It can't take her new keys into the list itself.** It asks for a check of her instead, and a check fails (section 8).

**What the person sees**, on all three: "Couldn't check" and the family's name, "This is not signed by the member it names.", and a Try again that never helps. The sentence is what each app answered; the title and the button are read from the pages. The family's folders close. On the phones they say "Open the family again, then try again.", which doesn't help either.

**What isn't lost,** run on both phones, also after a restart in the middle: the kept member list, the account's own mark of it and the device's guard are the same afterwards, still at the last list the app could check. Files kept for offline still open. Shown a list it can check, the app takes the family up again from what it kept, without starting over. So updating the app is all it takes, as long as the new app reads what the old one kept (tests below).

**So an app this old and an upgraded manager can't be in one family, and there is no way round it family by family:** the same old app raises the false alarm about her outside the family too. Whether older apps are turned away, and when, is decision 3 of section 12. What the code holds whatever the answer: **the lowest versions and the `identity` switch are one switch and not two settings.** A server that takes a version 3 identity refuses older apps in the same answer, and none can be set to do the one without the other.

**The new app's own words have to lead somewhere.** One day it will meet a list it can't check either, signed by a kind of key that came after it. It must not say "Open the family again, then try again." then, as 1.16.0 does, since that never helps. It says that HushOS has to be updated, on the family's page and on its closed folders, and the button does that. It can tell the two apart: a signature or a key of a length it doesn't know is an app too old, and one of a known length that doesn't hold is a list it refuses. The server has a say in what it shows, so the words never tell the person the family is fine. This belongs to the PR that upgrades the apps.

#### A family half upgraded

Every app in it is new by then, so each can check both kinds of signature. What differs is the keys people have, and what the list says of them.

| Who                                             | Signs with                                                                                    | Waits for                                                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Manager on 2                                    | The old key, as today, lists with members on 3 in them too                                    | Nobody                                                                  |
| Manager on 3, the list still has their old keys | The old key, which stays with the account, for one change: it puts their new keys in the list | Nobody. Their own device does it, before anything else in the family    |
| Manager on 3, the list has their new keys       | The new key                                                                                   | Nobody                                                                  |
| Member on 3, the list still has their old keys  | Signs no lists                                                                                | A manager's device, to put the new keys in. **Nothing stops meanwhile** |

- **The member who waits** opens every folder with the old keys, also a new folder key given out meanwhile, because it is sealed to the keys the list has. Sharing and writing go on: what they sign with the new key is followed from the entry through the upgrade link.
- **Everybody checks everybody.** The entry's keys, the link and the served keys say which key a signature has to hold under. A seal somebody made before upgrading goes on opening after the list has their new keys. Today's walk along replaced keys does that and has to follow upgrade links as well.
- **What the wait costs.** Until a manager's device has put the new keys in, everything the family seals to that member goes to the old ones: ML-KEM-768 with their old X25519 key. That is the key of every folder given out meanwhile, also the new one after somebody was removed. For a manager whose own device hasn't done it yet, it is the family key too. As far as anyone knows, nobody can open those seals today. What is missing is the larger margin the upgrade is for. It has no end date: if no manager opens HushOS for a year, it lasts a year.
- **It isn't made good afterwards either.** With the new keys, the member gets the folder keys sealed again to ML-KEM-1024. The seals from before stay on the server for the older identity, and whoever copied the database has them anyway. A folder key that was ever sealed to ML-KEM-768 is as strong as that until the folder's key changes.
- **No screen may say otherwise.** Today none names a key or a strength. The phones tell the person who waits that a manager's device updates their account the next time it opens the family, and the web says the family still has their old account until then. Both stay true. Where the security page speaks of the larger keys once they are on, it has to name this exception in the same place.
- **A member can be put back on their older keys,** by a server that lies and a manager who does it or presses Continue. An honest server refuses it. The other members' devices don't, for the reason in `docs/groups-design.md` 2.4: the same rule would stop false keys from being put right. Only the member's own device reports it, and no text may say that others would.
- **Two managers upgrade at once:** the server takes one list and the other device makes its change again on top.
- **Many people's keys may change at once.** A call carries at most 256 grants, as today, and a family may have 50 folders. So a call takes the new keys of five members, and eight need two.
- **The family key** goes to ML-DSA-87 by itself, once every manager is on version 3 (below). A family made by a manager on version 3 starts with the larger key.

#### How a family gets the larger key

A family key only changes today when a manager leaves, is removed or stops being one. Most families never see that, so they would keep an ML-DSA-65 key for good. So a manager's app makes the change itself, in the background. Nobody is asked, nobody waits, and no screen shows it.

**What it is.** The change that runs when a manager leaves, without anybody leaving: one signed statement from the old key to the new one, tied to the newest list, and the new key sealed to every manager. It goes to the server in one call, all or nothing. No list is written and no folder gets a new key, so nothing has to be sealed again and no upload is held up. The server has the route (`key-successions`), and readers take such a statement already. No app sends one today, so making it is new, in all of them.

**When it is due.** All of these, checked by the app from the list and not on the server's word:

- The family's key is an ML-DSA-65 one. Once it isn't, no app starts again, so nothing has to remember that it ran.
- Every manager in the list is there with version 3 keys. The app sees it from the keys themselves: each has to have the digest the list names, and its length says which it is. An identity of version 3 means that its owner has opened an app that knows the larger keys.
- The app's own account is a manager and its present keys are the ones in the list.
- Nothing else is under way: nobody who left waits to be marked, no folder is getting new keys, and this device has no change to the family waiting to go out.

**Managers who stay on an old app.** One manager who hasn't opened a new app holds the change back, and the family keeps its old key until they do, stop being a manager, or leave. Everything works meanwhile. There is no date after which it goes ahead without them. One case doesn't wait: if a manager leaves, the key has to change at once, and an upgraded manager then makes the larger one. The one who hasn't opened HushOS gets it sealed to the key they have, and needs a new app to open it, which they need for everything else by then.

**A family key never goes back to the smaller size.** Once it is an ML-DSA-87 one, only another ML-DSA-87 one can replace it. That holds for a manager whose keys in the list are still version 2 as well: when another manager leaves or is removed, their app makes a larger key and signs the change with the family's old one and their own version 2 keys. Three rules say so:

- **The statement can't be written.** There is no form of it that leads from 87 to 65, so no app makes one, and no app and no server reads one.
- **The server takes an ML-DSA-87 key from a manager on version 2 only where it replaces another.** They have signed with the old one, so their app knows the size. The first larger key, for a new family or in place of an ML-DSA-65 one, has to come from somebody whose own listed key is ML-DSA-87.
- **So nothing has to be brought forward again.** The automatic change runs at most once in a family's life.

**Two devices at once.** Two things keep it to one change:

- **One device is meant to do it:** the one whose list put the last manager's new keys in, right after the server has taken that list. Any other manager's device waits: it does it only if it is still due a day after that device first saw that it was. That covers a phone switched off in between, and a manager on version 2 who stopped being one.
- **Only one can land.** The server takes a change only if it builds on the newest state, checks that under a lock, and keeps one statement for each family key. The other device gets the winner's statement back. It wipes the key it made, takes the winner's, and does **not** make its change again on top, as it would with any other change to the family.

An answer that got lost is no third case. The change is kept sealed on the device before it is sent, and sent again as the same bytes: either it had landed, or another one has. If it is refused for any other reason, the device drops it and looks again the next time it opens the family, and shows nothing.

**What it doesn't do.** The start of a family's list stays signed by the smaller key, and a new device checks the list from there. The larger key counts from the list it was tied to on. And a server that wants to can hold a finished change back from some devices, which then can't check the next list. It can do that today with any list.

**What may be said.** The security page may say that a family's key is of the larger size only for families where it is. Until the last one has it, the sentence has to carry its condition: once every manager has opened HushOS since the change. The server can count the families that still have the old key by the length of the key it stores.

#### Seals in a family

- **The same pairs as for shares,** with names of their own: version 2 of `hushos/group/key-seal` and `hushos/group/area-grant`. The signer uses the keys the list has for them. Two people on version 2 keep today's form.
- **The signer's key version isn't named here.** The seal names a member list, and that names the signer's keys.
- **An older folder key opens with the older identity.** A grant says which key version it was sealed to, and every earlier identity stays with the account. So a grant from before an upgrade opens with the keys from before it. The reader's present version is never compared with it. The server keeps a grant for each of a person's identities, and goes on serving them. Only leaving or being removed deletes a person's grants, all of them, as today.
- **The database fixes a grant's length** (`area_grants_valid`), so the new lengths need a migration, in the server's part.
- **Opening an earlier folder key by the member list alone** (`openEarlierAreaGrant`) stays as it is and takes the new lengths too. It asks for no signature, only whether the key is the one the list names.

#### What was there before the upgrade

- **The rollback marks and the kept list** hold digests of lists and of family keys, and nothing of a person's identity but digests. An upgrade changes none of them. A list from before is still checked under the key it was signed with, which the old entry names by digest.
- **So the server has to go on serving every ML-DSA-65 key that signed a list,** for as long as the family exists.
- **The end of version 1 signatures isn't about lists.** What ends then are file and folder signatures by Ed25519 alone. Lists have had ML-DSA-65 beside it from the first one. If they ended too, no new device could check a family from its beginning.
- **A change that was sent and not answered** is sent again as the very same bytes. It stays right: the list it builds on still has the old keys. It goes first, then one's own new keys, then the rest. If another manager's change came first, it is made again, as today.
- **Two such changes would be lost today, and mustn't be:**
    - **Creating a family.** The server asks that the first list names the account's present keys. It has to take the keys the account's upgrade link replaced as well.
    - **Letting somebody in who upgrades meanwhile.** The device holds the change back once the person's pin has other keys than it was made with. If the pin moved by an upgrade link, and the change has the keys that link replaced, it goes out. The change itself says which keys it has.

#### Somebody invited, or let in, around an upgrade

- **The person invited upgrades before accepting:** nothing to do. An invitation names an address and no keys.
- **They upgrade between accepting and being let in:** the manager's device reads their keys when it lets them in, and a pin from before follows the link. If the change that lets them in was already under way (above), they come in with the old keys, open everything with those, and get the new ones into the list like any member.
- **The inviter upgrades before the person is let in.** Today this loses something: an invitation that makes somebody a manager only counts under the key version the list has for the inviter. The person would come in as a plain member, with nothing said. The more people upgrade at once, the more often. So the signature also counts under the keys the inviter's **upgrade link** replaced. Under keys they replaced themselves it goes on counting for nothing.
- **The inviter upgrades and invites at once:** their device puts its own new keys in the list first, and signs with those.
- **The manager who lets them in upgrades right after:** the list stays signed by the old key and holds.

#### Tests

- One family in both languages, over shared cases: a list signed before, at and after each manager's upgrade, checked from the beginning and from a kept list, by a reader on 2 and by one on 3.
- A list signed by the new key while the entry has the old one, and the reverse: both refused. A link by somebody else, or one the server made up, moves nobody's entry.
- Each pair of seals, and a folder key from before the upgrade opened after it, by its giver's signature and by the list alone. The folder key through a whole session, with the reader's identity upgraded in between: no test does that today.
- A list, a mark and a guard kept by 1.16.0 that stopped at an upgraded manager's list: the new app goes on from them to the newest list.
- The two pending changes and the invitation above. An invitation by a key the inviter replaced on purpose gives nothing.
- A key change with 50 folders and eight members who all upgraded fits its calls, each full of the largest grants there are.
- The family key's own change: it runs once every manager is on 3 and not before, not with somebody's leaving unmarked or a folder's key change running, and not with a manager's keys withheld. Two managers' devices at once, and one manager's two: one lands, the other takes it and makes none of its own. The answer lost, and the app closed halfway. A manager who was on 2 all along opens the family afterwards.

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

The Mac was very busy (load 50 to 130), so these are upper bounds; the check times are close to the fastest seen.

**So 87 in the rows hurts, and so does 65.** The way out isn't the smaller key. It is not sending the signature until something needs it.

**No phone was measured, and none would decide between 65 and 87.** Held to this Mac's slow cores, as background work is, the Rust core checks 87 in 0.67 ms and 65 in 0.46, and signs either in 2.5. What a phone does with them:

| Moment                     | How many       | 87 over 65, on the slow cores | It would matter if            |
| -------------------------- | -------------- | ----------------------------- | ----------------------------- |
| Open a file                | 1 check        | 0.2 ms                        | A phone were 100 times slower |
| A screen of 30 files       | 30 checks      | 6 ms, and 40 KB more to fetch | The same                      |
| Upload a file              | 1 signature    | Under 1 ms                    | The same                      |
| The pass over 20,000 files | 200 signatures | Under a second                | The same                      |

The simulator and the emulator run on this Mac's own processor, and a debug build slows the Rust code many times over. Numbers from them would say nothing about a phone, so I didn't take any. Two things do need a real one, and both are the same for 65 and 87:

- **SHA-256 and opening a chunk again**, in a release build on the oldest iPhone and Android phone we support. It must keep up with 100 MB/s of Wi-Fi on download.
- **The web app on a phone**, where the check is JavaScript: 3.5 ms here for 87 and 2.3 for 65, a few times that there. If a screen of 30 takes over half a second, the web checks only what is opened.

### The form

- **Ed25519 stays in the row**, over each record on its own, as today.
- **The lattice half is one signature over up to 256 records** written together: their digests go in a hash tree, the root is signed with ML-DSA-87, and each record keeps its path (at most 256 bytes). A new file's name and contents share one signature. A key change of 200 records makes one, not 200.
- **The tree, exactly:**

```
leaf_i = sha256(0x00 || u16be(i) || sha256(statement_i))       i from 0
node   = sha256(0x01 || left || right)                         an odd one out goes up as it is
signed = ["hushos/drive/sig/batch", 1, writer, count, root]    with ML-DSA-87 and the context string of the writer's kind; count from 1 to 256
```

- **A record keeps** its batch, `i` and its path. `count` and `i` fix the length of the path and the side of each step, and any other path is refused. `statement_i` is the same bytes the Ed25519 half signs, and its writer must be the batch's.
- **It lives in its own table** and is asked for by record, up to 64 at a time.

When a device checks it:

| When                              | What is checked                                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| A row is listed                   | The Ed25519 half, as today                                                                                                          |
| A row is on screen                | The lattice half, fetched in the background. Remembered by the statement and keys it was checked with                               |
| A file is opened, saved or copied | Both halves, before anything is shown                                                                                               |
| The half is missing               | Until version 1 stops counting: "Couldn't check". From then on: "Unverified", or withholding it would get a forgery the softer word |
| No answer at all                  | The row keeps what it last said. A file doesn't open, like any that can't be loaded                                                 |
| It is there and wrong             | "Unverified"                                                                                                                        |

**The cost of this:** until the second row has happened, a list shows a name on Ed25519 alone. That is what it does today, and it matters only to someone who can break Ed25519. A fake name could stand for a moment.

**Why 87 and not 65 here.** With the signature out of the rows the listing is the same for both. What is left is 1.4 GB per million files and a millisecond or two. Against that, 65 for files would mean every person having two ML-DSA keys, both in the words, the links and the member lists. One key is simpler and safer.

### What is signed

**One form for every signed record in Drive,** and the one this note, #686 and #688 all use:

```
[domain, 2, form, writer, workspaceId, nodeId, …the record's own fields, …the origin's]

metadata  "hushos/drive/sig/metadata"   kind, metadataVersion, sha256(metadataEnvelope)
version   "hushos/drive/sig/version"    versionId, objectId, contentSuite, sha256(contentKeyEnvelope), bytes
history   "hushos/drive/sig/history"    close, count, sha256(listed)
```

| Field    | Values                                                                                                                                                                      |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `writer` | `["account", userId, keyVersion]` or `["link", linkId, generation]`: who signs this statement (section 7)                                                                   |
| `form`   | `written`: it is mine. `saved`: I took it in from a link. `resealed`: I locked it again and don't vouch for who wrote it. `rekeyed`: I locked it again, and here is who did |
| `bytes`  | `["sha256", contentRoot]`, or `["unread"]` for an object stored before this                                                                                                 |
| `close`  | `["key", keyId]` when a key change ends a key, or `["upgrade"]` for the one list made in the pass below                                                                     |
| origin   | Only with `rekeyed`: `[writer, sha256(envelope), sha256(signature), keyEpoch, sha256(wrappedKey), held]`                                                                    |

- **Today's eight domains for names and versions become two.** The form is a field, so `metadata-resealed`, `-saved`, `-rekeyed` and #686's `-link` have no version 2.
- **`keyVersion` says which of that person's keys must hold:** their present ones, or a pair they have replaced, by the pin. Neither half is tried under any other. A record under a replaced pair reads "Signed with keys Maya has since replaced", as today, and now for both halves.
- **`held`** is true if the device that locks a record again found the writer's signature good, by its own pins or the member list. A key change also carries records it can't confirm, and once version 1 is over nobody else can tell the two apart (see "Files from before").
- **A record locked again never reads as "Verified" by itself.** Its signature says who locked it, and that alone is no answer to who wrote it. So it has a word of its own, and one function gives a reader the three answers together: who wrote it, who locked it, and whether both hold the same thing.
- **History has only `written`,** and only an account signs it.
- **An entry of `listed`** is the SHA-256 of a version's id, object, suite, envelope digest, writer, `bytes` and the digest of its Ed25519 signature. #688's list is the same but for `bytes`, and names the writer by account only.
- **`unread` is refused on suite 4,** and on any object uploaded after the switch. So nobody can make a new file whose bytes aren't covered. A restored version keeps the `bytes` of the one it came from, also when that is an old suite 3 object.
- **Version 2 says hybrid.** A record with version 2 and one half is not valid. An app can't be talked into the older form: once a record is version 2, or its file is suite 4, version 1 is refused for it.
- **A device may remember that a writer has signed in the new form, and take no older one from them afterwards.** That goes further than the rule before it: it covers a change to an item whose record is still version 1, and it shows up a server that tells one person `files` is off to keep them on the old form. For the PR that reads suite 4 to settle:
    - It can only be about what is new. Files from before keep their version 1 record until their writer has signed them again, and no record has a date to trust. So it covers a change to an item the device already has, never an item it sees for the first time.
    - `files` may really go off again (section 8), and then honest writers go back to version 1. So such a record reads "couldn't confirm" only while the reader's own server says `files` is on. A server that wants to hold one writer on the old form then has to say "off" to every reader of theirs as well.
    - It is kept in the sealed settings, so a new device of the same person gets it with them. Until the settings are there, the device can't tell and says nothing. A new account, or a contact seen for the first time, starts with nothing remembered, and the server can hide the first record in the new form.
- **All three kinds are leaves of the same tree.** A key change of 200 files with history is 600 records and 3 lattice signatures.

- **A suite this app doesn't know blames nobody.** The app can't build the statement, so it can't say the signature is wrong. It says HushOS has to be updated, as for a writer of an unknown kind.
- **The server gives a writer as the text that was signed,** to the byte. Languages differ over what else is the same number, `3.0` for one, and then two of a person's devices would disagree about one record.

One fixture file holds these arrays for both languages, with every form and both kinds of writer. Another has what a reader answers for each, also stated by hand. #686 and #688 point here and don't define their own.

### A list for each past key (#688)

#688 seals every past key of a file under its present one, and seals them all again at each key change: the ring. A list is signed once, when its key ends.

- **`keyId`** is the first 16 bytes of `sha256("hushos/drive/key-id/v1" || 0x00 || key)`. A device hashes the key it opened and compares. Another key would open none of the versions, whose records the list names, so 16 bytes are enough. The digest of the envelope, which was here before, would have broken at the next key change and protects nothing more.
- **There is no key epoch in it.** A file can have two keys at one epoch after a move. And no reader could do anything with it: the member list says who has left, not at which key epoch.
- **The key that opened a version decides which list it must be on,** never the `key_id` the server sent. Otherwise a planted version without one would pass as an old app's.

**The ring holds the list as well.** Somebody who has left still knows the keys of their time. With the server's help they could sign another list for one of those keys, with an added version dated last March. So each entry of the ring seals three things under the file's present key:

```
past key || sha256(its list's statement) || sha256(the file's upgrade list's statement)       32 + 32 + 32 bytes, zeros for none
```

- **A key change copies the two digests as it finds them,** whatever lists the server shows, zeros included. It works out new ones only for an entry it makes itself, which is the key it ends, or a past key that wasn't in the ring yet: the list it signs, and the file's `upgrade` list if there is one. It takes that from the server only if the signature holds, the statement names this drive and this file with `close` `["upgrade"]`, and the signer is one who may make it. So a list the server hides for a while isn't lost.
- **The device that makes an `upgrade` list** puts its digest in the entries that are there already, in the same request.
- **A version under a past key must be on the list its entry names.** If its signature is version 1 and version 1 is over, it must be on the `upgrade` list its entry names as well. Zeros, no entry or another list: "HushOS couldn't confirm this version".
- **Who may sign:** a key's list, the drive's owner, or in a family anybody who is or was a member, since any member may run a key change. An `upgrade` list, only the owner, or in a family somebody who is or was a manager, whichever key the version is under.
- **No older ring fits.** Each file key has one ring, and the seal names the key's epoch. The only thing written into it later is an `upgrade` digest, and showing the ring from before that only makes versions unconfirmed. A device that has the present key never looks at the envelopes kept for a running change. A server that shows the whole file as it was before the change can do so, as it can today.

What it doesn't stop, and #688 should say so too:

- **Until the key change reaches the file,** whoever left knows its present key and could swap entry and list. That is as long as the server likes, years if it wants, since it hands out the work and can hold one file back.
- **Anyone else with the present key** (a viewer, somebody with a link) could seal an entry again for them, with the server's help. So could a member who runs the key change.
- **What they gain is a wrong date on their own work.** A version still carries its writer's signature, so none of this puts a version under somebody else's name. There is one exception: once Ed25519 is broken, a forged `upgrade` list by a former manager could. It needs one of the two ways above as well.

### Key changes, and what doesn't open (#679)

- **In a key change** the bytes don't change, so the same `contentRoot` is carried and compared. The writer's record stays as its origin, with its own lattice half, and the re-keying device signs a `rekeyed` statement that names it. It needs to check only the origin's Ed25519 half: a reader can still check the other, since it was kept.
- **A carried part** (`metadata_unopened`, `file_versions.unopened`) stays byte for byte with its writer, signature and origin, as #679 has it. So a version 1 signature can stay for good on something that opens for nobody. The server must go on taking that.
- **A frozen item** takes no writes, so the pass below skips it.
- **`prev_metadata_*` and `drive_kept_names`** each need the new columns too, or putting a name back would put back half a signature. This is the likeliest place to miss.
- **`wait`**, #679's answer to a newer format, is what an app says when it meets suite 4 and doesn't know it. That is right: it never freezes one.

### Files from before

- **Names and present versions: whoever wrote one signs it again**, on their own device, in the background: check the old signature, sign the new statement with `["unread"]`. In batches of 200. 20,000 files take 200 signatures.
- **Earlier versions aren't signed again** (#688, section 9). For each file with any, a device of the owner's or a manager's signs one list of all of them, whatever key each is under, with `close` `["upgrade"]`. 10,000 files with 200 versions each are 40 large signatures, not 7,800. The writer's own Ed25519 signature stays on each and is still checked: the list says "this was there", the signature says who.
- **Whoever is away doesn't hold it up.** In the last release before version 1 stops counting, the owner's device, or a manager's, signs for them: somebody who left the family, an editor who hasn't opened HushOS for a year. It takes only records whose verdict is "verified" or "seen" today, under that device's own pin of Sam or the family's member list, never under a key the server merely serves for him. Those get a `rekeyed` statement with `held` true, and Sam's own record stays beside it as the origin. Everything else, a key he has since replaced included, gets `resealed`.
- **What a reader sees on those:** the writer's name, as before, and in the details "Re-locked by Maya, who checked Sam's signature". That is Maya vouching, not Sam. While Ed25519 is sound a reader can still check Sam's half as well. After that Maya's word is all there is, so such a record never reads better than "seen", also for somebody who compared words with both. That covers a Sam whom Maya had only seen, and the server isn't told which it was.
- **Then version 1 is over, by the app's own code,** a year or more after the day (section 8). From that release on, no app signs an `upgrade` list, and none signs a version 1 record as `written`, or as `rekeyed` with `held` true unless the record already said so. Otherwise, once Ed25519 is weak, a dishonest server could slip in a forged old version and have it signed. A list closed by a key change never makes an old signature count, which is why #688's device may sign the digest the server gives it.
- **Who comes later gets `resealed`.** An owner who slept through all of it, the first manager back in a family, an item thawed after the end: their device signs those records as `resealed`, and they read "HushOS couldn't confirm who wrote this" until somebody saves them. The files open and nothing is lost but that word. An exception for late sleepers would be open to abuse: a new device can't tell a sleeping account from one whose old identity the server shows it, so a server could call for that run on any account.
- **This does not raise the change number.** Raising it would send every device of every member the whole tree again. The Lean proofs know a row by its parent, kind, order, trash state and key epoch; signatures aren't in there and stay out. The price is that a device keeps the old signature until it next reads the row. That is harmless while version 1 still counts, and the cutoff release does one full listing.
- **Old bytes stay unhashed.** Hashing them means every device downloading everything. They are what they are today: nobody without the file's key can alter them, and someone with it, helped by the server, could. The security page has to say "files added since" a date, not "every file". History keeps old formats for up to 10 years, so suites 1 to 3 are read that long.

## 5. Signing the stored bytes

### The hash

The object is laid out as in suite 3. Beside it the server keeps a list with one hash for each chunk:

```
leaf_i = sha256(sealed chunk i)                  the last one covers everything to the end of the object,
                                                 so also the thumbnail behind the last chunk
contentRoot = sha256(["hushos/drive/content-root", 1, objectId, contentNonce, chunkBytes, n, objectBytes, sha256(leaf_0 … leaf_(n-1))])
```

- **The nonce is in it** because today it is a column nobody signs. A server that changed it would make the file open for nobody, after every other check had passed.
- **`n`, `objectBytes` and the numbering of the leaves are the whole file's,** also when it is stored as several objects (section 6).
- **The last leaf runs to the end** because the server can't know where the chunk stops and the thumbnail starts: that length is sealed. It is also exactly the last part of the upload.
- **Whoever opens a file fetches the list once**, checks it against the signed root, then checks each chunk before opening it. A file of one chunk (up to 8 MiB) needs no list: its hash is that of the whole object.
- **Size:** 32 bytes for each 8 MiB, in the database. 4 KB for a gigabyte, 256 KB for 64 GiB, 4 MB for a terabyte: always less than one chunk until 2 TiB. So no list of the list.
- **A lost list can be made again** from the stored object, by anyone, without a key. The signed root says whether it is right. So it isn't a second thing that can lose a file.
- **The thumbnail's hash goes in the sealed envelope** too, beside the file's size, so a thumbnail can be checked alone. The device opens the envelope anyway. In the open it would tell the server which files have a thumbnail, which the padding hides today.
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

**The cost:** one more request when a file over 8 MiB is opened, of 4 KB for a gigabyte. In a browser 8 MiB hashes in about 4 ms. The Rust core's present SHA-256 doesn't use the processor's instructions for it: 36 ms, and 80 to 107 ms held to this Mac's slow cores, which is slower than good Wi-Fi. The newer release of the same library finds them by itself: 3.5 ms, and 6 on the slow cores. It is in our build already, through ML-KEM. So this format uses that one, measured on a phone before anything is written.

### A file that uploads fine and never opens

The store can check each part for us. S3 refuses a part whose SHA-256 isn't the one given with it, and the address can be made for one hash only. **A part is a sealed chunk, so its hash is the leaf we sign.**

1. The device seals chunk _i_ and hashes that very buffer.
2. **It opens the buffer again** with the key and size from the file's own sealed record and the nonce that goes in the root and compares the result with what it read from disk.
3. It writes the hash in its own journal, unless another is there already (see Resuming). Then it asks for an address for part _i_ **with that hash**. The server writes it down, and part _i_ of this upload can have no other.
4. It sends the buffer. The store refuses it if it hashes to anything else.
5. At the end the device signs the root. **The server works out the root from the hashes it wrote down**, and publishes only if it is the same.
6. The device opens the published row as a reader would, before it says Done.

| What goes wrong                                                      | Who catches it                                                           |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Bytes damaged on the way                                             | The store (4)                                                            |
| A hash of another buffer, or in the wrong place anywhere in the list | The store (4): that part never lands                                     |
| The root put together wrongly                                        | The server (5)                                                           |
| A chunk sealed under a wrong key, number or size                     | The device (2), before it is sent                                        |
| The sealed record or the file's key wrong                            | The device (6), while the person still has the file                      |
| Bytes that rot in the store later                                    | The copy job, which reads every object and now compares it with the list |

So a wrong hash in the middle can't get in, and it doesn't rest on anyone checking a sample.

**It was tried** against the Garage we run (v2.5.0), with the presigned addresses we use. The right hash is taken. A part that doesn't match is refused with 400, and so is an address used without its hash. One used with another hash gets 403. S3 documents the same. **R2 has not been tried.** Its page lists SHA-256 for parts in one table and doesn't name the header under `UploadPart`; it does name `Content-MD5` there. Trying it on a test bucket is the first thing to do. If only MD5 works, the address is made for the MD5 and the device takes both from one buffer: every row of the table still holds but the second, where the device's word is left.

**What it costs**, for 8 MiB on this Mac, fastest of twelve:

|                                   | Web   |
| --------------------------------- | ----- |
| Seal, as today                    | 32 ms |
| Hash of the plain bytes, as today | 69 ms |
| Open again (new)                  | 37 ms |
| Hash of the sealed bytes (new)    | 4 ms  |

- **The web gets faster.** Today it hashes the plain bytes so that a resumed upload can tell whether the file changed. The sealed chunk's hash does that too: the same bytes seal to the same chunk. So the 69 ms go and 41 come.
- **Requests:** a file up to 32 MiB is sealed first and begins with its hashes, so it needs no request more than today. A larger one asks for addresses a few parts at a time, one chunk ahead, instead of 64 at once: 32 GiB takes about 1,000 requests, not 64. The phones seal first and still ask for 64.
- **The bucket has to allow one more header.** Our Garage script allows all. R2's rule on hushos.com must be looked at, by the owner, before the switch. Self-hosters with their own store get a line in the guide, and the server tries it at start and says so.

**This holds at every size,** since a part is always one chunk (section 6). A file that changes on disk while it is read is stored as it was read, as today.

### Uploads

- **The signature moves from the start to the last chunk.** Today the version is signed when the upload begins, before a byte is read. Now the root is known once the last chunk is sealed, which is before that chunk is sent. So the signature goes with the request for the last address, or with the first request for a file sealed before it starts. An upload without one is never published.
- **After that the device isn't needed to publish.** Once the last part has landed, the server has all it checks, and can finish with the tab closed, HushOS locked or the phone asleep. Today's hourly job only finishes what a device has already asked it to, so it has to learn this. Step 6 waits for the next time the app is open. The iPhone saves the signature with the parts.
- **Resuming: the server's list may forbid, and never permits.** One key and nonce must never go with two different chunks: the server would get the two contents combined, and could forge under that chunk's key. So the device keeps the hash of every sealed chunk, 32 bytes each, 4 KB for a gigabyte, written before it asks for the address. A resumed chunk is sealed again and compared with that. If it differs, the file has changed, and the upload starts over with a new key and nonce. It does the same if the journal is gone, or if the server has a hash for a part and the journal has none or another: then the journal is an old copy, from a restored profile, say. A server that lies about this can only make the upload start over.
- **An upload begun before the switch** finishes in suite 3, with version 1. The server takes it until it expires.
- **A copy inside a drive stays what it is today:** a new row for the same object, with the content key wrapped again (`copyFile`). No bytes move. The copier's device checks the original's signature, not its bytes, and signs its own statement naming the same object and the same `bytes`. An old file's copy says `["unread"]`, as the original does.
- **Saving a copy from a share or a link**, into another drive, seals the bytes again under a new object id, as today. That copy gets its own hash, and the original is checked as it is read.

### What it does and doesn't stop

It stops someone who has the file's key but didn't write it, with the server's help, from changing the contents under the writer's name: a viewer, a former member, whoever holds a link. Today the signature covers the key and not the bytes. It doesn't stop the server from serving an older signed version, or none.

## 6. Files of any size

### Why there is a limit, and the better way past it

A store takes an object in at most 10,000 parts (R2, S3), and today a part _is_ a sealed chunk of 8 MiB. So: just under 80 GiB.

Three ways past it:

| Way                                     | What it costs                                                                                                                                                                                       |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The chunk grows with the file           | A chunk has to be in memory whole before one byte of it may be shown. A terabyte needs 128 MiB chunks: four at a time is 512 MiB in a browser tab, and jumping in a video fetches 128 MiB           |
| A part holds several chunks             | A part's hash is no longer the one we sign, so the store's check (section 5) is lost exactly for the largest files. Browsers must hold parts of up to 1 GiB, and one that fails is sent again whole |
| **A file is stored as several objects** | The server keeps and deletes more than one object for a large file                                                                                                                                  |

**The third is the one to build.** Every 8,192 chunks (64 GiB) start a new object. That is the whole rule, and it follows from the number of chunks, so there is nothing to record or sign.

- **A part is one chunk, always.** Memory, retries, resuming, the store's check and the list of hashes are the same for a photo and for ten terabytes.
- **A file under 64 GiB is one object, as today.**
- **No store's largest object matters any more**, and Garage, which slows with the number of blocks in an object, gets no object over 64 GiB.
- **An uploading app doesn't know about it.** It sends part 1 to _n_, each to the address the server gives. The server turns part 8,193 into part 1 of the second object. It opens each object's upload when it is reached, so R2's 7 days count from there.
- **A reading app** gets one address for each object instead of one. A chunk is in one object or the other, never across two.
- **All or nothing:** the server finishes every object and only then publishes. If it stops in between, the job that finishes half-done completions today goes on.
- **On the server** an object's address is used in five files (`storage.ts`, `jobs.ts` and `server.ts` in `packages/drive`, `drive.ts` and `reports.ts` in `packages/db`). Deleting, copying to the replica, evidence, moving to colder storage and the sweep for lost objects each learn that a row can have more than one. The row gains a count; the addresses follow from it.

**The chunk's size** is recorded in the sealed envelope, in every chunk's own authentication, and in the signed root. The only value any app takes is 8 MiB. If a later app has a reason for another, the format has room and old apps refuse it cleanly.

### The stores' limits, from their own documentation

| Store  | Largest object     | Parts                                             | Also                                                                                                                                                              |
| ------ | ------------------ | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R2     | 4.995 TiB in parts | 10,000, of 5 MiB to 5 GiB, equal but for the last | An unfinished upload is dropped after 7 days unless the bucket says otherwise                                                                                     |
| S3     | 48.8 TiB           | 10,000, of 5 MiB to 5 GiB                         |                                                                                                                                                                   |
| Garage | None stated        | None stated                                       | Slows with the square of the number of blocks, and "uploads eventually stalling". Raise `block_size`, and keep a part a whole number of blocks. Test, don't trust |

[R2 limits](https://developers.cloudflare.com/r2/platform/limits/), [R2 uploads](https://developers.cloudflare.com/r2/objects/upload-objects/), [S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html), [Garage](https://garagehq.deuxfleurs.fr/documentation/reference-manual/known-issues/).

Sealed parts are 16 bytes a chunk longer than a whole number of MiB, so on Garage every part ends in a small extra block. That is so today.

Objects of 64 GiB are well inside all of these.

### What has to change besides the format

| What                          | Today                                                                                     | Then                                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| The upload window             | 24 hours from the start, whatever arrives                                                 | 24 hours from the last part                                                                       |
| The server's size check       | At most 10,000 chunks, and the padded size                                                | The padded size, thumbnail included                                                               |
| `DRIVE_MAX_FILE_BYTES`        | 32 GiB by default, 80 at most                                                             | No limit by default. The person's space is the limit                                              |
| Padding                       | A large file is rounded up by 1.6% at most, which counts as space                         | The same: a terabyte by up to 16 GiB                                                              |
| The replica and evidence jobs | One object at a time, 30 minutes for the whole job, and a file starts over if it runs out | One object of 64 GiB at a time, each marked when it is done, and the bytes compared with the list |
| iPhone                        | Seals the whole file to disk before sending, and hands iOS every part at once             | A few parts at a time                                                                             |
| Android                       | One chunk at a time in memory; starts over if the app is stopped                          | Goes on where it stopped, before it may send files over 32 GiB                                    |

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

| #686                                                                                                                      | Here                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Its own domains, `…/metadata-link` and `…/version-link`, and also the `["link", …]` field                                 | Only the field. One statement form for all writers; the context string does the separating. Two ways to say one thing can disagree                                                                                                                                                                                                          |
| A key change signs a link's present record again as "saved", with an exception in families so a manager can't launder one | `rekeyed`, with the link as the origin's writer. It says more (which link, checked by whom), it is what families write already, and it needs no exception. The device checks both halves of a link's signature here, since the generation may have ended later. `saved` is left for one thing: a file a person took in or saved from a link |
| Its table of which link signatures count, by key and generation                                                           | Stands as it is, with "rekeyed" where it says "saved". The last row, an earlier version under a past key, is #688's list and is right                                                                                                                                                                                                       |
| Personal drives don't write `rekeyed` records today                                                                       | They must before edit links ship. The columns are there; the scope rule (`rekeyedFor`) is widened in the release that raises the floor                                                                                                                                                                                                      |
| "Can add files" doesn't wait for this                                                                                     | Right, but its sealed box should have a place for `contentRoot` from the first day. The maker's device signs a file it hasn't read; with the hash in the box, the server can't swap the bytes in between                                                                                                                                    |
| Its write ticket lasts 30 minutes                                                                                         | An upload is now signed at its last chunk, so the page must renew the ticket while it sends                                                                                                                                                                                                                                                 |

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
- **A phone that can't update** (Android 10, whose last version is 1.16.0) is out of HushOS for good. Those people have the web. They should be told in the app, by name of the version, while it still works, and not on the day.

### Order

1. **One release holds all of it, on every app and the server:** reading everything new, and writing it too, with the writing switched off. The server's answer says what is on. We run it switched on ourselves, on a server of our own, for as long as it takes.
2. **Wait** until the counts by app version show almost nobody left on an older one. The owner decides what "almost" is.
3. **One day, for everyone:** the server refuses every app older than that release, and from the same moment accounts upgrade. One version number, one date.
4. **Each account upgrades on its next unlock**: one request, all or nothing. Two devices at once make the same keys, and the second is told it is done. Cut off halfway: nothing happened, or it is done.
5. **Then the slow passes**, each resumable, 200 at a time: shares, a manager's seals, own signatures.
6. **New files** go out as suite 4 with version 2 statements some days later, by a second switch and with no new version needed. If something is wrong with either, we know which.

**Before any app writes suite 4, the comparison of replaced records has to know it**, on the web, in the core and on both phones (#809). It is what finds a file a key change got wrong and puts it back.

- **To an app that doesn't know the suite, such a file waits,** and is never put back.
- **An app that knows only part of it is worse off:** once the core takes the length of suite 4's envelope but can't open the record, it refuses the whole page, and every item on that page waits.

So all of it goes in with reading suite 4, in one PR (section 13, 7), and a test has a suite 4 file on a page beside others.

If we find a mistake in the writing after the release, the version number and the date move to the release that fixes it.

**Self-hosted servers** get both switches with a later server release, which has the lowest app version in it, and its notes say so at the top.

**No writing in both forms.** It would double the data and leave the older form as the one a server serves.

### Going back, and letting go

- **After the first upgrade the server can't go back past the release of step 1**, which reads everything. Going back to that one is safe.
- **`files` may go off again until version 1 signatures are over, for writing only.** An app that can read suite 4 goes on reading it, whatever the switch says, and once version 1 is over the app no longer asks: it writes the new form.
    - **What a server that lies gains by it:** it can keep a person writing suite 3 with version 1 signatures, as if the switch had never come on. For what is written in that time, somebody who has the file's key can still change the contents with the server's help, and only Ed25519 stands behind the name. It gains nothing on what is already in the new form, and nothing it couldn't have by never turning the switch on.
- **`identity` doesn't go back** for an account that has upgraded. Off again, it only stops further accounts.
- **A sleeping account** stays on version 2 until it signs in, however long that is, and can be shared with all the while (section 3). Reading version 2 stays for that. If it comes back after version 1 signatures are over, its old files open but read "couldn't confirm who wrote this" (section 4).
- **Version 1 signatures** stop counting in a release of their own, after the counts show the pass is through and the owners' devices have signed for whoever is away (section 4). It has to be well before Ed25519 is weak: after that, an old record can't be told from a forged one. Carried and frozen parts keep theirs and read as Unverified.

## 9. What breaks if we are careless

| Case                                                           | What happens                                                                                                                                          |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| One old phone, everything else updated                         | That phone says Update. Nothing on it is lost, offline files open as before                                                                           |
| Shared with someone who hasn't opened HushOS since             | It works. It is sealed to their old key, and again once they are back                                                                                 |
| An upload half done at the switch                              | Finishes in the old form                                                                                                                              |
| A family where only a member is online                         | Works. Their new seals wait for a manager                                                                                                             |
| A family key change running while a member upgrades            | The grants name the key version they were sealed to. The member opens with the kept old key; a manager's pass makes new ones                          |
| Master key changed during the upgrade                          | One of the two gets `stale`. A master key change wraps the version 3 seeds and all of the history again                                               |
| Recovery phrase                                                | Brings back the new seeds like the old, since they are wrapped the same way. Shown the old identity instead, the device makes the same new keys again |
| "Start over with new keys"                                     | As today: no link, so contacts are asked. This isn't an upgrade and must not look like one                                                            |
| An account with 1,000 earlier identities                       | Upgrades: the limit makes room for this one                                                                                                           |
| The server says version 2 to a device that knows better        | Refused                                                                                                                                               |
| A device that never saw the new identity is served the old one | It works on with the old keys, and a family it makes gets the smaller size. It has nothing to tell the two apart by                                   |
| The server withholds lattice signatures                        | "Couldn't check" on files, and "Unverified" once version 1 is over. Sharing isn't affected                                                            |
| The server withholds or loses the hash list                    | The device can make it from the whole file. A server that wants to hide a file can withhold that too                                                  |
| Two devices upgrade at once                                    | The same keys, and one link                                                                                                                           |
| An editor is away until version 1 is over                      | The owner's device has vouched for their files. They read as theirs                                                                                   |
| An owner is away until after that                              | Their files open and read "couldn't confirm who wrote this" until saved                                                                               |
| An upload is resumed and its journal is gone                   | It starts over with a new key and nonce, whatever the server says it has                                                                              |

## 10. Tests

- **The prototype's twenty**, in both languages, over one fixture, and with keys made from the seeds: the same in both languages, from two devices, and from a device shown the old identity. Changing any one of the four old seeds changes all three new ones. Two links with different signatures over the same keys are no fork.
- **The standard's own vectors** (NIST's ACVP) for ML-KEM-1024 and ML-DSA-87, on both libraries. The core keeps a part of them in `fixtures/ml-kem-acvp.json` and `ml-dsa-87-acvp.json`. ML-KEM-768 had none until now and is in the first file too.
- **Statements:** changing any one field, form or writer kind breaks both halves; a link's signature never holds as an account's, with the very same keys; an unknown kind names nobody.
- **The tree:** a record in the wrong place, a path too long or too short, a node passed off as a leaf, a changed count, another writer, a batch of 1, 2, 3, 255, 256, 257.
- **Bytes:** one bit flipped in each of a chunk, padding, thumbnail and list, in the middle and at the end; a chunk moved; an object cut; files of 0, 1, 8 MiB - 1, 8 MiB, 8 MiB + 1 bytes, with and without a thumbnail.
- **An uploader with a fault put in**, one for each row of the table in section 5: a hash from another buffer in the middle, a wrong place, a wrong root, a chunk sealed with the wrong number or size, a byte changed on the way. None may publish. Against Garage in CI, and against R2 by hand before the switch.
- **History:** a version on no list; on a list that isn't the one its entry names, signed by a former member; served without a `key_id`; a key change shown no list, or another, still carries the digest it found; an `upgrade` list for another file, or by a member who never was a manager; and version 1 on a list a key change closed.
- **Resuming against a lying server** that says no part has a hash, after the file has changed: the second chunk is never sent under the first one's nonce. The same with the journal deleted, and with one from before the last parts were sent.
- **Vouching:** an editor who never comes back reads as theirs after version 1 is over, and never better than "seen"; a record under a key the server made up for him, or one he has replaced, isn't vouched for; a device that starts after the end signs nothing but `resealed`, also when the server shows it a version 2 identity.
- **Large files:** the server's arithmetic at 64 GiB, one byte under and over, with and without a thumbnail, and at 1 and 10 TiB, all without the bytes; deleting, copying to the replica, reporting and restoring a file of three objects, with a small piece size in the test; and one real file of 100 GiB on R2 and on Garage by hand.
- **Shares:** from version 3 to version 2 and to version 3, and from version 2 to version 3; a suite 4 share by someone who has upgraded since; one signed by an old key that no followed link names. In the release that ends version 1: a suite 4 share under the replaced key is refused, the same one by somebody still on version 2 opens, and in a family a folder key sealed under a replaced key still opens, but not with another key inside.
- **The server's member list:** once its tables hold identities of version 3, a list that puts an upgraded member back on their version 2 keys is refused, as one that goes back to a replaced identity is today.
- **Copies:** a copy inside a drive moves no bytes and keeps the root.
- **Database:** #679's carry, freeze and put-back with version 2 records, both halves present after each.
- **Old and new together:** the last released app against the new server gets 426 on every route, sign-in and contacts included.

## 11. The weakest part

**The change-over depends on _everyone_ updating by a day.** There is no soft version of it that doesn't show false alarms, and a phone that can't update is out.

Second: what checks an upload now rests on the store refusing a wrong part. Garage does. R2, which holds hushos.com's files, has not been tried, and if it doesn't, one row of the table in section 5 falls back on our own code being right.

Third: no phone has been measured and no real drive listed. Section 4 says what that can and can't change.

## 12. Decisions for the owner

1. **Follow a contact's upgrade silently, with no notice?** Recommended: yes. It is proven by the keys already checked, and a notice for every contact in one week would teach people to ignore the one that matters.
2. **87 for files as well, sent only when needed?** Recommended: yes. In every row it would make a list of 20,000 files 201 MB. Kept apart it costs next to nothing there. The other way, 65 for files, saves about 1.4 GB per million files and means a second key for everyone.
3. **Turn old apps away on a set day, on every screen?** Recommended: yes. One release, one date, and a notice in the app two weeks ahead. Without it, people see false warnings about each other.
4. **Leave the bytes of existing files unhashed?** Recommended: yes. Hashing them means downloading everyone's whole drive. The security page says from when it holds.
5. **No limit on a file's size but the person's space?** Recommended: yes, after suite 4, and with the web sending people to the Mac app for very large ones.
6. **Leave the hosted limit at 32 GiB until then?** Recommended: yes. If larger files are wanted sooner: fix the upload window and the replica job, then 64 GiB.
7. **Keep the chunk at 8 MiB and store very large files in pieces of 64 GiB?** Recommended: yes. Nobody sees it. The other ways cost memory, or the check that a file arrived whole.
8. **When do signatures of the old kind stop counting?** Recommended: a year after the day at the soonest. Whoever hasn't opened HushOS by then keeps every file, but their old ones say "HushOS couldn't confirm who wrote this" until they are saved again.

## 13. Order of PRs

Web, Rust, iOS and Android go together in each, unless it says otherwise. #679 goes in first, on every client. So does history (#688): its lists are then there to sign. All writing below is behind two switches the server answers, `identity` and `files`, both off.

1. **Sizes from one table** (#691). No change in any byte.
2. **Larger keys in the core and the web's crypto**, with the ACVP vectors. Unused. And try a part's hash against a real R2 bucket.
3. **The upgrade:** the link, following it silently with a dated line in the contact's details, pins from before ML-DSA, the compare screen, making it on unlock. The prototype's tests.
4. **Suite 5 and reports' keys:** reading, sealing, the passes, people listed once, the request limits.
    - **Then every app opens, keeps and signs with its own version 3 identity,** in a PR of its own, before 5 and before anything makes one. Until then an app reads other people's version 3 keys but can't open its own account once another device has upgraded it. **Condition for switching `identity` on: this is in a release of every app.**
5. **Member lists with version 3 members** (section 3), with the family key and folder grant seals. In both crypto libraries before anything calls it, and in every app before `identity` can be switched on. Only the web makes a family today, and gives it the size of the maker's own keys. The core's exported functions for it know ML-DSA-65 only. The apps' part gives them the size as well, so that no phone or Mac can ever start a family small. It also has the family key's own change to the larger size in it. **Condition for switching `identity` on: an upgrade alone ends no share of a family's.** The record of a share to somebody outside the family names the digest of their X25519 and ML-KEM keys. Once they upgrade, the server serves the new keys only. The next key change would find that the record names others and end the share. The upgrade link proves the old X25519 key but doesn't hold the old ML-KEM key. So the server has to serve that one too. It needs no trust: the record's digest says whether it is the right one.
    - **Condition too: the phones take a member's new keys into the member list.** Today only the web does. In a family run from phones alone, the first upgrade would stop every change of the member list that gives folders new keys, a removal included.
6. **Statements version 2:** the one form for names, versions and history, writer kinds, `rekeyed` in personal drives, the tree, the second table and its route, the digests in #688's ring, the columns on #679's rows, report snapshots, own records signed again and the owner's pass for those who are away.
7. **Suite 4, reading:** the list and its route, the comparison of replaced records on every client (section 8), checked reads for previews, video, downloads, the Mac's file system, and whether a device remembers who writes in the new form (section 4).
8. **Suite 4, writing:** addresses made for a hash, opening again before sending, signing with the last chunk, the journal of sealed hashes, the server's check of the root.
9. **Files in pieces:** the server's side, addresses for reading, the upload window, the replica job.
10. **The lowest version:** in the code, on every route, sign-in and contacts included. Off with the switch.
11. **The release.** Everything is in it.
12. **The day:** the lowest version and the `identity` switch, once the conditions in 4 and 5 are met. Some days later `files`, and then the size limit goes.
13. **Later:** the owner's pass for whoever is away, then the release in which version 1 stops counting, for files and folders and for suite 4 shares under a key that an upgrade replaced (section 3).

Edit links (#686) can be built on 6 and ship once `files` is on. "Can add files" needs nothing here but the place in its box.

The security page, `docs/drive-design.md`, `docs/integrity-design.md` and `docs/identity-pq-design.md` change with the PRs that make them true, and not before.
