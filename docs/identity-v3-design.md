# One identity upgrade: larger keys, signed bytes, large files

Status: accepted 2026-12-22. Built so far: the keys, the upgrade and the key replacement of sections 1 and 2, in both crypto libraries. The server stores version 3 identities, and shares, reports and families take them. No server gives anybody one yet. Older apps are turned away when it does, which is decided (section 8). A prototype of section 2 is on a branch that never merges. Read against main at `0e23a1387`, with the item freeze work (#679), links that let people edit (#686, at `fe6f94981`) and version history (#688) as they stood that day.

Settled before this note: ML-KEM-1024 and ML-DSA-87, file and folder signatures that are hybrid and cover the stored bytes, one upgrade for all apps, and people who compared their twelve words don't do it again. Sign-in (OPAQUE) is not part of it.

## In short

- **"Verified" carries over, with nobody comparing words.** Tested, against an honest server and twelve lies by a dishonest one (section 2).
- **An app that isn't updated must be stopped first.** An app from before this reads the larger keys as "Maya's account changed", a false alarm. So the apps that know them are out first. Then the server turns older ones away and starts giving out version 3 in the same step (section 8).
- **ML-DSA-87 inside every file row is out of the question:** 201 MB to list 20,000 files, against 15 MB today. Fetched only when it is needed, it costs a listing next to nothing, and then 87 is better than 65 there too (section 4).
- **File size:** keep the sealed chunk at 8 MiB, and store a file over 64 GiB as several objects of 64 GiB. Memory, parts and checks stay the same at any size, and the only limit left is the person's space (section 6).
- **The hosted limit should not go from 32 to 78 GiB today.** The format allows it. The 24-hour upload window, the replica job and the phones don't (section 6).
- **A file that uploads fine and never opens** is the worst thing we could ship. The store itself checks each part against the hash that gets signed, and each chunk is opened again before it is sent. On the web that takes less time than today's upload does (section 5).
- **One statement form** for this note, edit links and version history (section 4).
- **The weakest part** is the change-over: it is one step for everyone (section 11).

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

- **Why:** with random keys, a laptop and a phone that both unlock at the start each make their own, and both links are honest. A server could show one to Tom and the other to Sam. Sam would then hold a "Verified" Maya whose keys no device has. The same after a recovery, if a new device is shown the old identity. Made from the seeds, the second device's keys are the first one's.
- **Two links that name the same keys are one link,** whatever their signatures: ML-DSA may sign the same thing differently each time. The server answers a second device "done". Everything that compares links compares the keys, as a family's walk already does (`keysOf` in `succession-path.ts`).
- **What the new keys rest on:** all four old seeds. They stay secret as long as one of the four was never learned. X25519 alone wouldn't do, since a quantum computer gets its private key from the public one. From a broken Ed25519, ML-KEM-768 or ML-DSA-65 it gets a key that works, but not the seed, which key generation hashes first.
- **It is not a cure for a stolen identity.** Whoever copied the four old seeds can make the new ones too. Somebody who fears that uses "Replace your keys", which goes on using fresh random ones. The old seeds stay in the account's history as after any replacement, so there is no new place to steal them from.
- **Every account has all four.** The database refuses a version 2 identity without them, and every app opens each seed and compares it with its public key. **An account still on version 1** has no ML-DSA key, and the oldest have no ML-KEM key either. It goes to version 2 first, as today, but from this release the missing seeds are made from the ones it has, in the same way with `hushos/identity/missing-seeds` in place of `hushos/identity/upgrade-seeds` and the names `"ml-kem-768"` and `"ml-dsa-65"`, and no longer at random. Otherwise two devices would again end up with different keys. Nobody has such an account as Verified, since pins from that time don't count.
- **An app does it by itself,** once an unlock, as it opens its identity and where the server says it takes such keys. Later in a session it only opens what another device stored, so that keys don't change in the middle of work. Whatever the server answers, or if its answer is lost, the app reads its identity again and opens what is stored. If nothing was, it goes on with the keys it has, which do all it needs.
- **The server takes it only under the account key there is.** The request names the version of the account key the new seeds are sealed under, and any other is refused.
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
- **The end of the old kind of signatures doesn't end it.** In a later release (section 12, decision 8) files, and shares by somebody who has upgraded, stop counting under the old keys. An upgrade link goes on being followed, or whoever was away that long would see Maya as changed.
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

What a pin gains by it is three fields, which every app since 1.12 keeps when it saves a pin:

- **`keysUpgradedAt`**, the day it followed an upgrade. It has a field of its own because `keysReplacedAt` is what makes People say somebody replaced their keys.
- **`replacedKeys`**, each identity the pin has moved on from: its key version, its Ed25519 key and the digest of its ML-DSA key. `previousSigningKeys` can't say this. It has no versions, and an upgrade changes the version and the ML-DSA key and not the Ed25519 one.
- **`onlyVersion2`**, those of the person's Ed25519 keys that never signed a version 1 statement (section 4): their first key, if their first identity was on version 3, and every key that replaced a version 3 identity's. A key an upgrade kept is never one of them.
    - **It is noted** when a pin is made, when it follows somebody to new keys, and when an app sees a pinned person's keys and finds the note missing. Always from keys that were checked: they are the pin's, and their keys statement holds, which signs the key version. A digest doesn't cover the version, so without the statement a server could call an upgraded key somebody's first.
    - **It is only ever added to.** It says something of a key that stays true whatever the pin moves on to, so what two devices noted is joined. At most 64 keys a person. One past that isn't noted.
    - **The device's guard holds it as well,** so it also counts for a pin the guard overrules, and where the settings have lost it.
    - **A missing note never accuses anybody,** and no contact is refused for want of room for one: such a signature reads as it would without this field.

Contacts may be so full that a followed upgrade can't be saved. Then it is used and not saved, and the link is checked again each time. Saving is tried again once the settings have changed.

And one that needs care: **the words themselves change**, since they stand for all the keys. Two people comparing in the middle of it must first both follow, or the words differ and look like an attack. The compare screen follows the link before it shows words, on both ends. Where somebody says they don't match, it looks the other person up once more, and if their words are others by now it shows those to compare again.

The prototype made random keys. The real build adds two devices that upgrade at once, and a new device shown the old identity: same keys, one link.

The tests to keep are the prototype's, in Rust and TypeScript over one fixture file.

## 3. Shares, families, reports, links

- **Shares, suite 5:** suite 4's construction, signed with the key the sender has and sealed to the key the recipient has. Suite 5 is every pair with at least one of the two on version 3. Between two people on version 2 it stays suite 4. The length says which pair it is, and the statement names both parameter sets.
- **The sender is hardly ever the one on version 2,** since their app upgrades the account when it unlocks. The form for that pair exists all the same: they may have been unlocked before the server started and not since.
- **The server takes a share only in the form the two people's keys ask for,** by the versions it has for them. One made just before either of them upgraded is refused as out of date (`stale`). The answer doesn't say whose keys are behind, and it is the same as for an item that changed. So the app reads both people's keys and the item again before it tries once more: its own too, since another of its devices may have upgraded the account. In a key change that holds the item up until then. It must not count as a share the sharer left out, for those end. The work of a key change names the recipient's keys without the link that leads to them, and a pin from before would refuse them. So the app asks for the person's links then, once, and stops the key change if it can't. The server learns nothing by it that the share doesn't tell it already.
- **What a suite 5 share names:** the statement and the seal's own authentication hold both people's key versions, which suite 4 doesn't, and the derivation has a name of its own.
- **So someone who hasn't opened HushOS for a year can still be shared with,** for as long as we like, and the person sharing sees nothing. When they come back, their app is a new one (section 8) and reads suite 5, their old key opens the seal, and what is shared with them from then on is sealed to their new keys. **Nobody has to keep or make old keys for this:** the only thing that lags is the recipient's key, never their app. The other ways are worse. Sealing in suite 4 means every upgraded person goes on signing with their old key, and every new account is made with two sets. Refusing means "Maya hasn't opened HushOS in a while. Ask her to open it, then share again."
- **Suite 4 is only read** once both people are on version 3. A share made before Maya upgraded is signed by her old key, and today only her present one counts (`trustGranter`), so it would stop opening until her device sealed it again. So a seal from before her upgrade also holds under the ML-DSA key her upgrade link replaced: suite 4, or suite 5 if the recipient had upgraded first. That key is no longer in the pin. It counts because the link names it, and the link is signed by both keys that are pinned, which is as true for somebody first pinned after the upgrade. It stops counting when the pin moves on through a real key replacement. So nothing seals old shares again in the background: each gets the new form when it is next shared, or when the item's key changes.
- **A replaced key's seals end with version 1 signatures** (section 4). From that release a share by somebody on version 3, suite 4 or 5, no longer holds under the ML-DSA-65 key their upgrade replaced. The server counts how many are left first, as it does for the files, and what is left is sealed again before. A share by somebody still on version 2 goes on: it is signed by the key they have. In a family there is nothing to end: a folder key or a family key is taken only if it is the one the list names, whoever sealed it. So an old signature can't bring in another one, and dropping it would shut a grant that nobody has sealed again.
- **What a lying server can do** is say "she hasn't upgraded". Then a share is sealed with ML-KEM-768, as today. A device that has seen version 3 refuses version 2 (the rollback marks hold both numbers).
- **Families:** the family key goes to the larger sizes as soon as the first manager is on version 3, by itself ("How a family gets the larger key"). Members still on version 2 get it sealed to the key they have, as with shares. A person's upgrade changes their entry in the member list and needs their seals made again, by a manager's device. Until one comes online, that member goes on opening everything with their old, kept keys. The family's words come from its first key and don't change.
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

**So an app this old and an upgraded manager can't be in one family, and there is no way round it family by family:** the same old app raises the false alarm about her outside the family too. So older apps are turned away before the first version 3 identity exists, and **the lowest versions and the start are one step and not two settings.** A server that gives out version 3 refuses older apps in the same answer, and none can be set to do the one without the other.

**The new app's own words have to lead somewhere.** One day it will meet a list it can't check either, signed by a kind of key that came after it. It must not say "Open the family again, then try again." then, as 1.16.0 does, since that never helps. It says that HushOS has to be updated, on the family's page and on its closed folders, and the button does that. It can tell the two apart: a signature or a key of a length it doesn't know is an app too old, and one of a known length that doesn't hold is a list it refuses. The server has a say in what it shows, so the words never tell the person the family is fine. This belongs to the PR that upgrades the apps.

#### A family half upgraded

Every app in it is new by then, so each can check both kinds of signature. What differs is the keys people have, and what the list says of them.

| Who                                             | Signs with                                                                                    | Waits for                                                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Manager on 2                                    | The old key, as today, lists with members on 3 in them too                                    | Nobody                                                                  |
| Manager on 3, the list still has their old keys | The old key, which stays with the account, for one change: it puts their new keys in the list | Nobody. Their own device does it, before anything else in the family    |
| Manager on 3, the list has their new keys       | The new key                                                                                   | Nobody                                                                  |
| Member on 3, the list still has their old keys  | Signs no lists                                                                                | A manager's device, to put the new keys in. **Nothing stops meanwhile** |

- **The member who waits** opens every folder with the old keys, also a new folder key given out meanwhile, because it is sealed to the keys the list has. Sharing and writing go on. What only counts under the keys the list names (the record of a share, the folder's list of shares, a seal or a grant given to somebody) they go on signing with the old key, which stays with the account; the share itself is signed with the new one.
- **Everybody checks everybody.** The entry's keys, the link and the served keys say which key a signature has to hold under. A seal somebody made before upgrading goes on opening after the list has their new keys. Today's walk along replaced keys does that and has to follow upgrade links as well.
- **What the wait costs.** Until a manager's device has put the new keys in, everything the family seals to that member goes to the old ones: ML-KEM-768 with their old X25519 key. That is the key of every folder given out meanwhile, also the new one after somebody was removed. For a manager whose own device hasn't done it yet, it is the family key too. As far as anyone knows, nobody can open those seals today. What is missing is the larger margin the upgrade is for. It has no end date: if no manager opens HushOS for a year, it lasts a year.
- **It isn't made good afterwards either.** With the new keys, the member gets the folder keys sealed again to ML-KEM-1024. The seals from before stay on the server for the older identity, and whoever copied the database has them anyway. A folder key that was ever sealed to ML-KEM-768 is as strong as that until the folder's key changes.
- **No screen may say otherwise.** Today none names a key or a strength. The phones tell the person who waits that a manager's device updates their account the next time it opens the family, and the web says the family still has their old account until then. Both stay true. Where the security page speaks of the larger keys once they are on, it has to name this exception in the same place.
- **A member can be put back on their older keys,** by a server that lies and a manager who does it or presses Continue. An honest server refuses it. The other members' devices don't, for the reason in `docs/groups-design.md` 2.4: the same rule would stop false keys from being put right. Only the member's own device reports it, and no text may say that others would.
- **Two managers upgrade at once:** the server takes one list and the other device makes its change again on top.
- **Many people's keys may change at once.** A call carries at most 256 grants, as today, and a family may have 50 folders. So a call takes the new keys of five members, and eight need two. When five people's grants don't fit in 256 any more, the first list takes everybody's new keys at once and gives every folder a new key, and what doesn't fit is filled after it.
- **Left as it is: more than 100 managers with new keys at once.** A call also carries at most 100 seals of the family key (`MAX_SEALS_PER_CALL`), one for each manager whose keys change in it. Such a list is refused and changes nothing, by itself and with Continue. The limit is the same without version 3.
- **The family key** goes to ML-DSA-87 by itself, once the first manager is on version 3 (below). A family made by a manager on version 3 starts with the larger key.

#### How a family gets the larger key

A family key only changes today when a manager leaves, is removed or stops being one. Most families never see that, so they would keep an ML-DSA-65 key for good. So a manager's app makes the change itself, in the background. Nobody is asked, nobody waits, and no screen shows it.

**What it is.** The change that runs when a manager leaves, without anybody leaving: one signed statement from the old key to the new one, tied to the newest list, and the new key sealed to every manager. It goes to the server in one call, all or nothing. No list is written and no folder gets a new key, so nothing has to be sealed again and no upload is held up. The server has the route (`key-successions`), and readers take such a statement already. No app sends one today, so making it is new, in all of them.

**When it is due.** All of these, checked by the app from the list and not on the server's word:

- The family's key is an ML-DSA-65 one. Once it isn't, no app starts again, so nothing has to remember that it ran.
- The app's own account is a manager on version 3, and its present keys are the ones in the list.
- Nothing else is under way: nobody who left waits to be marked, no folder is getting new keys, and this device has no change to the family waiting to go out.

**Managers still on version 2** hold nothing back. The new key is sealed to the keys they have, and every app that is served by then can read a larger family key. They haven't opened HushOS since the start; when they do, their app opens the seal.

**A family key never goes back to the smaller size.** Once it is an ML-DSA-87 one, only another ML-DSA-87 one can replace it. That holds for a manager whose keys in the list are still version 2 as well: when another manager leaves or is removed, their app makes a larger key and signs the change with the family's old one and their own version 2 keys. Three rules say so:

- **The statement can't be written.** There is no form of it that leads from 87 to 65, so no app makes one, and no app and no server reads one.
- **The server takes an ML-DSA-87 key from a manager on version 2 only where it replaces another.** They have signed with the old one, so their app knows the size. The first larger key, for a new family or in place of an ML-DSA-65 one, has to come from somebody whose own listed key is ML-DSA-87.
- **So nothing has to be brought forward again.** The automatic change runs at most once in a family's life.

**Two devices at once.** Whichever comes first does it, right after its own new keys are in the list. The server takes a change only if it builds on the newest state, checks that under a lock, and keeps one statement for each family key. The other device drops the key it made and takes the winner's, which is sealed to it as well. It does **not** make its change again on top, as it would with any other change to the family.

An answer that got lost is no third case, and the device keeps nothing of the change before it sends it. If it had landed, the new key is there, sealed to the device's own account in the same call. If it hadn't, the change is still due and is made afresh, and should the first one arrive after all, only one of the two can land. If it is refused for any other reason, the device looks again the next time it opens the family, and shows nothing.

**What it doesn't do.** The start of a family's list stays signed by the smaller key, and a new device checks the list from there. The larger key counts from the list it was tied to on. And a server that wants to can hold a finished change back from some devices, which then can't check the next list. It can do that today with any list.

**What may be said.** The security page may say that a family's key is of the larger size only for families where it is. Until the last one has it, the sentence has to carry its condition: once one of its managers has opened HushOS since the start. The server can count the families that still have the old key by the length of the key it stores.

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
- **Two such changes are refused if the keys changed in between,** and the person does them again: creating a family, and letting somebody in who upgrades meanwhile. Nothing is built to carry them over. Neither may get stuck, and both have to say something a person understands.

#### Somebody invited, or let in, around an upgrade

- **The person invited upgrades before accepting:** nothing to do. An invitation names an address and no keys.
- **They upgrade between accepting and being let in:** the manager's device reads their keys when it lets them in, and a pin from before follows the link. If the change that lets them in was already under way (above), the manager lets them in again.
- **The inviter upgrades before the person is let in.** An invitation that makes somebody a manager counts under the keys the list has for the inviter, and along the link of their upgrade: the keys before it and after it count alike, whichever of the two the list names, if the link's signatures hold and it leads to the key served now. The inviter still has to be an active manager on that list. Keys they replaced themselves don't count: the person comes in as a plain member, Let them in says so first, and a manager can give them the role. The web passes the link; the phones don't yet, and there only the keys on the list count.
- **The inviter upgrades and invites at once:** their device puts its own new keys in the list first, and signs with those.
- **The manager who lets them in upgrades right after:** the list stays signed by the old key and holds.

#### Tests

- One family in both languages, over shared cases: a list signed before, at and after each manager's upgrade, checked from the beginning and from a kept list, by a reader on 2 and by one on 3.
- A list signed by the new key while the entry has the old one, and the reverse: both refused. A link by somebody else, or one the server made up, moves nobody's entry.
- Each pair of seals, and a folder key from before the upgrade opened after it, by its giver's signature and by the list alone. The folder key through a whole session, with the reader's identity upgraded in between: no test does that today.
- A list, a mark and a guard kept by 1.16.0 that stopped at an upgraded manager's list: the new app goes on from them to the newest list.
- The two changes refused above: neither gets stuck, and both say what to do. An invitation by a key the inviter has replaced themselves gives no role.
- A key change with 50 folders and eight members who all upgraded fits its calls, each full of the largest grants there are.
- The family key's own change: it runs once the first manager is on 3 and not before, also with another still on 2, not with somebody's leaving unmarked or a folder's key change running. Two managers' devices at once, and one manager's two: one lands, the other takes it and makes none of its own. The answer lost, and the app closed halfway. A manager who was on 2 all along opens the family afterwards.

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
- **`keyVersion` says which of that person's keys must hold:** their present ones, or a pair they have replaced, by the pin. Neither half is tried under any other. A record under a replaced pair reads "Signed with keys Maya has since replaced", as today, and now for both halves. A version 1 signature doesn't name a version. When a key change locks its record again, the change names the newest version whose Ed25519 key it holds under: an upgrade keeps that key, and whoever met the writer after it knows them by the later version alone.
- **`held`** is true if the device that locks a record again found the writer's signature good, by its own pins or the member list. A key change also carries records it can't confirm, and once version 1 is over nobody else can tell the two apart (see "Files from before").
- **A record locked again never reads as "Verified" by itself.** Its signature says who locked it, and that alone is no answer to who wrote it. So it has a word of its own, and one function gives a reader the three answers together: who wrote it, who locked it, and whether both hold the same thing.
- **History has only `written`,** and only an account signs it.
- **An entry of `listed`** is the SHA-256 of a version's id, object, suite, envelope digest, writer, `bytes` and the digest of its Ed25519 signature:

```
sha256(["hushos/drive/listed", 2, versionId, objectId, contentSuite, sha256(contentKeyEnvelope), writer, bytes, sha256(signature)])
```

- **`signature`** is the 64 bytes of the Ed25519 half, whatever version the record is. Where a key change locked the version again, it is that signature, and `writer` is whoever locked it. #688's list has all that is stored of a signature there, the head included, no `bytes`, and an account without a number as its writer.
- **`writer`** is as in the statement the signature is over: `["account", userId, keyVersion]` or `["link", linkId, generation]`. A version 1 signature doesn't say under which key version it was made, so its writer is `["account", userId]` alone.
- **A version nobody signed, or whose writer nobody can name any more, isn't on it,** as in #688's. It opens, and reads as on no list. Whose account is deleted after the list was signed stays on it: `listed` is kept as it was signed and is never made again, so the list holds and later key changes go on. In a personal drive that one version can't be found on it any more, which is said of the version and never of the list.
- **A version 1 list is signed by Ed25519 alone,** as names and versions are until version 2. The entry that names it is sealed under the file's key.
- **`unread` is refused on suite 4,** under a link's keys whatever the suite, and on any object uploaded by an account on version 3. So nobody can make a new file whose bytes aren't covered. A restored version keeps the `bytes` of the one it came from, also when that is an old suite 3 object.
- **Version 2 says hybrid.** A record with version 2 and one half is not valid. An app can't be talked into the older form: once a record is version 2, or its file is suite 4, version 1 is refused for it.
- **Who writes in the new form:** every account on version 3, always, and nobody else. There is no other switch, and no server can keep somebody on the older form once they have upgraded.
- **An account that began on version 3 never signed anything as version 1.** Its first identity says so, and its keys are pinned with it. So a version 1 record under its name isn't valid, from the first day. Only accounts from before the start have old signatures at all.
    - **It goes by the key, not by the account.** The pin names the keys (`onlyVersion2`, section 2), and in a version 1 record nothing counts under them, whether they are the present ones or replaced. So the rule is the same on every screen, and no server is asked. It holds for the keys that replaced a version 3 identity's too, also where the account began on version 2.
    - **What may be said of it in public:** "If the first keys HushOS saved for a contact were already version 3, a file signed the old way under those keys isn't accepted as theirs."
- **For the PR that reads suite 4 to settle:** whether a device refuses a version 1 change to an item it already has, by a writer it knows to be on version 3. An honest one is an upload begun before the upgrade, and nothing else.
- **All three kinds are leaves of the same tree.** A key change of 200 files with history is 600 records and 3 lattice signatures.

- **A suite this app doesn't know blames nobody.** The app can't build the statement, so it can't say the signature is wrong. It says HushOS has to be updated, as for a writer of an unknown kind.
- **What a row keeps.** A record's signature column holds 76 bytes instead of version 1's 64, so its length says which version it is and no older app takes one for the other. They are: `2`, the form (`written`, `saved`, `resealed`, `rekeyed`), the kind of writer (account or link), the `held` byte, the writer's version and, for `rekeyed` alone, the origin's version (four bytes each, the highest first, else zero), then the Ed25519 signature. Every number has one form here, and a reader builds the statement from them, so two languages can't disagree about one record: nobody has to send the text that was signed. Whatever copies a signature copies all of this with it.
- **An upload whose begin landed without an answer begins anew if the account has other keys by the time it asks again.** What it sends is signed by those, so the server doesn't take the two for one. Nothing is lost or there twice, and the room held for the first is free again once it runs out.
- **An account's id stays in the signer's own column.** When the account is deleted, that column is emptied, except in a family's folder. A link's id is in the signature, 16 bytes in front of the Ed25519 one (92 in all): no column has a place for it, and a link that ends takes nobody's name with it. So a kept record has no signer in its column exactly when a link signed it.
- **The lattice halves are kept apart,** by the SHA-256 of the Ed25519 signature: one row for each batch with its ML-DSA-87 signature, and one for each record with its place in the batch and the path to it. They are stored in the record's own transaction, where the row is written, so a write that is refused leaves none. They belong to the record and to no account, device or drive. A client asks for those it needs, 64 at a time, and the server says nothing about whose they are. A half that is missing reads "Couldn't check", never "Verified" and never "Unverified".
- **They are cleared up once a week.** A half that no record names any longer goes when it is a week old. The job goes by one list of the columns that hold signatures, reports included, and a test holds that list to the database's schema. Storing a half again renews its date.
- **Whoever wrote something and is gone can still be checked.** When an account that has or had version 3 keys is deleted, the server keeps its public keys, their version and the links between them (`drive_former_sealers`, as for a family share it sealed last) for as long as a record names it. So it does for an account that replaced its keys, whose version 1 records in a family's folder may be under the old ones. Nobody asks at the deletion whether there are any, since a share or a membership that let them write may be gone by then: the weekly job reads the records, and where none needs the keys they go with the first one a day after the account. The database holds to this itself, by triggers, whichever release deletes the account or runs the job.
- **A family's folder keeps who wrote each file and name.** The present signer and `written_by` keep a deleted account's id there, so that the key change that follows has a writer to keep as the origin. In any other drive they are emptied with the account: a reader has nobody to name there. Neither column has a foreign key. Triggers do both halves of it, whichever release runs: one empties the columns as an account goes, one holds the account's row while a write names it.
- **How a reader gets those keys:** `POST /drive/workspaces/:id/former-writers`, by up to 64 items and versions it can open, never by an account's id. It is told of everybody a record names whose account is gone, each person once: who wrote it and who locked it again since. For an item that covers what it is served beside it as well: the lists of its past keys, for a member what the work of a key change that runs has besides (the name of before it, the lists of past keys that go along), and for who holds the drive what `kept`, `kept/look` and `replaced` serve. A record it can't open is left out, and so is a writer who is still there; the answer doesn't tell the two apart. A reader holds the keys to the member list or to a pin of its own, as it does with any the server hands it.
- **And those of everybody else who wrote something:** `POST /drive/workspaces/:id/writers`. A pin holds digests, so the ML-DSA key itself always comes from the server, also of somebody whose share ended or who edits beside the reader in a drive that is neither's.
    - **It is asked as `former-writers` is,** and by the same rule: `{ nodeIds, versionIds }`, 1 to 64 together, items and versions the asker can open, and it covers the same signers of each. `400` for none or too many, `404` for a drive the asker can read nothing in, `429` over 120 a minute, which are counted apart from the other's.
    - **It answers in the same shape:** `{ people: [{ id, keyVersion, identityVersion, encryptionPublicKey, signingPublicKey, mlDsaPublicKey, kemPublicKey, keysSignature, links }] }`. Each person once, with the keys they have now, or the ones kept of an account that is gone, and every link between their keys, the oldest first. No name and no address.
    - **It doesn't mark who is gone:** they are answered like anybody else, by the keys that were kept. A reader who needs to know that asks `former-writers`.
    - **Left out** are the asker, a record they can't open, and anybody the server has no keys to check with: an account that is gone and had none kept, or one still on version 1. That accuses nobody. Such a record reads what the reader's own list or pin already says, else "HushOS can't tell who wrote this." in a family's folder (docs/groups-design.md 2.8) and "Couldn't check" elsewhere.
    - **A reader asks by what is on screen, never by whom it has or hasn't pinned,** or the server would learn whom a device knows. It leaves out only records that name nobody but itself.
    - **Nothing in it is trusted as it comes.** The keys count once the present ones match the member list or a pin, or a chain of links that all hold leads to them from there. A chain that ends anywhere else changes no pin.
- **Which version an account signs follows from its identity.** On version 3 it is version 2, both halves, at its present key version. On version 2 it is version 1. An app that was open while another device upgraded the account still signs version 1. It is refused as any signature under replaced keys is: 400, `bad-signature`, with `{ identity: "upgraded" }` beside it. Every released app takes that as a refusal, never as an item that is gone or a session that ended, and the web and Android read their identity again on it. An upload begun before the upgrade still finishes. So does a family's new folder, whose request goes again as the very same bytes with its member list (section 3): the name of its root may be in version 1 from an account whose upgrade replaced version 2 keys, and from no other on version 3.

**A version 1 statement over a version 2 record.** A member who is still on version 2 may have to give a file new keys that Sam signed in version 2. Their device keeps Sam's record as the origin and signs today's version 1 `rekeyed` statement, whose digest of the origin's signature covers all that is stored of it, head included. What a reader says of such a record:

- **Who locked it again rests on that member's Ed25519 signature alone.** So the record as a whole never reads better than a version 1 one does, whatever Sam's origin is: no "both halves" for it, and once version 1 stops counting (section 8) it counts as every version 1 record does then.
- **Who wrote it is Sam's own signature, judged by itself:** both of its halves, under Sam's keys at the version its head names, over the origin's envelope as it is kept. If one is missing, "Couldn't check". The member's statement never stands in for it, and says nothing about whether they had checked it: version 1 has no `held`.
- **That the origin opens to what is there now** is the third question, asked as it is today. Only all three together let the screen name Sam.
- **The other way round there is nothing special:** a version 2 `rekeyed` statement over a version 1 origin says which key version Sam's was checked with, and Sam's half stays an Ed25519 one.
- **What a link wrote waits** for the device of a member on version 3: version 1 has no words for a writer that isn't an account. So does a list of version 1 that would have a version by a link on it. Only that item waits. The others in the same batch land, nothing counts it as an item that doesn't open or sets it aside, and any member on version 3 finishes it, whether or not they manage the family.

One fixture file holds these arrays for both languages, with every form and both kinds of writer. Another has what a reader answers for each, also stated by hand. #686 and #688 point here and don't define their own.

### A list for each past key (#688)

#688 seals every past key of a file under its present one, and seals them all again at each key change: the ring. A list is signed once, when its key ends.

- **`keyId`** is the first 16 bytes of `sha256("hushos/drive/key-id/v1" || 0x00 || key)`. A device hashes the key it opened and compares. Another key would open none of the versions, whose records the list names, so 16 bytes are enough. The digest of the envelope, which was here before, would have broken at the next key change and protects nothing more.
- **There is no key epoch in it.** A file can have two keys at one epoch after a move. And no reader could do anything with it: the member list says who has left, not at which key epoch.
- **The key that opened a version decides which list it must be on,** never the `key_id` the server sent. Otherwise a planted version without one would pass as an old app's.

**The ring holds the list as well.** Somebody who has left still knows the keys of their time. With the server's help they could sign another list for one of those keys, with an added version dated last March. So each entry of the ring seals these under the file's present key:

```
past key || sha256(its list's statement) || sha256(the file's upgrade list's statement) || reserved       4 × 32 bytes, zeros for none
```

- **A key change copies the two digests and the reserved field as it finds them,** whatever lists the server shows, zeros included. The reserved field is for a later version, may say only what was true when the entry was first made, and is judged by nobody until then. It works out new ones only for an entry it makes itself, which is the key it ends, or a past key that wasn't in the ring yet: the list it signs, and the file's `upgrade` list if there is one. It takes that from the server only if the signature holds, the statement names this drive and this file with `close` `["upgrade"]`, and the signer is one who may make it. So a list the server hides for a while isn't lost.
- **The device that makes an `upgrade` list** puts its digest in the entries that are there already, in the same request.
- **A list is signed again only where the file's entry doesn't name it, or a version isn't on it,** when a manager's device compares what a member's key change replaced (`drive-design.md`, "What a member's batch replaced"). That its signer has left, deleted their account or has new keys since is no reason: the member list still has the keys. It is signed in the version of whoever signs now. **A list of version 1 is signed again in version 2 only where every version under its key came with its record:** the two versions' lines differ, so the device finds the record of each line it has to have and makes the new line of that record, which is on the old list or opens under that key. What it has no record for, or what version 1 has no word for (the stored bytes of a file in suite 4), makes the file wait until that can be told. **A list of version 2 is never signed again in version 1:** such a file waits for a manager on version 3 keys. A file that waits opens and is written as before, and a key change takes it along as it is.
- **For the PR that brings the `upgrade` list: a past key added later.** Until such lists exist, a key added afterwards to a file's older entries (#688) gets zeros for that digest. From then on, whatever adds one writes the file's `upgrade` list's digest in as well, taken by the rule above. Else its versions couldn't be confirmed once version 1 is over. A test of that PR adds a past key to a file that has the list.
- **A version under a past key must be on the list its entry names.** If its signature is version 1 and version 1 is over, it must be on the `upgrade` list its entry names as well. Zeros, no entry or another list: "HushOS couldn't confirm this version".
- **Who may sign:** a key's list, the drive's owner, or in a family anybody who is or was a member, since any member may run a key change. An `upgrade` list, only the owner, or in a family somebody who is or was a manager, whichever key the version is under.
- **No older ring fits.** Each file key has one ring, and the seal names the key's epoch. The only thing written into it later is an `upgrade` digest, and showing the ring from before that only makes versions unconfirmed. A device that has the present key never looks at the envelopes kept for a running change. A server that shows the whole file as it was before the change can do so, as it can today.

What it doesn't stop, and #688 should say so too:

- **Until the key change reaches the file,** whoever left knows its present key and could swap entry and list. That is as long as the server likes, years if it wants, since it hands out the work and can hold one file back.
- **Anyone else with the present key** (a viewer, somebody with a link) could seal an entry again for them, with the server's help. So could a member who runs the key change.
- **What they gain is a wrong date on their own work.** A version still carries its writer's signature, so none of this puts a version under somebody else's name. There is one exception: once Ed25519 is broken, a forged `upgrade` list by a former manager could. It needs one of the two ways above as well.

### Key changes, and what doesn't open (#679)

- **In a key change** the bytes don't change, so the same `contentRoot` is carried and compared. The writer's record stays as its origin, with its own lattice half, and the re-keying device signs a `rekeyed` statement that names it. It needs to check only the origin's Ed25519 half: a reader can still check the other, since it was kept.
- **What the server takes from an account on version 3,** in a family and in a drive of one's own: `rekeyed` alone, over the record whose writer is known, whoever that is. Not `written` beside it, nor in its place: who wrote something rests on what they signed then. `resealed` alone, where there is no writer's signature to keep or it is dropped. A name or a version that names nobody can be locked again as that, and never as one's own.
- **A name from before names were padded** is padded when its keys change, since the server takes no other. What is locked then isn't what anybody signed, so it goes as `resealed`, whoever's it is. That loses nobody's word: the server took padded names alone before it took the first signature, so no such name has one.
- **A record in version 2 is kept by everybody,** also by an account on version 2 keys in a drive of its own.
- **The version of a list follows from its signer's identity too,** and the work a key change is handed has the digests in the version its asker signs (`list: 2`; absent means 1). A list that is there says its own version by its signature's head.
- **A node signed in version 1 by an account that upgraded meanwhile is refused by itself,** with `bad-signature` and `identity: "upgraded"` on it. Those that landed before the upgrade answer `stale`. A client that sees it reads its identity again and signs that batch again.
- **A family folder's own change** goes with its member list as the very same bytes, also after the upgrade: the folder's own record may then be in version 1, if the list beside it is signed with the pair the upgrade replaced. No other record may.
- **A reported record is kept whole,** the writer's envelope and signature and the key that opens it with the re-keyer's signature, until the report is let go.
- **A carried part** (`metadata_unopened`, `file_versions.unopened`) stays byte for byte with its writer, signature and origin, as #679 has it. So a version 1 signature can stay for good on something that opens for nobody. The server must go on taking that.
- **A frozen item** takes no writes, so the pass below skips it.
- **`prev_metadata_*` and `drive_kept_names`** each need the new columns too, or putting a name back would put back half a signature. This is the likeliest place to miss.
- **`wait`**, #679's answer to a newer format, is what an app says when it meets suite 4 and doesn't know it. That is right: it never freezes one.

### Files from before

**None of this section is in the release that starts version 3.** It comes in a later one, before version 1 signatures stop counting. Until then they count as they do today.

- **Names and present versions: whoever wrote one signs it again**, on their own device, in the background: check the old signature, sign the new statement with `["unread"]`. In batches of 200. 20,000 files take 200 signatures.
- **Earlier versions aren't signed again** (#688, section 9). For each file with any, a device of the owner's or a manager's signs one list of all of them, whatever key each is under, with `close` `["upgrade"]`. 10,000 files with 200 versions each are 40 large signatures, not 7,800. The writer's own Ed25519 signature stays on each and is still checked: the list says "this was there", the signature says who.
- **Whoever is away doesn't hold it up.** In the last release before version 1 stops counting, the owner's device, or a manager's, signs for them: somebody who left the family, an editor who hasn't opened HushOS for a year. It takes only records whose verdict is "verified" or "seen" today, under that device's own pin of Sam or the family's member list, never under a key the server merely serves for him. Those get a `rekeyed` statement with `held` true, and Sam's own record stays beside it as the origin. Everything else, a key he has since replaced included, gets `resealed`.
- **What a reader sees on those:** the writer's name, as before, and in the details "Re-locked by Maya, who checked Sam's signature". That is Maya vouching, not Sam. While Ed25519 is sound a reader can still check Sam's half as well. After that Maya's word is all there is, so such a record never reads better than "seen", also for somebody who compared words with both. That covers a Sam whom Maya had only seen, and the server isn't told which it was.
- **Then version 1 is over, by the app's own code** (section 8). From that release on, no app signs an `upgrade` list, and none signs a version 1 record as `written`, or as `rekeyed` with `held` true unless the record already said so. Otherwise, once Ed25519 is weak, a dishonest server could slip in a forged old version and have it signed. A list closed by a key change never makes an old signature count, which is why #688's device may sign the digest the server gives it.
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

### What the server has, and what it answers

Built, with no client that writes or reads suite 4 yet:

- **The root is on the stored file's row** (`drive_objects.content_root`), and the list in a table of its own (`drive_object_hashes`), which goes when the stored bytes go and not before. A report that holds a deleted file's bytes holds its list with them.
- **A version of a suite 4 file is only ever checked with the root on the row of the file it points at.** The server takes no root from whoever signs, and a row without one is an error, never `unread`.
- **An account on version 2 can't write a new record of such a file:** no copy, no restore that writes one, no taking in, since its statement has no words for the bytes. The older restore, which only makes an earlier version the present one again, signs nothing, and that version's own signature goes on holding. It is answered `needs-identity-v3` before anything is written or counted. Its key changes go through, or a family with such a member couldn't remove anybody.
- **Views say `contentRoot`** for suite 4 and leave it out otherwise.

Every answer that says where a file is (one's own, shared, through a link, in a report, several at once, waiting to be taken in) has one shape. Suites 1 to 3 have `url`, as they always did. Suite 4 has no `url`:

```
pieces: [{ url, from, bytes }]        hashes?: Base64url        hashesLeftOut?: "ask-alone" | "none"
```

What a reader does with it, on every client:

- **It holds the pieces to this and refuses any other answer:** `from` and `bytes` are decimal strings, in order, without gaps, from 0 to `ciphertextSize`, and no chunk is across two pieces. It assumes nothing about how large a piece is, that all are equal, or how many there are below what the file's size allows. Today there is always one.
- **It passes over fields it doesn't know,** in a piece as well. The one `urlExpiresAt` is good for the whole answer.
- **`contentRoot` is what the server says. What counts is the root the signature holds with.** The list is checked against that one before the first chunk is opened, never the other way round.
- **The list comes only where it is asked for** (`hashes=1`, or `hashes: true` in a body). An answer about several files has at most 4 MiB of lists, the shortest first. Where one was asked for and isn't there, `hashesLeftOut` says why: `ask-alone`, the answer was full, and the file asked for by itself brings its list whatever its length; `none`, the server has none. Any other word is read as `none`. What waits to be taken in can't be asked for alone, so there the page ends sooner instead.
- **Thumbnails come without a list,** since the version's envelope has the thumbnail's own hash.

`contentSuites` in the server's capabilities still says 3 alone: it is what may be written, and uploads of suite 4 aren't taken yet.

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

**It was tried** against the Garage we run (v2.5.0), with the presigned addresses we use. The right hash is taken. A part that doesn't match is refused with 400, and so is an address used without its hash. One used with another hash gets 403. S3 documents the same. **R2 was tried since:** it holds a part to the SHA-256 that is signed as its payload's (`x-amz-content-sha256`) and to its MD5. So the server tries the forms when it starts and uses the first that its store holds to ([Checking uploads at the store](self-hosting.md#checking-uploads-at-the-store)). Where only MD5 works, the address is made for the MD5 and the device takes both from one buffer: every row of the table still holds but the second, where the device's word is left.

**What it costs**, for 8 MiB on this Mac, fastest of twelve:

|                                   | Web   |
| --------------------------------- | ----- |
| Seal, as today                    | 32 ms |
| Hash of the plain bytes, as today | 69 ms |
| Open again (new)                  | 37 ms |
| Hash of the sealed bytes (new)    | 4 ms  |

- **The web gets faster.** Today it hashes the plain bytes so that a resumed upload can tell whether the file changed. The sealed chunk's hash does that too: the same bytes seal to the same chunk. So the 69 ms go and 41 come.
- **Requests:** on the web a file of one part (up to 8 MiB) is sealed first and begins with its hash and its signature, so it needs no request more than today. A larger one asks for the address of each part once that is sealed, and those that wait meanwhile go in one request: about one for each part, where today one brings 64. 200 MB took as long as before, within what two tries differ, also with 100 ms more for every request. The phones seal first and still ask for 64.
- **The bucket has to allow one more header.** Our Garage script allows all. R2's rule on hushos.com must be looked at, by the owner, before the start. Self-hosters with their own store get a line in the guide, and the server tries it at start and says so.

**This holds at every size,** since a part is always one chunk (section 6). A file that changes on disk while it is read is stored as it was read, as today.

### Uploads

- **The signature moves from the start to the last chunk.** Today the version is signed when the upload begins, before a byte is read. Now the root is known once the last chunk is sealed, which is before that chunk is sent. So the signature goes with the request for the last address, or with the first request for a file sealed before it starts. An upload without one is never published.
- **After that the device isn't needed to publish.** Once the last part has landed, the server has all it checks, and can finish with the tab closed, HushOS locked or the phone asleep. The worker does that once the upload's time is over (`docs/drive-design.md`, Upload, 5), but for a move, or an upload whose device must first ask who can open the folder. Step 6 waits for the next time the app is open. The iPhone saves the signature with the parts.
- **Resuming: the server's list may forbid, and never permits.** One key and nonce must never go with two different chunks: the server would get the two contents combined, and could forge under that chunk's key. So the device keeps the hash of every sealed chunk, 32 bytes each, 4 KB for a gigabyte, written before it asks for the address. A resumed chunk is sealed again and compared with that. If it differs, the file has changed, and the upload starts over with a new key and nonce. It does the same if the journal is gone, or if the server has a hash for a part and the journal has none or another: then the journal is an old copy, from a restored profile, say. A server that lies about this can only make the upload start over.
- **An upload begun before the upgrade** finishes in suite 3, with version 1. The server takes it until it expires.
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

| What                          | Today                                                                                                                                                                       | Then                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| The upload window             | 24 hours from the start, whatever arrives                                                                                                                                   | 24 hours from the last part                                                                       |
| The server's size check       | At most 10,000 chunks, and the padded size                                                                                                                                  | The padded size, thumbnail included                                                               |
| `DRIVE_MAX_FILE_BYTES`        | 32 GiB by default, 80 at most                                                                                                                                               | No limit by default. The person's space is the limit                                              |
| Padding                       | A large file is rounded up by 1.6% at most, which counts as space                                                                                                           | The same: a terabyte by up to 16 GiB                                                              |
| The replica and evidence jobs | The replica: several parts at once, going on where it stopped (`docs/drive-design.md`, Backups). Evidence: one part at a time, and a file starts over when the worker stops | One object of 64 GiB at a time, each marked when it is done, and the bytes compared with the list |
| iPhone                        | Seals the whole file to disk before sending, and hands iOS every part at once                                                                                               | A few parts at a time                                                                             |
| Android                       | One chunk at a time in memory; starts over if the app is stopped                                                                                                            | Goes on where it stopped, before it may send files over 32 GiB                                    |

A terabyte in 24 hours needs 102 Mbit/s without a pause, so the window is the first real limit most people would meet.

### Downloading more than a browser can hold

Memory isn't the limit. Chrome, Safari and Firefox get the file through HushOS's service worker, chunk by chunk, straight to disk, and the page waits for each to be written. Only where that is off (some private windows) and the browser can't save a file directly does it fall back to memory, and there it stops at 256 MiB and says so.

The real limits in a browser are the disk, and that **the tab has to stay open: a dropped chunk is fetched again, but a download whose tab closes starts from the beginning.** At 100 Mbit/s a terabyte takes a day. For files that size people should use the Mac app, and the web should say so before it starts, not after ten hours. This is from reading the code; I have not downloaded a file of that size.

### May the hosted limit go from 32 to 78 GiB today, with no code change?

**No.** Nothing in the format stops it: the same suite, the same chunks, under 10,000 parts. What is around it does:

1. **24 hours, fixed.** 78 GiB needs 7.8 Mbit/s all day. Someone with 5 Mbit/s up loses the whole upload at the end of it. (32 GiB needs 3.2.)
2. **The replica job.** _Fixed since:_ a copy goes on where it stopped, four parts at once, and small files have a job of their own. As it was, every restart of the worker made a large copy start over, and newer files waited behind it. This section also said that the job's 30 minutes end a copy. They don't: the job is called failed, and the copy runs on.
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

`DRIVE_CLIENT_MINIMUMS` does it (426, "Update HushOS to keep using it."). Drive, families, shares, links and reports have always asked for it. What was missing:

- **The account's routes that hand out or take keys** ask for it as well: signing in and up, recovery, a new password, this account's identity, contacts, and the settings, where the contacts' keys are kept. An old app would meet Maya's keys there.
- **What never asks:** the session check, signing out, devices, approving a sign-in elsewhere, deleting the account. Nobody is signed out by an old app, and somebody whose only signed-in device is an old phone can still get in on the web. Notifications and billing touch no keys and don't ask either.
- **It is a setting,** and a self-hosted server may not set it. So the step that starts version 3 brings the lowest versions with it, in code. The setting can only raise them.
- **A phone that can't update** (Android 10, whose last version is 1.16.0) is out of HushOS for good. Those people have the web, and the app sends them there. At its sign-in it shows the server's sentence as it comes, so to an Android app the server names the browser too.

### Order

1. **Everything the web and the apps need is merged first:** reading version 3, and taking it, which an app does when the server says that it gives it out. No server says so, so nothing changes for anybody. We run it with a server of our own that does.
2. **The apps with it are out,** in both stores. Only then can somebody who is turned away update.
3. **The start:** the server gives out version 3 and turns away every app older than those, in one step.
4. **Each account upgrades on its next unlock**: one request, all or nothing. Two devices at once make the same keys, and the second is told it is done. Cut off halfway: nothing happened, or it is done. New accounts begin on version 3.
5. **From then on an account on version 3 writes the new form,** for files too. There is no second switch. A mistake in the writing is fixed by an app update, which is why each chunk is opened again before it is sent (section 5).
6. **An app that meets a server from before the start** goes on as before: the account stays on version 2 and writes the old form.

**Before any app writes suite 4, the comparison of replaced records has to know it**, on the web, in the core and on both phones (#809). It is what finds a file a key change got wrong and puts it back.

- **To an app that doesn't know the suite, such a file waits,** and is never put back.
- **An app that knows only part of it is worse off:** once the core takes the length of suite 4's envelope but can't open the record, it refuses the whole page, and every item on that page waits.

So all of it goes in with reading suite 4, in one PR (section 13, 8), and a test has a suite 4 file on a page beside others.

**Self-hosted servers** start with the server release that has the start in it. Its notes say at the top which app versions it needs.

**No writing in both forms.** It would double the data and leave the older form as the one a server serves.

### Going back, and letting go

- **The start can be taken back, for whoever hasn't upgraded.** No further account does then. Whoever has goes on working: every server and app since step 1 reads and serves both.
- **The lowest versions stay,** also then. One upgraded account is enough for an older app to raise the false alarm.
- **No server from before step 1 after the first upgrade,** and no database from before it either: a device that has seen its account on version 3 refuses an older identity.
- **An account doesn't go back** to version 2. Its earlier keys stay with it, sealed, so everything sealed to them opens. Whatever replaces its keys or wraps them again makes them in the version the account has. The server compares the two in the transaction that writes, with the account's row locked, and never goes by the switch there. That holds for "Start over with new keys" as well, which isn't built yet.
- **A sleeping account** stays on version 2 until it signs in, however long that is, and can be shared with all the while (section 3). Reading version 2 stays for that. If it comes back after version 1 signatures are over, its old files open but read "couldn't confirm who wrote this" (section 4).
- **Version 1 signatures** stop counting in a release of their own. The server's count decides when, not a date: once the pass is through and the owners' devices have signed for whoever is away (section 4). It has to be well before Ed25519 is weak: after that, an old record can't be told from a forged one. Carried and frozen parts keep theirs and read as Unverified.

## 9. What breaks if we are careless

| Case                                                           | What happens                                                                                                                                          |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| One old phone, everything else updated                         | That phone says Update. Nothing on it is lost, offline files open as before                                                                           |
| Shared with someone who hasn't opened HushOS since             | It works. It is sealed to their old key, which opens it when they are back                                                                            |
| An upload half done at the upgrade                             | Finishes in the old form                                                                                                                              |
| A family where only a member is online                         | Works. Their new seals wait for a manager                                                                                                             |
| A family key change running while a member upgrades            | The grants name the key version they were sealed to. The member opens with the kept old key; a manager's pass makes new ones                          |
| Master key changed during the upgrade                          | One of the two gets `stale`. A master key change wraps the version 3 seeds and all of the history again                                               |
| Recovery phrase                                                | Brings back the new seeds like the old, since they are wrapped the same way. Shown the old identity instead, the device makes the same new keys again |
| "Start over with new keys"                                     | Not built (`docs/devices-design.md` 3). Keys of the account's own version. No upgrade link, so contacts are asked: it must not look like an upgrade   |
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
- **An uploader with a fault put in**, one for each row of the table in section 5: a hash from another buffer in the middle, a wrong place, a wrong root, a chunk sealed with the wrong number or size, a byte changed on the way. None may publish. Against Garage in CI, and against R2 by hand before the start.
- **History:** a version on no list; on a list that isn't the one its entry names, signed by a former member; served without a `key_id`; a key change shown no list, or another, still carries the digest it found; an `upgrade` list for another file, or by a member who never was a manager; and version 1 on a list a key change closed.
- **Resuming against a lying server** that says no part has a hash, after the file has changed: the second chunk is never sent under the first one's nonce. The same with the journal deleted, and with one from before the last parts were sent.
- **Vouching:** an editor who never comes back reads as theirs after version 1 is over, and never better than "seen"; a record under a key the server made up for him, or one he has replaced, isn't vouched for; a device that starts after the end signs nothing but `resealed`, also when the server shows it a version 2 identity.
- **Large files:** the server's arithmetic at 64 GiB, one byte under and over, with and without a thumbnail, and at 1 and 10 TiB, all without the bytes; deleting, copying to the replica, reporting and restoring a file of three objects, with a small piece size in the test; and one real file of 100 GiB on R2 and on Garage by hand.
- **Shares:** from version 3 to version 2 and to version 3, and from version 2 to version 3; a suite 4 share by someone who has upgraded since; one signed by an old key that no followed link names. In the release that ends version 1: a suite 4 share under the replaced key is refused, the same one by somebody still on version 2 opens, and in a family a folder key sealed under a replaced key still opens, but not with another key inside.
- **The server's member list:** once its tables hold identities of version 3, a list that puts an upgraded member back on their version 2 keys is refused, as one that goes back to a replaced identity is today.
- **Copies:** a copy inside a drive moves no bytes and keeps the root.
- **Database:** #679's carry, freeze and put-back with version 2 records, both halves present after each.
- **Old and new together:** the last released app against the new server gets 426 on every route that needs its keys, sign-in and contacts included, and none on the session check or signing out. Run with 1.16.0 on both phones, with an upload waiting from before.

## 11. The weakest part

**The change-over is one step for everyone.** There is no soft version of it that doesn't show false alarms. Somebody whose phone hasn't updated yet has to before going on, and a phone that can't update is out.

Second: what checks an upload now rests on the store refusing a wrong part. Garage and R2, which holds hushos.com's files, do, each in a form of its own. At a store that checks MD5 alone, one row of the table in section 5 falls back on our own code being right.

Third: no phone has been measured and no real drive listed. Section 4 says what that can and can't change.

## 12. Decisions for the owner

1. **Follow a contact's upgrade silently, with no notice?** Recommended: yes. It is proven by the keys already checked, and a notice for every contact in one week would teach people to ignore the one that matters.
2. **87 for files as well, sent only when needed?** Recommended: yes. In every row it would make a list of 20,000 files 201 MB. Kept apart it costs next to nothing there. The other way, 65 for files, saves about 1.4 GB per million files and means a second key for everyone.
3. **Turn old apps away.** Decided: yes, in the step that starts version 3, once the new apps are in both stores (section 8). Without it, people see false warnings about each other.
4. **Leave the bytes of existing files unhashed?** Recommended: yes. Hashing them means downloading everyone's whole drive. The security page says from when it holds.
5. **No limit on a file's size but the person's space?** Recommended: yes, after suite 4, and with the web sending people to the Mac app for very large ones.
6. **Leave the hosted limit at 32 GiB until then?** Recommended: yes. If larger files are wanted sooner: fix the upload window and the replica job, then 64 GiB.
7. **Keep the chunk at 8 MiB and store very large files in pieces of 64 GiB?** Recommended: yes. Nobody sees it. The other ways cost memory, or the check that a file arrived whole.
8. **When do signatures of the old kind stop counting?** Decided: in a later release, when the server's count allows it, and on no fixed date. Whoever hasn't opened HushOS by then keeps every file, but their old ones say "HushOS couldn't confirm who wrote this" until they are saved again.

## 13. Order of PRs

**Accounts and families.** Merging any of these changes nothing for anybody.

1. **Sizes from one table, larger keys in both crypto libraries, the upgrade and its links, the server's side, shares and reports.** Done, but for the phones' half of shares and reports.
2. **The phones take a member's new keys into the member list,** and let somebody back in with Continue. In a family run from phones alone, the first upgrade would otherwise stop every change of the list that gives folders new keys, a removal included.
3. **Every app opens, keeps and signs with its own version 3 identity,** the web and then the core, both phones and the Mac. Until then an app reads other people's version 3 keys but can't open its own account once another device has upgraded it.
4. **Families with version 3 members** (section 3), the web and then the rest: the family key and folder grant seals, the family key's own change to the larger size, and its size when a family is made. **An upgrade alone must end no share of a family's.** The record of a share to somebody outside the family names the digest of their X25519 and ML-KEM keys. Once they upgrade, the server serves the new keys only, and the next key change would find that the record names others and end the share. The upgrade link proves the old X25519 key but doesn't hold the old ML-KEM one. So for a share with a record, a key change is given the keys that record names, as long as an upgrade is all that replaced them, and seals to those again. It needs no trust: the record's digest says whether they are the right ones. The share gets the larger size when it is made again.
5. **The account's routes ask for the lowest version** (section 8). It asks for no more than the setting does.
6. **The upgrade itself,** on the web and in the apps, when the server says that it gives out version 3; new accounts; the compare screen.

**Files.** Before the start as well, so that an account that begins on version 3 never writes the old form. Every account on version 3 uses them, and nobody else does.

7. **Statements version 2:** the one form for names, versions and history, writer kinds, `rekeyed` in personal drives, the tree, the second table and its route, the digests in #688's ring, the columns on #679's rows, report snapshots.
8. **Suite 4, reading and writing in one:** the list and its route, the comparison of replaced records on every client (section 8), checked reads for previews, video, downloads and the Mac's file system, addresses made for a hash, opening again before sending, signing with the last chunk, the journal of sealed hashes, the server's check of the root. Reading it has to be in every app that is served before anybody writes it.
9. **Files in pieces:** the server's side, addresses for reading, the upload window, the replica job. Then the size limit goes.

**The start:** the server's answer and the lowest versions in code. Nothing else, and nothing in the apps waits for it.

**Later:** old files signed again by whoever wrote them, the owner's pass for whoever is away, the `upgrade` lists (with their digest in past keys added later, section 4), and then the release in which version 1 stops counting, for files and folders and for shares under a key that an upgrade replaced (section 3).

Edit links (#686) can be built on 7. "Can add files" needs nothing here but the place in its box.

The security page, `docs/drive-design.md`, `docs/integrity-design.md` and `docs/identity-pq-design.md` change with the PRs that make them true, and not before.
