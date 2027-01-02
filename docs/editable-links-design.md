# Links that let people edit or add files

Status: **decided, 22 December 2026** (section 16). Of section 15, steps 1 (#705), 2 (#820) and 3 are built, behind a switch that is off. Nobody can make such a link yet. The formats of "Can add files" are in section 17. **Section 19 (28 December 2026) says how a family's folder takes files in, section 20 what the maker of a link can choose.** Of 19 the keys are built: the document, the pin and a sent file's ids, in the web's worker and the core, with nothing on screen and no server route. Nothing of 20 is. All of 19 and the first two choices of 20 come before the switch goes on. Where sections 11, 15 and 16 say that only the maker's devices do it, that holds for My files. Read against main at `0e23a1387`. Where versions are concerned it follows `docs/version-history-design.md`. It builds on `docs/drive-design.md` ("A link is a share without a grantee"), `docs/integrity-design.md`, `docs/editing-design.md` and `docs/family-sharing-design.md`.

The weakest parts, first:

- **View and edit are not separated by keys.** Whoever opens a folder to edit it holds the same reading key as someone who may only view it. What separates them is a signing key and the server's check.
- **Everyone on an edit link is one writer.** Nobody, the owner included, can tell two visitors on the same link apart, and there is no proof of who they are.
- **A file sent to an "add files" link is not in the folder until a device that holds the link's key is opened**: in My files one of the owner's, in a family's folder any member's (section 19). That is the price of making "can't see what's here" true without trusting the server.

Edit links also can't ship yet: they need three pieces of work that are designed or in progress (section 15). "Add files" needs none of them and can go first.

The rule everything here is held to: **nothing a link does may take something of a person's with it.** Section 8 goes through each act.

## 1. Three kinds of link

| Kind              | What the visitor can do                                          | What the visitor sees                        |
| ----------------- | ---------------------------------------------------------------- | -------------------------------------------- |
| **Can view**      | Browse, preview, download, keep a copy. Today's link, unchanged. | Everything in the item                       |
| **Can edit**      | All of that, and add files, make folders and change files        | Everything in the item                       |
| **Can add files** | Send files into a folder                                         | The link's title, and what this browser sent |

- "Can view" and "Can edit" exist for a folder or a file. An edit link to one file edits that file only.
- "Can add files" exists only for a folder.
- A link can go from view to edit and back (section 6). "Can add files" is a different thing underneath and never turns into the others: make another link.
- Only people who can make a link today can make these. Someone a folder is shared with as an editor can't, as now.

### Is "add only" true by keys?

**Yes.** The visitor is never given a key that opens the folder, so neither a modified page nor the server's help shows them anything in it. Compare the shortcut of handing out an ordinary link and having the page hide the listing: there, one request with the browser's console open lists the folder. We don't build that.

Two things the server still decides: whether a file is accepted, and whether it is handed on. It can lose or hold back a file someone sent. It can't read it, or make one up.

## 2. What exists, and what is reused

| Need                                   | Existing mechanism used                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| The link itself                        | Token in a header, secret in the fragment, Argon2id password, `linkKey` (`packages/crypto/src/drive/links.ts`) |
| Sealing to someone with no account     | The report's anonymous hybrid seal, suite 3 (`docs/identity-v3-design.md` 3)                                   |
| Publishing a finished upload elsewhere | Attach: an upload that lost a race is published as a new file under fresh keys, without another upload         |
| "Came through a link" signatures       | The saved statement forms, whose last field is `"link"`, and their neutral line in Info                        |
| Two people saving at once              | `expectedVersionId`, and Save on top / Save as a copy / Open theirs                                            |
| Vouching for a link in a family        | The share record, hybrid signed, with grantee `link:<id>`                                                      |
| Shutting someone out                   | Refuse at once, then the key change                                                                            |
| Undoing                                | Trash, and earlier versions as `docs/version-history-design.md` keeps them                                     |
| A short-lived proof held by the client | The server-sealed cursor (`packages/db/src/share-cursor.ts`)                                                   |

New: the pass and the maker's record (section 17), the writing key, a link as the writer of a signed record, the waiting list of sent files, and one check that asks whether something is the link's alone (section 8).

### Apps already released

A released app can end a link it doesn't know, today. The device that changes a folder's keys is given every link on it to seal again. One it can't open it reports as unsealable, and the server ends it. Then the server ends every link still under the old key, the ones the device left out included (`rotateNodeIn`). So a new kind of link in `drive_links` would be gone after the first key change by an older phone.

No app update can fix that, since the apps are already out. It is fixed on the server, and **nothing has to ship in the apps first**:

- **"Can add files" links are never in `drive_links`.** They have a table of their own. They hold no key of the folder, so a key change has nothing to do for them, and no released app is ever told of them: not in its work, not in the clean-up, not in its lists. They are not in the owner's sharing ledger or a family's sealed list either.
- **Edit links are in `drive_links`, with a role**, since a view link can become one. A device asking for a key change's work says which kinds of link it knows. One that says nothing is taken to know view links only. An edit link is then left out of its work, and out of both ways of ending links. It is **paused**: it opens for nobody until a newer device seals it for the new key: the owner's in My files, any member's in a family (section 6).

From reading the code on main, not from running a released app: both phones keep fields of the sharing ledger they don't know when they save it, an unknown notification reads "New activity in HushOS", and an edit link opened in an older app is an ordinary view link there. Turning one off from an older app works.

## 3. "Can add files"

### Making the link

The maker's device:

1. Makes a 32-byte seed, and from it a key pair: X25519 with ML-KEM-1024. It also makes a random 32-byte `blind`.
2. Computes the fragment's secret from them, instead of picking it at random:

    ```
    secret = SHA-256(encode(["hushos/drive/request/secret", 1, linkId, workspaceId, blind, sha256(publicKeys), pin]))
    ```

    `pin` is 32 zeros in My files. In a family's folder it is a digest that names the family's signing key (section 19).

3. Seals `blind || publicKeys || pin` under a key derived from `linkKey`, and the title under a second key derived from it.
4. Seals the seed, with what it needs to show the address again and to change the password, under a key derived from its settings key, the way the rollback marks are.

The address is `/add/<token>#<secret>`, not `/s/`. Released phone apps open every `/s/` link themselves and would say this one doesn't exist. They leave `/add/` to the browser, so it works on every phone from the first day. What is done for `/s/` to keep links out of analytics, search engines and referrers has to be done for it too.

A visitor's page opens the box, computes the secret again, and refuses if it isn't the one in the address. So **the address itself names the keys files are sealed to.** The server can't swap in its own, even with the help of someone who holds the link. And since the server never sees the public keys, it can't make up a file either.

The password works as today: it is part of `linkKey`, so the box doesn't open without it. Changing it seals the same box again; files already sent still open.

### Sending a file

The visitor's device makes a random drop key and seals it to the public keys: the report's construction (suite 3) under its own label, with the workspace, link, drop and object ids bound in. Under the drop key go the file's metadata (name, type, dates), the sender's name if they typed one (section 4), and the whole version record: content key, exact size and thumbnail length. The size has to be there. The server knows only the padded one, and without the exact one the file can't be opened (`sealVersion` and the chunks' context both need it). The bytes are uploaded as any file's are, in the same content suite, padding included.

No signature by the visitor is stored. It would prove nothing the seal doesn't: that the sender had the link.

### Taking files in

A completed upload doesn't publish. An upload row needs a file to belong to (`drive_uploads.node_id`), and here there is none yet, so sent files have a table of their own: link, visit, object, the sealed drop, and a state. Received, a file counts towards the owner's space, never expires on its own, and is listed only to whoever holds the drive the folder is in.

A folder holds nothing deeper than level 64, so a link needs a folder with room for one more level, and the folder must keep that room while files wait. Making the link raises the folder's `height_bound` as a file in it would (`raiseHeightBounds`). Every move of it, or of a folder above it, is then checked as if the file were already there.

When a device that may take in is unlocked with HushOS open (the maker's in My files, any member's in a family's folder), it takes each file in:

1. Opens the drop, and checks the name with the ordinary name rules. The size and thumbnail length must give the stored object's size and chunk count (`ciphertextSize`). That isn't enough: sizes are padded, so 8,500 bytes and 8,000 bytes with a 300-byte thumbnail are stored alike. So it also fetches the last chunk, at most 8 MB, and opens it. Every chunk is bound to the content key, the exact size and the chunk count, so one that opens proves the record is right. It doesn't prove the chunks before it. A file broken further in says it is damaged when opened, like any damaged file, and since its name opens it can be deleted and holds up no key change. Unknown attributes are dropped: a visitor doesn't get to set a colour or a tag.
2. Makes a **fresh node key**, wraps the content key under it, and publishes it as attach does for an upload that lost a race: a new file in the folder, no bytes moved. The sender keeps only the content key of the bytes they sent, which tells them nothing new. They can't rename the file or follow what happens to it. The file's id and its version's come from the drop (section 19).
3. Signs both records with the existing saved form, so shipped apps already read it (they say it was saved from a link). Info in new ones says it came through a link. Neither says that whoever took it in wrote it.

A drop that doesn't open is kept aside: "1 file couldn’t be added", with Delete. One that only a later version of HushOS knows how to open is kept aside too and says so ("Update HushOS to add this file."), and each round tries it again. One whose name breaks the rules is added as "Unnamed file". If the file is fine and the folder can't take it, whatever the reason, the choice is **Choose another folder** or Delete. It never enters the folder, so it can't hold up a key change. Names that clash get the ordinary number.

Taking in is idempotent: two devices at once publish one file (the drop's row is locked, and the second finds it gone). A drop whose object is already in the drive isn't taken in again, whatever the server says (section 17).

If the folder is in the Trash, the link opens for nobody and what waits stays waiting. The Trash’s 30 days don’t end for such a folder, nor for one it is in: it stays, and takes up its room, until it is put back, nothing waits any more, or somebody deletes it forever. Its row in the Trash says so, with how many wait, to whoever may delete it. Deleting the folder forever deletes what waits too, and the confirm counts it.

**What this costs.** In My files, others in the folder see the file only once a device of the owner's has been opened. The owner sees "Adding 3 files" as soon as it is, and a notice says files have arrived (section 10). In a family's folder every member sees and opens the file at once, taken in or not. Only people outside the family wait, until any member's device has been opened (section 19).

**Key changes don't touch it.** Nothing the visitor holds opens the folder, so stopping the link needs no key change: the server refuses, a device takes in what waits, and the seed is deleted.

**What the sender sees.** The title, "Add files", a field for their name, and progress for what they send. Below it stands what was sent from this browser before (section 20). Nothing on the page says whose link it is, unless the maker wrote it in the title. They can't withdraw a file: the server couldn't tell its sender from anyone else with the link.

Somebody who reaches a limit for an hour reads when they can go on, "You can send more in 40 minutes.", and the files they chose stay chosen.

## 4. "Can edit": the writing key

### Why the token isn't enough

Today the token alone gets the ciphertext, and the server can't check the password: the visitor's device just fails to open the box. For reading, that is fine. For writing it isn't. The token is in the path, so it goes wherever a path goes: a proxy's log, a link scanner, a chat app fetching a preview. If it allowed writes, a leaked path would be enough to fill someone's space with rubbish.

So a write needs a key that only the whole address, and the password if there is one, can give:

```
Ed25519 seed   = KDF(linkKey, "ed25519", generation, token)
ML-DSA-87 seed = KDF(linkKey, "ml-dsa-87", generation, token)
```

The token is in there so that the keys stand for the whole address: whoever signs for them has signed for the address too, and nobody can put another token beside the right secret and have an address shown that leads elsewhere (section 6).

`KDF` and every other format is in section 18. The server stores the public half. A new **generation** starts when the link is made, when its password changes, when it gets a new address (section 11) and when it is turned from view to edit. Earlier generations' public keys are kept, marked ended, so old records can still be named. **Every end of a generation comes with a key change** (section 6), a new password included. That is what gives one rule for which signatures still count.

"Can add files" needs no writing key: nothing a visitor signs is stored there, so there is nothing for anyone to check later. The page only has to show the server that it holds the whole address and the password. It sends a **pass** made from `linkKey`, of which the server keeps a hash (section 17).

### Who vouches for it

The server can't be the one to say which key belongs to the link, or it would name its own.

- **My files.** The maker's device signs, hybrid: `["hushos/drive/link-writer", 1, workspaceId, nodeId, keyEpoch, linkId, generation, keysDigest, granterUserId, granterKeyVersion]`. People the folder is shared with check it against the maker they already trust. The owner's own devices go by their sealed sharing ledger, which records the link's role and generation.
- **Family folders.** The share record that exists, with role `editor` and the digest of the writing keys as `granteeKeyDigest`. Shipped clients and the server refuse exactly that today (`family-shares.ts` requires role `viewer` and an empty digest for a link), and an old client could end a link it refuses. So every client reads it one release before any writes it.

`keyEpoch` is there so a stopped link's statement can't be replayed: after the key change it names an old epoch. So a key change in My files has to renew the statement of every link that goes on, when another share on the folder is stopped, say. The maker's walking device signs it for the new epoch in the batch that carries the link's envelope, and the two are stored in one transaction. If an older device of theirs walks, the link is paused until a newer one has done both. (The family record names no epoch and needs no renewing.)

The epoch helps a reader who can see the linked folder. Someone who was only given a folder inside it can't tell, and has the server's word. The family record has no epoch, so there too it is the server's word until the family's sealed list of shares says the link ended.

### Who signed a change

A link signs the same statement as a person, in the one form that every signed record in Drive uses (`docs/identity-v3-design.md`, sections 4 and 7). Its `writer` field is `["link", linkId, generation]` where a person's is `["account", userId, keyVersion]`. The kind of writer chooses the keys and the context string, so **a link's signature never verifies as a person's**, whatever the server says about the row. This design has no statement or domain of its own for names and versions. In the row, the signer column stays empty and `writer_link` is set.

A new verdict, `by-link`:

| Where                         | What is shown                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| The row                       | A small neutral "By link"                                                             |
| Info, version list            | "Changed by someone with the link" or "Added by someone with the link", with the date |
| Anything that fails the check | "Unverified", as today                                                                |

- Being signed in changes nothing. The link's requests carry no session, on purpose. For a name that is proven, share with the person's account.
- The owner holds the secret too, so could write as "someone with the link". The verdict says no more than that it came through the link. It isn't evidence against anybody, and no wording may suggest it is.

### A name the sender types

**Decided, 22 December 2026.** The page asks for a name, and it may be left empty. The first version of this note had no such field, because a name reads as proof. So every place that shows it says what it is:

- **Sealed.** It travels with the file under the drop key, and is kept in the file's sealed attributes. The server never sees it, nor that there is one.
- **Always with its mark:** "Erik, by link". The mark isn't cut off when the name is long, and there is no picture, no contact's card and no link to a person. If it happens to be a contact's or a family member's name, it reads the same: "Maya, by link". Without one: "Someone with the link".
- **Limited:** 60 characters, after the ends are trimmed. Control characters, line breaks and characters that change the direction of text are refused by the page, and again by the device that takes the file in, since a changed page can send anything. A name that breaks the rules is left out, and the file is added.
- **Seen by whoever can open the file,** now or later. The page says so (section 10).
- **Kept by what is made from the file.** A new file made in HushOS from one that came through a link, taken out of an archive or converted, say, carries the link and the name too, whatever its kind, and a third attribute that says it was made. Info then says who made it, and "From: Erik, by link"; its row says "From Erik, by link". A copy in the drive is still the sent file and says what that one does. Made from several files, it is marked when all of them came through the same link, with the name when that is the same too. Of a mix only a zip is marked, since it can hold a program, and without a name. A folder that unpacking makes isn't marked. To the server these are the maker's own files: undo, reports and the count go by its rows, never by the attributes.
    - **Limits.** The mark is lost when a file leaves HushOS and comes back, or is unpacked in Files or Finder. Of a tool that takes several PDFs at once, every result is judged by all of them: a page that came from the sent one alone may have no mark.
- **Gone when the page is closed,** unless they tick "Remember my name", which is off. It is then kept in that browser, for these pages only, and never sent to us in the clear.
- Two people on one link can type the same name, and an editor of the folder can write one into a file's attributes. It is evidence of nothing, and no wording may suggest it is.

An edit link asks the same. There the name travels with the version it was saved with, sealed under a key of its own and never signed (section 18).

### The maker's note

**Decided, 22 December 2026.** When making a link, of any of the three kinds, the maker can write whom or what it is for: "Erik, tax papers". It is theirs alone, may be empty, and can be changed later. **Whoever opens the link never sees it**, and nothing on the link's page names the maker.

View links have no such field today, so they get it first, by itself (section 15).

- **Sealed under a key from the maker's settings key** (section 17), so neither the server nor anyone else can read it. Not under the item's key, as the link's address is: everyone who can open the item has that key, visitors on the link included, and with the server's help they could read it. And not in the sharing ledger, which shares a document of 64 KiB with the pins of every contact: a few hundred notes would leave no room to check a new contact. The server sees that there is a note, never how long it is.
- **Where it is shown:** first in the link's row, in the share sheet and in Shared by me, in all apps; and in Info of a file that came through that link, "Added through your link “Erik, tax papers”". That says which link it was and not who. Never "through Erik's link".
- **It goes with the link.** When a link ends, the server clears everything it holds of it but its ids, who and when.
- **A file that came in through the link keeps a copy**, for as long as the file is there, so its maker can still see later whom the link was for. The device that takes the file in puts the note, as it reads then, into the file's sealed details beside the link's id. Everyone who can open the file can read those details, so the copy is sealed for the maker inside them (section 17): others can tell that there is one, and can't read it. Changing the note later leaves the copies as they are.
- **In a family folder, only the maker reads it.** Managers see the item, the kind, who made the link, its dates and its use, which is what they need to end it or to ask. The note says who outside the family somebody deals with. For managers to read it, it would have to be sealed to each of them and again whenever one changes. The field says "Only you can see this".
- It isn't tied to a key epoch: a key change, by an older app too, leaves it alone. A released app shows the link without it and keeps it.

### With the coming file signatures

The statement in that form is hybrid and covers the stored bytes. Edit links wait for it, so only one format of link signature is ever stored. Taken-in files are the maker's records and follow whatever the maker's device signs, in the `saved` form.

### In a key change

Which link signatures count depends on where the record is:

| Record                                                             | Counts as "by link" when its signature holds under the generation it names, and                                                           |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A name, or a version under the item's present key, generation live | nothing more                                                                                                                              |
| The same, generation ended, the key change hasn't reached it       | nothing more. The server has refused writes since the end, and the walking device looks at each one now                                   |
| The same, generation ended, under keys from after the change       | never: Unverified                                                                                                                         |
| An earlier version, under a past key                               | it is on the signed list that closed that key (`docs/version-history-design.md` 4). Whether the generation has ended since doesn't matter |

The last row is what keeps history honest. A key change carries only the present version, so earlier ones keep the link's own signature for as long as they are kept. The signed list says they were there when the key was closed.

The walking device signs a present record that counts as `rekeyed`, with the link as the origin's writer. The link's own signature is kept beside it, so a reader can still check which link wrote it, and the device vouches only for having checked it. It checks both halves of the link's signature, since the generation may have ended by the time anyone looks. A record that doesn't count is `resealed`, so Unverified, as now. `saved` is left for a file a person took in or saved from a link.

Family folders write `rekeyed` records already, so no exception is needed for a manager who re-keys what a link wrote. Personal drives don't yet, and must before edit links ship. A shipped client that doesn't know links re-seals the record as Unverified, which is honest and loses the marker. That is why reading comes a release before writing.

## 5. What the server checks on every write

A visitor first shows that they hold the address and the password. For an edit link the server gives a challenge and the page signs it, with the link's id, under the writing key. For "Can add files" the page sends the pass (section 17). The server picks a random **visit id** and returns a sealed ticket good for 30 minutes, which holds link, generation and visit. Then, on begin, complete, attach, new folder, trash and rename alike, inside the transaction:

1. The token's hash finds a link that isn't turned off, paused or past its end date, by the server's clock.
2. The link's kind allows this action, now, not when the ticket was made.
3. The ticket is this link's and names its latest generation.
4. The item is inside the link's item: walk up to it, as reads do. Not in the Trash. The link's own item can't be renamed, moved or trashed.
5. In a family: the family still allows it, and neither a removal nor a paused member holds its edit links (section 11). Whether the maker is still a member isn't asked.
6. The link's allowance, item count and open uploads; then the owner's or family's space.
7. The folder isn't being given new keys (409 `rotating`), the epoch is current, the version is the one the edit started from. A new folder is at most 10 below the link's item.
8. The record's signature holds under the stored public key, over a statement naming this link. The visitor can't choose the signer: a record that names a person is refused.
9. For a rename or the Trash: the item is the link's alone (section 8), looked at under the drive's lock in the same transaction.
10. An upload belongs to its visit. Another visitor can't add parts to it, finish it or cancel it.

**All of it again at completion.** An upload that began before the link was stopped doesn't land after it. Its bytes are released.

Inside `packages/db`, every write takes `userId` or `writer` as an id today. It becomes `{ user } | { link, generation, visit }`, and each function says which it accepts. Restoring, deleting forever, moving, sharing, making links, reading the change feed and key changes accept only a user, by type. A route for a link never takes a user from a cookie.

### What binds what

| Part               | Bound by                                                                |
| ------------------ | ----------------------------------------------------------------------- |
| The secret after # | Keys: no box opens and no writing key exists without it                 |
| The password       | Keys, the same way. Changing it ends the old writing key                |
| The kind of link   | "Can add files": keys. "Can edit": the maker's signature and the server |
| The end date       | The server's clock only. A dishonest server could keep a link going     |
| Turning it off     | The server at once, then the key change                                 |

The end date could go in the maker's signature, but a reader has only the server's word for when something was written, so it would look like a protection and be none.

## 6. Changing and stopping a link

| Change                 | At once                                            | Keys                                                                                                                                                           |
| ---------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| View to edit           | New generation, signed by the maker. Same address. | None. The confirm says that everyone who has the link can now edit.                                                                                            |
| Edit to view           | Every write refused, open uploads released         | Key change. The link is carried over as a view link.                                                                                                           |
| Edit, turned off       | Refused for reading and writing                    | Key change, as today                                                                                                                                           |
| Edit, password changed | New generation. The old password writes nothing.   | Key change, new for edit links. It also shuts the old password out of reading what comes next.                                                                 |
| Edit, new address      | New generation. The old address opens nothing.     | Key change, as for a new password. In a family folder (section 11).                                                                                            |
| Add files, turned off  | Refused                                            | None. What waits is taken in, then the seed is deleted.                                                                                                        |
| End date passes        | Refused                                            | None today, and none for view or add files. New for edit: the worker ends the link as of that date, within a minute, and notes that its item is owed new keys. |

Changing from edit to view, or changing the password, needs the key change so that signatures of the ended generation stop counting. It is slow for a large folder, and the person waits for nothing: the refusal is immediate.

A stopped link stays stopped. There is no "turn on again", because the address may have been the problem.

One hole to close with it: `secretEnvelope` keeps the link's secret sealed under the item's own key, so the owner can show the address again. The server gives it only to members, but a server working with anyone who can view the item could open it, and for an edit link that yields the writing key. So the secret of a link that writes, with its token and stretched password, is never under the item's key:

- **In My files** it is in a record under a key from the maker's settings key.
- **In a family folder** it is in a record under a key from the family folder's own key, which only members have. Somebody one item is shared with doesn't have it, nor does a view link's visitor. The record names no account: the link is the family's, whoever made it (decided 28 December 2026, section 16).

Both are bound to the item, the link and its generation, and to no key epoch of the item.

**Any member's device can seal a family's edit link for new keys**, and resume one that an older app left out. It needs the record and the item's new key, and nothing of the maker's. Until then the link is paused: visitors read "This link isn’t available right now." In My files only the owner's devices change keys, so there it is one of theirs. Every member can also copy the address again, as with a family's view link.

**What the family's record proves.** That it opens says only that somebody with the folder's key sealed it: any member, or one who has left and still has an old key. It doesn't say who. A device that believed it could seal the item's new key for a stranger's secret, and hand that stranger the folder. So the check that counts is another one, and it is part of opening:

- the link has a share record somebody in the family signed, that verifies, and that is on the folder's signed list for this very item;
- the secret, the token and the password in the family's record make the very keys that record names.

If not, nothing is given out, and the link stays paused: a device that can't open the record never reports the link as ended. What this leaves:

- **A member can spoil the record.** Any member can put a false one in the place of the right one, and the link then pauses for everybody until somebody who still has the address, or a manager with a new address, mends it. They can't make it lead elsewhere. The server can do as much by losing it.
- **An old record served again** opens for as long as the link's signed record is on the list, and says what it said: the same address. After a new address or a new password its keys are no longer the ones on the list, and it doesn't open.
- **The version of the folder's key** is named, so a record can't be passed off as one under newer keys. One under an earlier version still opens for a device that has that key: an older app's key change leaves it there. The next newer device seals it under the present one.
- **Two members at once** seal the same secret, so either record is right. The server takes one per generation, and refuses one for a generation that has ended or under a key of the folder that isn't the present one.
- **A member still on version 2 keys** can do all of this, since the list and the records take their signature. What they can't do is lock again what a link _wrote_, which needs version 3 (section 18): their device leaves that item to somebody else's.

What it doesn't cover: a link that began as a view link had its secret under the item's key, and a server may have kept that copy. Turned into an edit link it keeps its address, so its secret too. Someone who could view the item, with such a server, could then write through it, as "someone with the link". A link made as an edit link has no such copy.

## 7. Space, limits and abuse

**Whose space.** The owner's, or the family's pool. A visitor has none. Uploads reserve it as any upload does.

**Limits, each per link:**

| Limit                     | Value                                                                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Space for what it brought | 1, 5, 20 or 100 GB, a custom amount, or no limit. 5 GB to start with, 1 GB on Free. Counts what is stored now, Trash, waiting files and earlier versions included |
| Items it brought          | 1,000                                                                                                                                                             |
| Open uploads              | 20 per link, 5 per visit                                                                                                                                          |
| Uploads started, saves    | 300 an hour per visit, 600 per link                                                                                                                               |
| End date                  | Required. 30 days to start with, a year at most                                                                                                                   |

**No limit** (decided, 22 December 2026) still means the owner's own storage, and the choice says so: "It can use your storage until that is nearly full", or "the family’s storage". A custom amount is anything from 100 MB to all of the space there is. Either can be changed later. An amount below what the link has already brought stops it from taking more, and removes nothing.

What then keeps one link from filling the drive unnoticed:

1. **No link takes the last of the space.** A link of any amount stops when a tenth of the owner's or the family's storage, 10 GB at most, would be left free. So the owner's own uploads and backup go on, and there is room to act. Visitors read "There’s no more room here".
2. **Notices that can't be missed.** The maker hears when what one link brought first passes a quarter of the storage, and again at half of it, once each per link; and when a link stops for want of room, its own or the drive's. In a family the managers hear it too, since the space is everyone's. These come even if notices about shares are off, and the ordinary one about new files (section 10) comes besides. A link given another amount says it again when that runs out. The server can send them: sizes are what it counts.
3. **What holds for every link:** it ends within a year, brings 1,000 items at most, and starts 600 uploads an hour at most.

- Limits are checked per address first, then per visit, then per link. Today one visitor can use up a link's shared 120 requests a minute for everyone else; writes must not copy that.
- A visitor is told "There’s no more room here", with no figures. How full someone's drive is isn't theirs to know.
- View links keep "Never" as an end date. A forgotten link that shows something is a smaller harm than one that lets strangers put things in your drive.

**Counts, not logs.** The maker sees when the link was last used, how many times it was opened, and what was added through it. No visitor addresses and no list of visits: we say we don't log them, and an access log would end that. An "opens" limit isn't offered either. A page reload and a link scanner both count as an open, so it fails the person it was meant for.

**Malware.** The server can't scan what it can't read. What we do instead:

- Nothing someone added through a link opens or runs by itself. Previews use the existing sandboxed viewers.
- Downloading a file that came through a link and that a computer could run (programs, scripts, installers, disk images, documents with macros) asks first (section 10). Once per file.
- "Can add files" can't be used to pass files around: nobody who sends can fetch.
- "Can edit" can. It is a public drop box with someone else's name on the account. The end date, the allowance and reports are what limit that.

**Reports.** Visitors can report as today, with four changes:

- A report names the account that owns the space as the uploader, and that account can be suspended. For something added through a link that may be the victim. The operator must see "Came through a link. Sender unknown.", from the row's `writer_link`, and the review page must not offer suspension first. Unknown is all we know: a link's requests carry no session, so the sender may have an account, or be the owner.
- The owner can report something added through their link. Today they are told "You cannot report your own files." The evidence is theirs to seal: they hold the keys.
- **Removing what a stranger added must not remove the owner's things.** Today "remove" takes the reported item with everything in it, ends its shares and can't be restored (`resolveReport`). Once strangers can add to a folder, one could add something illegal, report the folder, and have the owner's files removed with it. This holds however the folder was reached, a view link or a share included, and for files sent to an "add files" link too. So the snapshot of any report records, for each row, whether the item is the link's alone and whether the link wrote the version, as it was then, and the operator removes rows, not the folder:
    - an item that is the link's alone, asked again when it is removed, goes as today. If a person has put something into it since, what the link added goes one by one;
    - a version the link wrote over a person's file is removed by itself. The file stays, says "This version was removed", and its earlier versions can be restored;
    - removing the reported folder itself, or a version a person wrote, stays possible, as a separate choice that first says how many items people put there.
- **The page of an "add files" link is reported as a page, not as a folder.** The folder and what is in it aren't what the visitor saw. This is its own kind of report, with no item, no snapshot of a folder and no key of one:
    - the evidence is the title: the server keeps the sealed title as it was, and the report carries the title's key sealed to the operators, so a reporter can't invent one;
    - "Remove" **ends that link and nothing else**. It never reaches the removal of items (`removeNodesIn`). The folder, files already added and files waiting stay the owner's.

A page that says "Add files" under our name is useful to a phisher ("Upload your passport"). It always says, in the same place, that HushOS isn't the one asking.

## 8. Undoing damage

### The link's alone

A visitor makes a folder. The owner likes it and puts their own files in. If "made by the link" were enough, the visitor could still trash the folder, and the owner's files with it. So the question is never who made something. It is whether it is **the link's alone**, and one function answers it, for renaming, for the Trash and for undo:

- this link created it (`created_link`), and
- nobody else has done anything to it since: moved, renamed, saved, restored, coloured, shared it or made a link to it, and
- the same is true of everything in it, down to the last folder, what is in the Trash and uploads still under way included.

**A tag doesn't count.** Tags are kept in a document only the person's devices can read, so the server can't tell that somebody tagged a file. A file they only tagged, opened or downloaded is still the link's alone, and undo moves it to the Trash.

"Nobody else" means any account, the owner, a family member or someone it is shared with, **and any other link**.

The second point needs a new column. `created_link` and `writer_link` can't show a move: `moveNode` changes neither writer. Nor can they show another link's save, once the first link has saved again on top. So `drive_nodes` gets `others_seq`, the change number of the last write to the item by anyone but the link that created it. Every write sets it, whether for an account or a link, unless the writer is `created_link`. Key changes don't, nor does the maker's device publishing a sent file. `created_link` and `writer_link` stay through a key change, though the signature is then the walking device's.

The check runs under the drive's lock, in the transaction that acts. All writes to a drive take that lock, so nothing can be put into a folder between the look and the Trash: a move that comes after finds the folder in the Trash and is refused, as today. The walk goes only into folders that pass, so it is never longer than what the link itself added, 1,000 items.

### Every act, and what of the owner's could be caught in it

| What a link does                         | What of a person's it could catch                                                      | What prevents it                                                                                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Trash something                          | Files people put into its folder, or shares and links they made to it                  | The link's alone                                                                                                                                                                           |
| Rename something                         | The place where people keep their files; a name they chose                             | The link's alone                                                                                                                                                                           |
| Save over a file                         | The person's version, and earlier ones pushed out by many saves                        | The version rule below                                                                                                                                                                     |
| Save again in one visit                  | A person's version; or the visitor's own that the owner has since taken as theirs      | An amend replaces only a version this link and this visit wrote, and only if nobody else has touched the file since (`others_seq`). Otherwise it is a new version, and the old one is kept |
| Add files                                | Space: the owner's own uploads are refused, or make room by dropping old versions      | The allowance is the most it can cost, and with no limit the reserve of section 7. A link's upload never makes room itself                                                                 |
| Make folders inside folders              | A folder can only be moved while what it holds isn't too deep (64)                     | At most 10 below the link's item. That limits it and doesn't prevent it: see below                                                                                                         |
| Rename many times                        | The list of kept names, which is limited, and refuses other people's changes when full | Nothing is kept for a link's rename: it only touches its own                                                                                                                               |
| Add something broken                     | The folder's key change                                                                | #679                                                                                                                                                                                       |
| Cancel an upload                         | Someone else's                                                                         | Bound to the visit                                                                                                                                                                         |
| Use up the rate limits                   | Nothing of the owner's: signed-in requests are counted by account                      | Per visit before per link, for other visitors                                                                                                                                              |
| End: turned off, expired, reported       | The folder                                                                             | Ends the link only. The key change makes the owner's own writes there wait, as today                                                                                                       |
| Exist while something else is cleaned up | A folder an app made and takes back after a failed run is deleted if untouched         | A link on it, or anything a link added, counts as touched (the check that already asks for shares and links)                                                                               |
| Undo                                     | What people did since                                                                  | The link's alone for what was added; the present version must be this link's for what was changed                                                                                          |
| A sent file taken in                     | Nothing: it is a new file with a new key, and never replaces one                       | The number added to a name that clashes                                                                                                                                                    |

What it can still do to the owner without losing anything of theirs: fill the allowance, or with no limit all but the reserve, change the text everyone sees until it is put back, and clutter a folder. It can also stop a move to a very deep place: an empty folder fits at level 64, and one with a visitor's file in it doesn't. With the limit, a folder can always go where there are 11 levels to spare. The server's `height_bound` is never lowered, so trashing the visitor's folders doesn't give those levels back. Nobody works 50 folders deep, so I'd accept it.

### Versions

A file keeps one earlier version today, so two saves through a link would push out the owner's text for good. **`docs/version-history-design.md` has the rule that prevents it, and edit links wait for it:**

- Every version a person wrote and a link's save replaced is kept for 30 days from that save, even in a full drive, and whoever saves next.
- The same for **a version a link wrote that someone else has since taken as theirs**: they moved, renamed, shared or coloured the file while it was the present one. A visitor sends a list, the owner files it away, the visitor saves nonsense over it: the list is the owner's by then. (An addition to that note's rule.)
- A link's own versions follow the ordinary dates and count towards its allowance.
- At 1,000 versions of one file, a link's save is refused rather than an owner's version dropped. A key change carries only the present version, whatever their number, so long histories can't hold one up.
- Links delete and restore nothing.

### Turn off and undo

Turning off a link that writes offers "Turn off" and "Turn off and undo". The second:

1. Turns the link off, so nothing races it.
2. Moves what is the link's alone to the Trash. The server does this without keys.
3. Puts each file the link changed back to the version a person had before. The device of whoever turns the link off does this (the maker's, or a family manager's), up to 200 files a request, since the version's record is sealed again under the file's present key. It adds a version on top, so it can be undone too.
4. Lets the key change run. The refusal in step 1 doesn't wait for it, and the key change is owed from step 1, so another of that person's devices can finish both.

**What can be put back.** `drive_nodes` gets one more column, `before_link_version`, the version a file goes back to. A link's save sets it to the version it replaces:

- if that version is a person's, or one they took as theirs as above, it is set and stays, whatever links save on top;
- otherwise, if another link wrote it, it is set until a better one comes. So a file two visitors made between them goes back to the other's text;
- if it is the link's own and nobody has touched it, nothing is set.

A person's version is never replaced by one a link wrote and a person merely moved. A save by a person clears it. A file is put back only if

- its present version is this link's, and
- **that exact version is still stored.** If it has gone, the file is left as it is. An older version that happens to have been kept longer is never put in its place without asking; the person can pick it in Versions.

So there is no "30 days after turning off". A link that ruined a file on day 1 and is turned off on day 40 can't give that file back, because its version went on day 31. Keeping such versions for as long as the link lives would hold them for up to a year, over the plan's size. Instead:

- **Undo is offered from what is there at that moment, counted by the server, never from a date.** The confirm says how many things go to the Trash, how many files are put back, and how many can't be: "3 files changed over 30 days ago can’t be put back." Each is checked again when it is done. **It never says that files people worked on stay**: the server doesn't see everything a person does (a tag, above). It names what it does see, "2 files stay, because they were renamed, moved, shared or saved since", and says that the rest go to the Trash and can be restored for 30 days.
- If nothing can be undone, only "Turn off" is offered. After turning off, "Undo its changes" stays on the link's row for as long as something can be.
- **The owner hears about changes in time.** A link's first change to a person's file in a day gives the maker the notice of section 10, so 30 days isn't something to find out about on day 40.

What people renamed, moved, coloured, shared, made a link to or saved since stays, and is counted. Undo runs in batches, picks up where it stopped, and doing it twice does nothing more.

The server decides which rows a link wrote. A dishonest one could leave some out or add some. What goes to the Trash stays there 30 days, and a file put back keeps the version it had.

For "Can add files" the same choice moves files already added to the Trash, where they are still the link's alone, and deletes what waits.

## 9. What an editor may do

**First release:**

- Add files, photos from the phone included. Make a folder.
- Edit text, Markdown and tables in the browser, with the editors that exist.
- Rename, and move to the Trash, what is the link's alone (section 8). Someone who picked the wrong file has to be able to take it back. Once a person has moved it, changed it or put something into it, it is theirs, and the page no longer offers either. The server can't tell visitors apart, so anyone with the link can remove what another visitor added.

**Next:** cropping and marking images. The rules are the same; what has to be checked is the image library's weight on a phone browser. Then "replace with a file from this device", which is a save with a different source.

**Not:** renaming, moving or trashing what people put there; restoring; deleting forever; sharing; making links; tags and colours; editing live together (`docs/editing-together-design.md` leaves links out, and this doesn't change it).

Editing someone's file is allowed and renaming it isn't, for one reason: the first has a way back that the owner will notice, the version list, and a rename or a move has none.

**Their name.** Someone with an edit link can type a name as well, under the same rules (section 4): "Changed by Erik, by link". It changes nothing about what they may do.

**Two people at once.** The existing check: a save names the version it started from, and if that is no longer the current one the visitor chooses Save on top, Save as a copy or Open theirs. Save as a copy puts a new file beside the first, which only a link to a folder may do. On a link to one file it is **Download my copy** instead: the text goes to the visitor's device, and nothing is sent. Several saves in one visit amend one version, as in the app. A save on top keeps a person's version (section 8).

**Nothing is left on a visitor's device.** Drafts are sealed with an account's key, and a visitor has none. So there are no drafts, and leaving with unsaved text warns first. On a phone that costs something: a browser that drops the tab loses the text. The page saves often for that reason: 30 seconds after typing stops and whenever the page is hidden, within one version.

## 10. The screens

### The phone browser first

Most people open these on a phone, once, without an account.

**Add files:** the title, a name, one button, the list of what was sent.

- Title: what the maker wrote, or "Add files".
- One line: "People with access to the folder can open what you send and see your name. This request isn’t from HushOS." It says who will see it, and that the request isn't ours. Not "only the person who asked": once added, everyone the folder is shared with can open it.
- **Your name (optional)**, and under it "Remember my name", off. It goes with the files sent from then on, and changing it changes nothing already sent.
- One blue button, **Add files**. The phone's own picker offers the camera, photos and files. Several at once, each with its progress, retry and cancel.
- After: "Sent", with a tick per file. Closing the page during an upload warns; the screen is kept awake where the browser allows.
- Photos keep their location unless the sender removes it. Before sending photos: a "Leave out location" switch, on, using the existing photo tools where they handle the format, and saying so where they don't.

**Edit:** today's link page with an **Add** button (Add files, New folder) and **Edit** in the viewer for the kinds that have an editor. One line under the title: "Anyone with the link can change these files."

Password, ended, full and paused: "Enter the password", "This link has ended", "There’s no more room here", "This link isn’t available right now".

### Making and managing, the same in all apps

The share sheet's link section starts with one choice, "People with the link can", whose options and words are in section 20.

Then the note, "Who is it for?", with "Only you can see this" under it; the end date; the password; and for the two that write, the space they may use: the amounts, **Custom** and **No limit**, with its line (section 7). For "Can add files", a title, with "Shown to whoever opens the link" under it. The two fields sit apart, since one is private and the other isn't.

A link's row: the note if there is one, its kind, its end date, when it was last used, how much was added. Its menu: Copy link, Change, Turn off. Changing view to edit asks: "Everyone with this link will be able to change these files." The button is **Allow editing**. Turning off a link that writes offers **Turn off** and **Turn off and undo** (section 8).

Downloading a file that came through a link and can run asks: "This came through a link. Open it only if you expected it." It comes with the first release of "Can add files", since that is when strangers' files first arrive.

All of these follow the rules for text in the apps: one idea, and nothing about keys.

While files are taken in, the folder shows "Adding 3 files". In a family's folder the files themselves show instead (section 19). The maker gets a notice, at most one a day per link: "New files came through a link.", or for an edit link that changed a person's file, "Files were changed through a link". It can't say which folder, since the server doesn't know the name, and never says who sent or what: a stranger typed those. The app shows them once open. It is one more kind of notification, under the setting that covers shares. The notices about space (section 7) are always on: "A link has used half of the storage.", "A link had no room for a file."

The iPhone, Android and Mac apps make, change, stop and undo links, take files in, and show "By link". They get it on the same day as the web (section 15, A4 and A5).

**Links on a phone that has the app.** "Can add files" opens in the browser, with or without the app (section 3). The page is made for that, the phone's own picker does the work, and the sender needs no account. **A screen in the apps is a later step** (section 15): there big files go on in the background, which a browser on a phone can't do once it is closed or the phone is locked. Until then the page says to keep it open. An edit link opens in the app, as view links do. In the first release the app shows the folder and hands "Edit" and "Add" to the browser.

## 11. Families and children

- **Who may.** The family's setting for sharing outside (Off, Managers, Everyone) covers all three kinds. It isn't split per kind: "may share with strangers" is the question it asks. When it is switched off or narrowed, links end as they do today.
- **Where.** An edit link can't be on a family folder's top, only on something inside it: the top changes keys only when the family's keys are replaced, which is too much to need for turning off a link. "Can add files" can be on the top, since it never needs a key change.
- **Who sees it.** Every member sees the links on the item, their kind and who made them, and can copy the address of one. Managers can end any. The maker's note is the maker's alone (section 4).
- **An edit link is the family's, not its maker's** (decided 28 December 2026). It doesn't end because the person who made it goes. Three cases:

    | What happens                    | The family's edit links                                                                                                                                                                                                      |
    | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | A member **leaves** by themself | Go on at their addresses. Managers are told that this person still knows them, and offered **New address** and **Turn off** for each.                                                                                        |
    | A member is **removed**         | All of them only show, from the transaction that removes the member, until a manager has chosen for each: **New address**, **Keep** or **Turn off**. For those the removed person made, New address is chosen to start with. |
    | A member is **paused**          | All of them only show while the pause stands. Then they go on as they were.                                                                                                                                                  |
    - A member who deletes their account leaves the family first, and the link stays without a maker's name (`docs/family-sharing-design.md`).
    - All, and not only the ones that person made: every member can read every address.
    - The choice is owed by the family, not by the manager who removed: any manager's device shows it, some links can be chosen now and the rest later, and it is held on the server so that it outlives a closed app.
    - "Only show" is the server's refusal, in the transaction of every write (section 5). It signs nothing and changes no keys. An upload that is open then doesn't land, and its bytes are released.
    - A removal's key change goes on meanwhile and carries the links, so they go on showing.

- **A new address** is a new token, a new secret and a new generation of the same link, with its dates, its allowance and what it brought. It is made by a manager's device:
    1. It signs a new share record for the link's new keys, in its own person's name. On the folder's list it takes the place of the old one, so the old address is vouched for by nobody.
    2. It seals the family's record under the folder's present key. **Never under one the person who left has:** while the folder still waits for its new keys, the new address waits too.
    3. The key change follows, as for a new password, and what came through the old address is judged by section 4: an earlier version still reads "by link" if the list that closed its key has it.

    Who used the old address needs to be sent the new one, and the screen says so. The old record is taken off the list by its own digest: item and link are the same for both.

- **Keep** signs nothing and changes nothing but the server's refusal.
- **A "Can add files" link of a family's folder** goes by section 19: leaving changes nothing for the link, a removal shuts the links that person made until a manager has said which go on, and what was sent stays and is taken in by any other member's device.
- **Whose space.** The family's. The link's allowance is what keeps one link from filling it for everyone.
- **Children.** Child accounts are designed and not built (`docs/groups-design.md` 3.6). Their default, no public links until a guardian allows it, covers all three kinds. One addition: in a family with a child, only managers may make a link that writes, whatever the setting, because what strangers add appears in front of the child. The server enforces both.

## 12. What each hostile party can do

**Someone with the link** (anyone it reached, by forwarding or a shared screen)

| Can                                                     | Stopped or limited by                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Read everything (view, edit)                            | Nothing. It is what the link is for.                                                                         |
| Change every file to rubbish                            | Turn off and undo, for 30 days from each change                                                              |
| Overwrite many times to push out the original           | Every person's version it replaced is kept 30 days (section 8). A file not looked at for longer is lost.     |
| Trash or rename its folder after the owner put files in | It is no longer the link's alone, and is refused.                                                            |
| Add something illegal, then report the owner's folder   | The operator sees what came through the link, and removes that, not the folder.                              |
| Fill the space                                          | The allowance, and for any link the reserve and the notices of section 7. Filling it blocks other visitors.  |
| Type someone else's name                                | It always reads "Maya, by link". Nothing proves or disproves it.                                             |
| Add items that open for nobody, so key changes stall    | The carry and freeze work (#679). Without it a stranger could block the very key change that shuts them out. |
| Send names made to confuse, or a file posing as a photo | The name rules; type from content; the question before a file that can run                                   |
| Remove what other visitors added                        | It goes to the Trash. Accepted.                                                                              |
| Pretend to be the owner or a member                     | Refused by the server; and the writer named in the signature, for every client that checks                   |
| Stay in after the link is turned off                    | Refused at once; what they already downloaded is theirs                                                      |
| See what is in an "add files" folder                    | They have no key for it                                                                                      |

**A member of the family**

- **Can read the address of every edit link in the folders they are in, and write through it as "someone with the link".** What they write then says it came by link, not who. They could change the same files under their own name; what they gain is that it isn't said. That is the price of links that belong to the family (section 6).
- Can put a false record of a link's address in the place of the right one. It opens nowhere, and the link pauses.
- Can keep an address, and hand it to anybody, as with a view link.

**Somebody who has left the family, or was removed**

- **May still know the address of every edit link the family had, and it works until somebody turns the link off or gives it a new address.** After a removal it only shows until a manager has chosen. After leaving by themself it goes on, and managers are told.
- Has the folder's old key, so can still seal a family's record under it. Even with the server's help it opens nowhere, unless it says what the signed list already says.
- After **Keep**, or when nobody acts on a member who left, can go on writing through the address for as long as the link lives.
- Together with a dishonest server: can write while a removal's choices are open or a pause stands, since those holds are the server's word, and after New address or Turn off until the key change is done.

**The owner or maker** (the visitor trusts them, perhaps wrongly)

- Reads everything a visitor sends or writes, names and photo locations included. The page says who can open it.
- Can write as "someone with the link", and so invent a visitor's edit. It names no one.
- Can ask for things under a false title. The standing line, and reports.
- Can turn an edit link to view, or change files after someone downloaded them. As with any share.

**The server, or someone who took it over**

- Can't read, can't sign as the link, can't put a file into an "add files" folder, can't point the sender at other keys.
- Can hold back, delay or lose files and changes, show old versions (until a device that saw the newer one notices, as in `docs/integrity-design.md`), ignore an end date or an allowance, and say who wrote what wrongly. What it says wrongly about a writer fails the signature check and shows Unverified.
- Can let a stopped link write until the key change is done. The owner's devices show those as Unverified, because their own ledger says the link ended. Others with access may see "By link" until then, and in the cases in section 4 for longer.
- Together with someone who holds the link: can put another title on the page. Beyond that, everything that person can do, without limits, for as long as the keys last.
- Together with someone who can only view the item: could write through an edit link that began as a view link (section 6).
- Learns more than now: how many files were sent, their padded sizes and when; that an account asks for files; that a change came through a link. The title, the files' names, the senders' names and the maker's note stay sealed. It sees that a link has a note, and not whether a sender gave a name.
- Can say a file came through another link than it did, though the file's sealed record names the right one. Can show an earlier title or note after it was changed.
- **Serves the page.** A visitor in a browser runs whatever code it is given, every time, and has nothing pinned. For one that never installs an app this is the largest trust there is, for a link that writes as for one that shows. The security page says this of the web app, and must say it here.

## 13. The security page and the other promises

To change in the PR that ships each kind, not before:

| Where                       | Today                                                                                                  | Becomes                                                                                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Links, first paragraph      | "Anyone with the link opens it in their own browser, without an account."                              | Adds the three kinds, and that anyone with an edit link can change the files                                                                                                                                                                                                                                                         |
| Links, exact terms, Visitor | "Browses, previews and downloads"                                                                      | What each kind can do. Edit is held back by the server and a signing key, not a reading key.                                                                                                                                                                                                                                         |
| Links, exact terms          | Nothing                                                                                                | "Add files": sealed to keys the address names; opens on the owner's devices, or in a family's folder on any member's. What somebody removed from the family could still open (section 19)                                                                                                                                            |
| Signatures                  | "Every name and every version is also signed by the account that wrote it."                            | Three cases, kept apart. Written by an account: signed by it. Changed through an edit link: signed with the link's key, which says it came through the link and not who. Sent to an "add files" link: signed by the device that added it, which says it came through a link. The sender signed nothing, and nobody vouches for them. |
| Signatures                  | "A key that only opens a folder, such as a link’s, can no longer plant a file or rename one unnoticed" | Stays true of a view link; an edit link can add and change, marked                                                                                                                                                                                                                                                                   |
| Links, in a family          | Nothing                                                                                                | An edit link belongs to the family: every member can read its address, and so change files as "someone with the link", without a name. Somebody who has left may still know it, until it is turned off or gets a new address                                                                                                         |
| Stopping                    | One account of turning off a link                                                                      | That "add files" needs no key change, and edit to view does one                                                                                                                                                                                                                                                                      |
| What the server sees        | "which account wrote each change", "that a link exists"                                                | Adds: that a change came through a link, a link's kind and its counts; that a link has a note, not what it says                                                                                                                                                                                                                      |
| Versions, on every page     | One earlier version                                                                                    | The rules of `docs/version-history-design.md`, in its own release                                                                                                                                                                                                                                                                    |
| Reports                     | Who can report                                                                                         | Adds the owner, for what came through a link; and that a request page can be reported by itself                                                                                                                                                                                                                                      |

The same words stand in the terms, the privacy policy, `llms.txt`, the comparison page, the roadmap, `docs/drive-design.md` ("Links are viewer-only") and `docs/editing-design.md` ("never link visitors"). The terms need one new sentence: what comes in through your link is in your space, and yours to remove.

**Wrong today, whatever is decided here.** The page says of a link's password "we can’t tell whether there is one". The server stores `has_password` and tells every visitor, so the page can ask for it. Fix the sentence now: "we can tell that there is one, not what it is".

## 14. Tests that must exist

Each fails on something a person, an operator or an attacker would notice.

- **Crypto twins**, fixtures shared by TypeScript and Rust: a swapped public key, blind or link id in the "add files" box is refused; a drop moved to another link, workspace or object doesn't open; a sent file's name that breaks the rules, sent by a changed page, is left out and the file is added; a note moved to another link, account or drive doesn't open; its copy in a taken-in file opens for the maker, not for anyone else the folder is shared with, and not on another file; a wrong password gives another pass and another writing key; an earlier generation doesn't verify; a link's signature never verifies as an account's in any form, nor the reverse.
- **Crypto twins, a family's record of a link:** opened in another family, folder, item, link or generation, or under another version of the folder's key; one with another secret, token or password than the signed list vouches for; one whose share record is off the list, or on it for another item; the maker's record in its place and the reverse; an old address after a new one.
- **Server**: each check in section 5 refused by itself, at begin and at completion; turned off, expired or made view between the two; the token without the writing key; one visit touching another's upload; the last bytes of an allowance taken by two uploads at once; the space given back after abort, undo and purge; every user-only function refusing a link.
- **Space**: a link with no limit, stopped by the reserve while the owner's own upload still goes through; two uploads at once at that edge; each notice once, also when the space was freed and filled again; notices with share notices off; managers told in a family, other members not.
- **The note**: a manager and another member get none from the server, in any list; an older app's password change and key change leave it as it was; only the maker can change it.
- **The link's alone**: for the Trash, a rename and undo each: a folder the link made with a person's file in it, one three folders down, one in the Trash, one still uploading; one a person moved, coloured, shared or made a link to; another link's file in it; a file link A made, link B saved and A saved again; a person's move into it at the same moment as the visitor's Trash. Every function that writes sets `others_seq`, found by listing them, not by remembering.
- **Depth**: a link can't make a folder more than 10 below its item, and the folder above still moves to where 11 levels are left; a link for adding files is refused on a folder at level 64, and its folder can't be moved there while the link lives.
- **Versions**: a link saves ten times over a person's file, then a person saves, and the person's version is there, in a full drive too. A visitor's file the owner then moved: the visitor saves again in the same visit, and the version the owner moved is there and is what undo gives back.
- **Undo**: changed on day 1 and turned off on day 40: not offered, and the older version kept for a year isn't put back; the version removed between the confirm and the act; a file since saved by a person, or since moved and still holding the link's text (put back where it is now); two links on one file, with and without a person's version beneath; interrupted half-way; run twice.
- **Released apps**: a key change exactly as the released web, iPhone and Android send it, over a folder with a link of each kind. The view link goes on, the edit link is paused and resumes from a newer device, and the add-files link takes a file during and after it.
- **Key changes**: another share on the folder is stopped, and the surviving edit link still works and still verifies for a person the folder is shared with. A link's earlier version still reads "by link" after its generation ended and two key changes; one planted later under the past key doesn't. A present record of the old password doesn't count once its item has new keys.
- **Reports**: a request page removed, and the folder, its files and the waiting ones are there; a stranger's file reported through its folder, removed, and the owner's files are there; a link's version removed from a person's file, and the earlier one restores.
- **Taking in**: a file taken in opens byte for byte, with its thumbnail, at sizes around the padding steps; a drop whose size doesn't fit its object is kept aside, and so is one that is wrong within the same padding step (8,500 against 8,000 and a 300-byte thumbnail); a folder that can't take the file, and another chosen; two devices at once; a drop handed over again after it was taken in, also when the file was moved or is in the Trash; killed after publishing and before the drop is closed; a drop that doesn't open; a folder in the Trash; a key change running.
- **Families**: those of section 19; an edit link resumed by a member who didn't make it, its maker gone; a member removed during an upload through any of the family's edit links; a removal's choices begun by one manager and ended by another; a paused member, and what goes on after; two managers giving one link a new address at once; two members sealing one link at once; a new address while the folder waits for its new keys; sharing narrowed; an old client meeting an `editor` link record; a link on a folder's top refused.
- **Browser specs**: both visitor pages at phone size in WebKit, with a password, ended, and full; two visitors saving one file, on a link to its folder and on a link to the file alone.

## 15. Order of PRs

**Edit links don't ship before three other pieces:**

- the carry and freeze work (#679), on every client;
- the hybrid file signature over the stored bytes, with a link as a kind of writer, and `rekeyed` records in personal drives (`docs/identity-v3-design.md`, sections 4 and 7);
- version history, its history keys and its keeping of more versions (PRs 3 and 4 of `docs/version-history-design.md`). They bring the version rule, the batch restore that undo uses, and key changes that carry only the present version.

"Add files" depends on none of them: a visitor plants nothing in the folder and replaces nothing.

1. **Server only, small, first: a key change never ends a link the device doesn't know.** The request for work and each batch may say which kinds of link the device knows; without that, view links only. The work leaves out other kinds, and both ways of ending links (`unsealableLinks`, and what is left under the old key) skip them. All links are view links today, so nothing changes for anyone. It is tested by replaying what the released apps send. Edit links need it; "Add files" doesn't, having its own table. It goes first because every app out there depends on it, and with self-hosted servers it should be old news by the time a new kind exists.

    Beside it, by itself: the sentence about the link password on the security page.

    **Built in #705.** What differs from the plan, or wasn't in it:

    - Pausing came with this step, not with E4. The server gives nothing through a link that is still under an older key than its item, whatever its kind. `drive_links.role` came with it too: `viewer` for every link, `editor` allowed and never written.
    - A paused link takes no new password until it is resumed, since the seal would be for a key the row doesn't name. It can be turned off or given an end date, by the released apps too. So a new password for a paused edit link (section 6) has to resume it first.
    - "Who can open" doesn't count a paused link. The owner's list and the list a family's managers see still show it.
    - A link on a frozen item (#679) isn't paused: the item kept its key, so the link goes on opening. It takes no change but being turned off.

    **The maker's note on view links** can go now, by itself, as one small PR on every client: a sealed column on `drive_links`, sent only to the link's maker, a field when making and changing a link, and the row.

2. **Add files, keys:** the box, the secret, the pass, the maker's record, the title, the drop and the sender's name, in TypeScript and Rust, with fixtures (section 17). It needs the pieces of report suite 3 from the identity work (ML-KEM-1024, `agreeX25519`, `sealBodyKey`), which turn nothing on.
3. **Add files, server:** the link's kind, tickets, waiting files, space, the reserve and its notices, `created_link` and `others_seq` with the check of section 8, the report of a page, and for operators, what came through a link and removing it item by item. Not reachable from any client.

    In seven PRs: the link itself (3a), what is sent and the space it takes (3b), taking it in (3c), undoing it (`created_link`, `others_seq`, section 8), and in three the notices, what operators see and remove, and the report of a page (3d).

    **3a, the link**, as built. All of it is behind `DRIVE_ADD_LINKS_ENABLED`, off by default, until A4. While it is off its routes aren't there.
    - **What the released apps sign over a file a link brought** had to be known first, since the server refuses a copy, a move, a new name or a key change of one that is signed as somebody's own writing (3c). None of them does. Read from the code at the tags, v1.0.0 to v1.16.0, for the web, iPhone, Android and the Mac; no old app was run. Each of them signs a record made from another by what that one was: a saved one as saved, one that is locked again, unsigned or signed under a key the app doesn't hold as locked again. What an app couldn't check it sends as locked again or not at all. So nothing they do with such a file is refused.
    - The table is `drive_add_links`. A trigger empties a row in the statement that ends it, whatever ends it: box, title, salt, the token's and the pass's hashes, the maker's record, the space, the end date and the counts. What stays is which link it was, where, whose, and when it ended.
    - Files sent before it ended are an exception since 3b, below.
    - An end date refuses at once, on the server's clock and in the query itself. The row is emptied later: the worker looks once a minute for links past theirs. While the worker is down such a link is refused all the same, but its row keeps what it held until the worker is back. One past its date can't be given a new one.
    - A folder in the Trash keeps its links, which open for nobody until it is put back. They end when it is deleted for good. When an operator removes a folder, its links end, and those on everything in it. The answer for a folder in the Trash is that of a stopped link but takes a little longer, since the server has looked up to the top by then. Only somebody who holds the real address can measure that. Accepted.
    - Only live links count towards what a folder can have, 100. An amount of space has a least, 100 MB, and no most: one above the storage there is changes nothing, since the reserve comes first.
    - A visitor's page asks twice: for the box, by the token, then for a ticket, with the pass. Both count towards today's limits, 300 a minute for an address and 120 for a link. Taking the ticket is 3b.
    - While its maker's account is suspended, a link refuses with the answer a stopped one gives, and so does a visit already open. It isn't ended: it opens again when the suspension is lifted. View links stay as they are, open.

    **3b, what is sent**, as built, behind the same switch.
    - The table is `drive_sent_files`: which link and visit, the object, the drop's two sealed parts, and `open`, `completing` or `waiting`. One that is refused, called off or let go leaves no row. Its bytes are an object of the drive like any other: reserved while they come, used once they wait.
    - **A link that ended keeps the maker's record and its generation while files wait**, since nothing else opens them, and gives everything else up at once. A trigger counts what waits. When the last one goes, the record goes in the same statement. An upload that never became whole keeps nothing.
    - **What waits stays** when a link is stopped, passes its date, or a family's setting stops allowing it: its maker is still there to take it in. **It goes, its space with it,** when the maker leaves the family or is removed (section 19 changes that: it stays), and when the folder is deleted for good, by itself or with the one above it, or removed by an operator. In the Trash it stays.
    - The ticket names a link and the request a token, and both must be the same link. Then the link is asked again, in the transaction that acts: live, on the ticket's generation, its maker not suspended and still allowed to add to the folder, the folder there and outside the Trash. All of it once more when an upload ends, after the store has put it together.
    - **A visit longer than half an hour** shows the pass again, with its last ticket, and gets a new one for the same visit. So its uploads go on.
    - An upload has 24 hours, as any. Once a minute the worker lets go of those past that and of those of a link that ended, and finishes one whose request was cut off at the store, after an hour.
    - Whoever sends is told of one kind of "no room", whether it is the link's space, its 1,000 files or the drive's.
    - Requests count for the address, 300 a minute with those for view links, and for the visit, 120. Never for the link as a whole, so that one visitor can't use up everybody's. A ticket that isn't one counts for the address alone.
    - Files begun are counted by the hour, 300 for a visit and 600 for the link, and only those that did begin. A refusal says when the hour is over, in words and in seconds. Tries that begin nothing are counted for the address instead, 120 a minute. One asked for again by its visit, because the answer was lost, goes on with the upload that began, whatever room or tries are left: it is counted already.
    - **What is counted for a visit binds nobody who has the pass**: another visit is one request. It keeps one page from using up the link by accident. What protects the owner is the link's own: 20 uploads at once, 600 files an hour, 1,000 files and its space, besides the tenth no link takes. So somebody with the address can fill a link and shut it for the others, for as long as an upload may stay open. The maker's answer is a new password or a new link.
    - Deleting an account leaves its families first, as leaving does, and that lets go of what its links brought there. In its own drive everything goes.

    **3c, taking in**, as built, behind the same switch.
    - The maker's device asks what waits in every drive at once, 50 files at a time: each link that has something, with the record that opens it, and the files. It goes by **who made the link**, not by whether it is live, so what outlived a link stopped by hand, by its date or by a family's setting is there too. Nobody else is shown any of it, a family's manager included. Section 19 changes that for a family's folder.
    - Pages go by the object's id, not by date: a file that can't be taken in stays, and must not keep those after it out of reach.
    - Up to 50 files a request, each in its own transaction, so one that is refused holds up none beside it. The server asks again, as the file goes in: that the link is this maker's, that they may still write there, that the folder is there, outside the Trash, not frozen or in a key change, and has the key the device sealed under. Whatever the refusal, the file goes on waiting. The device names a folder, so it can name another one in the same drive.
    - Both records are signed as saved from a link, and the server takes no other form, so nobody in the folder reads the file as the maker's own writing. Nor can a copy of it, a move to another drive, a new name or a key change be signed as somebody's own, nor a copy of that copy (docs/integrity-design.md, "What the server enforces").
    - **Who can open the folder** is part of the request, as for an upload. If somebody the device didn't know of can, it is refused with the list, and the device asks its person.
    - Of two devices the second hears `gone`. The first, asking again because the answer was lost, sends the same request as before and hears what it was told then, known by the version's id. Where the person chose another folder meanwhile, the device reads the drive to its head first. If nothing came of the first request, it makes a new one for that folder.
    - No byte moves and none is charged: they have counted since the file was sent. So a full drive can still take in what waits.
    - `file_versions.writer_link` says which link a version came through. The account beside it is the maker's, whose device signed. A copy of the file, and what a person saves on top, is a person's and has none.
    - **The link's space and its 1,000 files count everything it brought that is stored**: on its way, waiting, taken in, an earlier version, in the Trash. Only deleting it for good gives room again.
    - Deleting one that waits is the maker's alone too, for good, without the Trash. In a family's folder also a manager's (section 19).
    - The device gets an address for each object with the list, to read the last piece and check the sizes the sender gave (section 17). The server can't.

    **Undo**, as built, behind the same switch.
    - `created_link` is set as a file is taken in, `others_seq` by triggers on the item, its shares and its links. Not by each function that writes, as section 8 first had it: a function added later could forget it, and so would a server from before. A new name or colour, a move, the Trash and back, another version, a share and a link count. A key change doesn't, and neither does a tag, which the server can't read.
    - **One request** turns the link off and undoes it, for its maker or a manager of the family; one a manager has paused can only turn theirs off. It deletes what waits and moves to the Trash what is still the link's alone, 200 files a transaction. Each looks again under the drive's lock, then holds each file and asks once more, so a writer that took no lock on the drive doesn't lose theirs. One that is cut off goes on when asked again, and asking twice does nothing more.
    - The folder's list of links says what each has to undo: files that would go, files somebody has changed since, and files that wait. It has ended links too, for as long as one has something, also after its maker left the family.
    - It also says when the last of those that wait came, and the undo sends that back: a file that came after it isn't deleted, since nobody was told of it. It stays, and can be undone like the others. The moment a file comes is the link's last use, and always later than the use before, whatever a clock says. The link keeps it, so that holds when the files before have been taken in too. In a family's folder nothing is undone from an app that hasn't checked the family yet; a link is turned off all the same. What was taken in meanwhile goes to the Trash with the rest.
    - A file with a new version on its way stays. So does one in a folder that is in the Trash, which would come back with that folder: it can be undone once the folder is back.
    - A copy is its maker's and stays. So does a file moved to another drive, which is a new one there.
    - An "add files" link makes no folders and changes no file, so the walk into folders, and putting a version back (section 8), come with E3.

    **Notices**, as built, behind the same switch: `link-files`, `link-quarter`, `link-half` and `link-full`.
    - What is to be said is noted on the link with the act itself: a file that came whole, or one refused for want of room. It is recorded and pushed after the reply, so a sender doesn't wait for it. If the process stops in between, or the worker is what finished the file, it goes out when somebody next sends through any link, also when the link has ended and the file still waits. With notifications off nothing is noted.
    - A quarter and a half count what came whole, waiting or taken in, not what is on its way. A file that takes a link past both says half alone.
    - "A day" is 24 hours from the notice, and the files that came within it are not told of later.
    - A push has an event's id. The device fetches the rest: the kind, and the ids of the drive, the folder and the link. No notice goes by e-mail.
    - A phone app from before A5 says "New activity in HushOS", as for any kind it doesn't know, and lists the others.

    **Reports**, as built, for operators; what a report says and what is removed don't wait for the switch.
    - A snapshot says of each file whether a link wrote what it held then, and whether anybody had renamed, moved or shared it since, or shared a folder it was in (`link_wrote`, `link_alone`). The review page and the evidence file say "Came through a link. Sender unknown."
    - The operator picks what to remove among the items of the snapshot, or takes the reported folder whole. Nothing is chosen for a folder until they do. Before either, the page says how many items people put there would go: those a person made, and those a link brought that a person has saved a version of, or is saving one to. The reported folder itself isn't counted. It also says how many items the report doesn't show: those that came later, were more than it holds, or wait to be taken in. When one came or changed in a folder by the time it is done, it is refused, and the page counts again.
    - Whose Drive it is may report a file whose version a link wrote. The API takes it; the apps offer it from A3 on.
    - The page says "Owner", not "Uploader". With something in the report that came through a link, "Suspend" asks once more, with why.
    - Still to come, in E3: removing one version a link wrote over a person's file.

    **The report of a page**, as built. It can be filed only while the switch is on, and no app offers it before A1.
    - Whoever reports shows a ticket, so they had the whole address and the password. They also send the sealed title their page showed. If the server has another by then, they are told that something changed. The report keeps the server's copy.
    - The title's key is sealed to every operator under a label of its own (section 17), so it doesn't open as the key of an item, nor the other way round. Who sent a key that doesn't open the title is refused on the operator's device, not on the server, which can't tell.
    - The report names the link and whoever sealed the title, as "Owner", and no folder. That is the maker, until a family's manager gives the link another title. If somebody else seals the title again for a new password and says it is the same, the server can't check that, and names nobody: better no one to suspend than the wrong person. Whoever is named can't report the page. It has no snapshot and no copy of evidence, and keeps nothing from being deleted. The title and its keys go when the report is released.
    - The operator can turn off that link ("Turn off the link"), which is what its maker's own "Turn off" does. Removing items is refused for such a report, and turning off a link for any other.
    - The maker can't report their own page.

    What is there to start from since this note was written:
    - **#788** (uploads in batches) has the shape taking in needs: up to 50 files a request, each in its own transaction and safe to repeat. Sent files still need their own table. They are left out of the 72 hours after which a refused upload is dropped, since the sender is gone and can't send again. The store drops unfinished uploads after 3 days, which is longer than a visit.
    - **#788's question "who can open this folder?"** is asked by the maker's device when it takes a file in, as for any upload. An "add files" link opens nothing, so it is never part of the answer; nor of #777's "only you can open it".
    - **#679 and #743** (what doesn't open is carried, or frozen until its owner is back) let key changes finish. Nothing can be added inside a frozen folder, so a file for one waits, and the maker is offered another folder.
    - **#700** counts tries and treats an IPv6 network as one address. The limits of section 7 use the same.

4. **"Can add files", for people.** The switch stays off until A4. A1 to A3 are merged as each is ready, and show nothing until then.

    - **The calls** come first, by themselves: what the web app asks the server, and what the worker seals and opens for A1 to A3. No screens. `/drive/capabilities` says `addLinks` where the switch is on, and only then does an app offer any of it.
    - **A1, the sender's page**, `/add/`: the title, the name, the password, files with their progress, "You can send more in 40 minutes.", leaving out a photo's location, and reporting the page. Kept out of analytics, search engines and referrers as `/s/` is.
    - **A2, making and managing**, on the web: the choice of kind, title, space, end date and password, the link's row, Turn off, and Turn off and undo. Under Shared, "By me" lists them too, apart from what is shared: they open nothing to anyone. The confirm counts anew as it opens. No link is made before the server has said which kinds it has. An ended link's title is deleted with it, so its row says when it ended and, in a family, who made it; those that still read the same, as two that a family's setting ends at once can, are numbered. Where the family doesn't let somebody share, or not now, there is no share sheet: the folder's Info has its links. Everyone sees which there are; their maker or a manager turns them off and undoes them. Nothing is undone in a folder this device may not change.
    - **A3, taking in**, on the web: "Adding 3 files", what couldn't be added, choosing another folder, "By link" with the name that was typed, the notices, the question before a file that can run, reporting what a link brought, what waits counted when a folder is deleted for good, and the warning before leaving a family.
      As built:
        - One tab at a time looks for what waits, once a minute and as it is shown, and only once the device's copy of that drive is whole. A family folder that isn't open on the device waits unsaid.
        - **Whom the maker is asked about** is whoever the server says can open the folder and none of their devices noted. The yes holds for those named and for as long as the page is open. The request then says whom the server names, since that is what it is held against. A link past its end is marked as ended by the server and counted by neither side.
        - **A question is about the files and the people it shows.** Files are grouped by folder, reason and who can open the folder. If any of that changes, the question closes, and all of them go with the session, as does a deletion of several.
        - Whether the folder may be changed, and whether each file is still meant for it, is asked again as the request leaves. If not, nothing is sent and the file goes by what holds then.
        - One file that can't be named or sealed is set aside and the rest go in. So are the files for a folder that doesn't open here, or lies in one that doesn't.
        - In a family that isn't checked, or can't be changed from here, nothing is offered for what waits.
        - A folder in the Trash is left alone, and nothing is said of what waits for it but on its row in the Trash (section 3) and where that folder is deleted for good. The list says which folders a link's folder is in, and which of them are in the Trash, so that the count is right for a folder inside one. The count is asked for as each such question opens: deleting forever, in the Trash or from Info where a folder is set aside, emptying the Trash in any of its places, deleting a family folder, being the last to leave a family and deleting the account. Until it is known, the button waits; if it can't be had, that is said.
        - **Only what they were told of goes.** The count is of everybody's links, for whoever may delete the folder: they are shown a number, no names. The delete carries back what it was made of, link by link: how many, and when the latest came, in the database's own microseconds. In the delete's transaction the server counts again. Where a link isn't in the list, or has more, or a later one, it refuses the whole request (`files-waiting`) and says what is there now, and the question is asked again. A link's next file always comes later than its last, whatever a clock says, so no later moment means no other file. That rests on the link's last use, which ending it clears, and holds because an ended link never takes a file again: nothing brings one back under its id. Keep, a new password, another end date and a maker who may again after a pause are all of a link that hadn't ended, and a new address is a new link. The list may name more than one request takes, so every request of one answer carries all of it. An app that doesn't send it is refused where anything waits.
        - **A list of 500 is always enough for one drive.** A drive takes a new link, or a link a new address, only while fewer than 500 of its links are on or have files waiting (`MAX_ADD_LINKS_PER_DRIVE`, asked under the drive's lock). A link counts as on until an hour past its end, since servers' clocks differ. So a list for one drive never has more than the 500 a request may name (`MAX_WAITING_LINKS`). Only leaving a family or deleting the account covers several drives. With more than 500 links there, nothing goes, and they are asked to delete the family's folders one by one first. Whoever makes the 501st is told to turn one off and add or delete its waiting files. What links that ended left can also be deleted link by link, with the undo of section 8. Whose links are in the list is no news to them: a device of anybody who holds the drive reads every waiting file with its link, to take it in.
        - **Emptying the Trash and a large selection are several requests.** All of the Trash is counted before the first item goes, and each item again as it goes. If a folder with more in it than was said comes into the Trash on the way, that request ends before it and says what went and how much is left, and the next one is refused whole. The question is then asked again, with the number there is and how many items are already deleted. The Trash's list is read again first. An app that says what it counted up to (`upTo`) leaves what came into the Trash or changed after that, so what waits there is neither asked about nor deleted. The question's own count is asked for with that `upTo` too, once the Trash has been read, so the number said is of just what goes. After a refusal both are read again.
        - Leaving as the last one and deleting the account must not be held up by somebody who goes on sending. Asked again, the button is "Turn off links and delete" (or "leave"): the links there end first, and then it is counted.
        - What a device can't open because of the link's keys has no Delete: that says nothing of the file.
        - "Maya, by link" is a list row's second line, and "Added by" in Info. It stays through later names and versions; whoever changed it since is named beside it, whether or not they were checked. Taking it in is no change.
        - The question before a file that can run goes by the end of its name, and is asked of the files the download itself found, a folder's included, before any of them is fetched. It belongs to the session the download began in: after a lock, nothing is asked and nothing goes on. A visitor of a view link isn't asked.
        - Report is offered while the file's present version is the one that came through the link.
        - A photo's own date isn't read as it is taken in, so it stands under the day it came.

    - **A4, switching on.** The security page, terms and roadmap, a browser spec from making a link to the file in the folder, and `DRIVE_ADD_LINKS_ENABLED` on by default. It goes out on the day of the release whose apps have A5, with everything else that is new in it. From then on older apps are told to update.
    - **A5, iPhone and Android** in one PR: making and managing, taking in, and the rest of A2 and A3. The Mac app as far as it shows these.

        As built, where it differs from the web:
        - An app looks for what waits once a minute while it is in front and unlocked. Nothing is taken in in the background.
        - In a family folder, a link is turned off or undone only while the folder can be changed from that phone.
        - On the iPhone, a long name that is already taken gets its number without being cut, as any upload's does there.
        - The question before a file that can run is asked where HushOS itself opens it elsewhere, saves it or sends a copy. An app that reads it through Files asks nothing. It is about the file as it leaves: the name and version that came down, or that were kept. A copy kept offline notes how it came; one kept before that was noted asks when its name can run.
        - Which names can run is one list in the core for both phones, held to the web's by `crates/hushos-core/fixtures/can-run-cases.json`.
        - A notice on a phone names neither the link nor the folder, and a tap opens the folder.
        - The Mac app has no screen where any of this would show. What was taken in is a file in Finder like any other.

    A phone app from before A5 can't show such a link or turn it off, and asks nothing before a file that can run. Accepted: it holds only until that app is updated.

5. **"Can edit"**, after "Can add files". It waits for the three pieces above, and for the server to refuse apps that don't know edit links. With that, every app that opens such a folder reads what a link wrote, so nothing has to be out one release ahead, and edit links needn't be kept to My files. The last is looked at again in E2.

    - **E1, leaving a link paused**, as built. All of it is the server's to decide, so no app can end such a link by leaving it out. Behind `DRIVE_EDIT_LINKS_ENABLED`, off by default: while it is off, `editor` is a kind the server doesn't know.
        - **Whose work it is.** A device that names `editor` in `linkRoles` gets `editLinks` beside `links`, in Drive's work and in a family's top folder: every edit link there, whoever made it. Its batch seals one again (`editLinks`, the link's id and its envelope) or says that it has ended (`unsealableLinks`). From a device that doesn't name the kind both are passed over.
        - **Left out, it waits** under the old key, whoever left it out and whether or not its maker is still there. It opens for nobody until a later key change takes it along. Resuming it outside a key change comes with E4.
        - Until E2 it was work for its maker's device alone, and ended once its maker had left the family. Both went on 28 December 2026 (section 16).
        - **No secret under the item's key.** An edit link among `links`, where each has one, isn't taken, and one that is sealed again keeps none (section 6).
        - **The web says nothing new yet.** It goes on naming no kinds until it can seal one (E4).
    - **E2, keys and formats**, as built, in TypeScript (`drive/link-writer.ts`) and Rust (`drive/link_writer.rs`): section 18. Both hold to the same cases, each opens what the other made, and a fuzz target compares them. **No app calls any of it yet**, no server route takes any of it, and a family still signs view links only.
        - **The maker needs an identity on version 3** (`docs/identity-v3-design.md`), which signs the word for the link's keys. So does whoever locks what a link wrote again: only version 2 of a record's statement can name a link as its writer.
        - **A link signs only what it wrote itself.** The forms for taking something in and for locking it again are a person's; under a link's keys they are a bad signature. So is a file in suite 1 to 3: a link's signature always covers the stored bytes.
        - **`by-link` is a verdict of its own** in every place that judges a version 2 record, so nothing that asks for `verified` takes a link's record for a person's.
        - **After a key change** the marker rests on whoever made it: the link has to be named as the one who wrote the record, the record has to say that its signature was good then, and the change itself has to be signed by keys the reader knows. Otherwise it reads as unchecked. Under keys that person has replaced since, it reads as signed with replaced keys, like the change.
        - **A word by keys its maker has replaced counts no longer.** Their device says it again under the present ones: E4's, with resuming.
        - **The family record**: an app from here on reads a link's record with role `editor`, and only for a link served with the very keys it names. The other way round too: a view link served with a record of one that edits is refused.
        - **A key change carries a family's edit link as it carries a view link**, whether or not its maker is still in the family.
        - **The family's record of a link** opens only together with the link's signed record on the folder's list (section 6).
    - **E3a, the link itself, on the server.** Its first part, as built, behind `DRIVE_EDIT_LINKS_ENABLED`; no app calls it:
        - **Making one** takes its public keys with the maker's word (My files) or the family's record, and checks that these name those very keys. In a family folder the signed list goes in the same transaction: a list that isn't built on the present one is refused, and the link with it.
        - **A generation is a row of its own** (`drive_link_generations`): public keys, word or record, who vouched, the linked item, and the last key of that item it went with. It outlives the link and the item, because versions it signed do.
        - **A new password, a new address and a view link that starts to edit** each make the next generation, from the one the device saw. A number is never used twice. The change says whether it was made for a link that edits or for one that shows, and is refused if the link is the other by now. A new address is a family's, and a manager's to give.
        - **While the folder waits for new keys** no generation starts: making a link, letting a view link edit, a new password and a new address are refused. What opens a link again is sealed under the folder's key, which whoever left still has, and the link's own keys would go on after the change. Turning one off and going back to view aren't refused.
        - **Whose it is.** "Made by", the note and the first maker's rights stay with whoever made it. The family's setting goes by who signed its present record.
        - **An end date is a must**, and ends it: the server refuses from that moment by its own clock, the worker clears it up.
        - **Every link of an app that doesn't know them** keeps to what that app can say: a password sealed the old way, or no end date, is refused with "Update HushOS to change this link."
        - **A visitor's ticket** is given for one answer to one question, for half an hour. It is asked again on every write.
        - **Its second part, as built: the maker's cases, sealing again and key changes.**
            - **A departure marks every live link** in the family's folders, whoever made it and view links too, in its own transaction. Left: the link goes on and a choice is owed. Removed: it only shows as well. Leaving while paused, or while one's own removal is on its way, counts as removed, in either order. A later leaving takes nothing back from a removal.
            - **A view link's mark shows nowhere** until somebody lets people edit through it. That is refused at the same address until a manager has kept it; a new address answers it.
            - **A family's view link from before departures were noted** takes a new address before it lets anybody edit, whoever asks: nobody can say who had it. The migration marks every one there was. Keep doesn't answer it. A link that a server of the release before makes after the migration, with somebody going in the same rollout, has neither mark: accepted, since it takes both within the minutes of one deploy, and the switch goes on much later.
            - **Keep names the choice it answers**, by its time. If somebody else has gone since, it is refused and asked again. So is Keep on an item no key opens any more (#679), which kept the key whoever went has. It is a manager's who isn't paused. New address and Turn off answer too; a new password doesn't, since whoever went knows the address.
            - **While anybody is paused** every edit link of the family only shows, asked at each visit. Nothing is written for it, so nothing has to be taken back when the pause ends.
            - **In My files a link only shows** while its maker's word isn't for the item's present key and by the keys the maker has now. What it wrote then would read as Unverified. The maker's device says the word again and it edits as before. It only shows too while their account is suspended, as their view links do.
            - **A page is told** that the link only shows for now, and still opens. Who went and why, it isn't. With its item in the Trash it opens nothing, whatever else is owed.
            - **Sealing again** (`seal`) takes the present generation and the item's present key and nothing else: the item's new key for a link left behind, the family's record under the folder's present key, or in My files the maker's word, checked against the keys they have now. The public keys never change by it, so what the link wrote reads as before. It is any active member's in a family and the owner's in My files.
            - **A key change does the same** for each link in its batch. One at another generation, or sent without its word in My files, is passed over like one left out: it waits.
    - **E3b, what goes through it:** the writer type, the checks of section 5, `before_link_version`, undo, removing a single version after a report. Not reachable from any client.
    - **E4, reading what a link wrote**, on the web, and resuming a paused link: in a family by any member's device, which also seals the family's record again when the folder's key has changed.
    - **E5, writing**, on the web: the visitor's page, changing a link, Turn off and undo, and in a family New address, Keep and Turn off after somebody goes. The security page and the roadmap with it.
    - **E6, iPhone and Android:** E4 and E5.

6. **After "Can edit":** a link with a folder of its own (section 20). Then: a screen for sending in the phone apps, images, replacing with a file.

"Can add files" is useful alone. Any comparison with other services in the release's copy is checked on their own pages first.

## 16. Decisions

**Decided, 22 December 2026: all as recommended, with changes to 4 and 7** and a private note for the maker.

1. **Ship "Can add files" first, and "Can edit" after the three pieces it needs, version history among them?** Recommended: yes. The first is safer, useful by itself, and blocked by nothing.
2. **The names "Can view", "Can edit", "Can add files"?** Recommended: yes, the same in every app.
3. **Files sent through "Can add files" appear when a device of the person who made the link is next opened. Accept?** Recommended: yes. Otherwise the promise that senders can't see the folder rests on our word, or the server needs a key. **Decided differently for a family's folder, 28 December 2026:** any member who may add to it takes them in, and every member sees them at once (section 19).
4. **Changes show "Someone with the link", with no names, not even for people signed in?** Recommended: yes. **Decided differently:** whoever opens the link may type a name. It is shown as typed and not proven, "Erik, by link" (section 4). Without one, "Someone with the link". Being signed in still changes nothing.
5. **What an editor can do at first: add, make folders, edit text and tables, and rename or trash only what came through the link and nobody else has touched?** Recommended: yes. Images next. No renaming, moving or trashing other people's things.
6. **Links that write always end: 30 days unless changed, a year at most?** Recommended: yes. View links keep "Never".
7. **Space per link: 5 GB unless changed, 1 GB on Free, out of the owner's space?** Recommended: yes. **Decided, and more:** a custom amount or no limit can be chosen too. No limit means the owner's storage, with the reserve and notices of section 7.
8. **Keep every version a person wrote for 30 days when a link's save replaces it?** Recommended: yes, and it isn't optional: without it two saves by a stranger destroy a file. The same decision as number 5 in the version history note.
9. **"Turn off and undo" beside "Turn off", able to put a file back for 30 days from the day the link changed it?** Recommended: yes. It leaves alone what someone has changed since, and says before you confirm how many files can't be put back. Longer would mean keeping old versions for as long as the link lives, up to a year.
10. **No access log, no visitor addresses and no limit on opens, though others offer them?** Recommended: yes. Show counts and the last use. We say we don't log addresses, and that is worth more.
11. **In a family, end a member's writing links when they leave or are removed?** Recommended: yes, unlike view links. Files not yet added are lost, and leaving says so first. **Changed, 28 December 2026:** neither kind ends when its maker leaves. "Can add files" links go on, wait for a manager's choice when their maker is removed, and what was sent stays (section 19). Edit links belong to the family: they go on when a member leaves, and only show after a removal until a manager has chosen for each (section 11). The price is in section 12.
12. **In a family with a child account, only managers make links that write?** Recommended: yes, when child accounts are built.
13. **Turning an edit link back to view, or changing its password, changes the folder's keys, as turning it off does?** Recommended: yes. The person sees it take effect at once; the rest happens in the background.
14. **Ask before downloading a file that came through a link and can run on a computer?** Recommended: yes, once per file, and nothing for ordinary files.
15. **Let owners report what someone added through their link?** Recommended: yes. The operator sees that it came through a link and that the sender is unknown, and removes only that. For a request page, removing ends the link and touches no files.
16. **On a phone, "add files" links open in the browser, even where the app is installed?** Recommended: yes. It works on every phone from the first day, and the apps still make the links and receive the files. It is an exception to building everything in all apps at once. A screen in the apps, where big files go on in the background, is a later step.
17. **An edit link pauses when someone else in the family changes the folder's keys, until the person who made it opens HushOS?** Recommended: yes. The alternative keeps a copy of the link's secret where someone who may only view could reach it with our server's help. **Changed, 28 December 2026:** any member's device resumes it. The secret is kept under a key from the family folder's own key, which nobody who may only view one item has (section 6).
18. **A private note on every link, for its maker?** Decided: yes (section 4). It is never shown to whoever opens the link, and the link's page doesn't name the maker. In a family folder managers can't read it: only the maker, since it is there for whoever makes the link to keep track.

## 17. The formats of "Can add files", and of the note

`encode` is the canonical statement of `primitives/canonical.ts`: a compact array of ids in lower case, base64url and integers. `KDF(key, name, n)` is HKDF-SHA-256 of `key` to `n` bytes, with salt `"hushos/drive/request/v1"` and info `encode(["hushos/drive/request", 1, name, linkId])`. `Seal(key, context, body)` is a random 24-byte nonce and XChaCha20-Poly1305 with `encode(context)` as associated data. `linkKey` is the one of every link: Argon2id for the password, then the labelled hash over the secret (`packages/crypto/src/drive/links.ts`). Each format has one version and one length, and anything else is refused. The one exception is the maker's record from before the pin, 168 bytes, which is read for one thing: its seed, to open what waits (section 19, "Links from before").

| What                            | Format                                                                                                                                                                                                                                                                                                                                                                                                                                         | Bytes                  | Kept by                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------- |
| **Seed**                        | 32 random bytes. X25519 private key = `KDF(seed, "x25519", 32)`. ML-KEM-1024 seed = `KDF(seed, "ml-kem-1024", 64)`                                                                                                                                                                                                                                                                                                                             | 32                     | The maker's record, and a family's folder's list (section 19) |
| **Public keys**                 | X25519 (32) and ML-KEM-1024 (1,568)                                                                                                                                                                                                                                                                                                                                                                                                            | 1,600                  | The box                                                       |
| **Secret**                      | `SHA-256(encode(["hushos/drive/request/secret", 1, linkId, workspaceId, blind, SHA-256(public keys), pin]))`, with 32 random bytes as `blind`, and `pin` as in section 19, 32 zeros in My files                                                                                                                                                                                                                                                | 32                     | The address, after #                                          |
| **Box**                         | `Seal(KDF(linkKey, "box", 32), ["hushos/drive/request/box", 1, workspaceId, linkId], blind, public keys, pin)`                                                                                                                                                                                                                                                                                                                                 | 1,704                  | The server, given to whoever has the token                    |
| **Title**                       | `Seal(KDF(linkKey, "title", 32), ["hushos/drive/request/title", 1, workspaceId, linkId], text)`. The text is its length (2 bytes), at most 400 bytes of UTF-8, then zeros. Always there, also when empty                                                                                                                                                                                                                                       | 442                    | The same                                                      |
| **Maker's record**              | `Seal(KDF(settings key, "maker", 32), ["hushos/drive/request/maker", 1, userId, workspaceId, nodeId, linkId, generation], seed, blind, token, stretched password, pin)`                                                                                                                                                                                                                                                                        | 200                    | The server, given only to the maker                           |
| **Pass**                        | `KDF(linkKey, "pass", 32)`. Sent once per visit, in the body of the request for a ticket. The server keeps its SHA-256                                                                                                                                                                                                                                                                                                                         | 32                     | Nobody: made again each time                                  |
| **Ticket**                      | AES-256-GCM under a key from the server's hash key, as the share cursor: link, generation, visit id, end                                                                                                                                                                                                                                                                                                                                       | server's own           | The page, for 30 minutes                                      |
| **Drop: the key**               | Report suite 3's seal of 32 random bytes to the public keys, with info `"hushos/drive/request-drop/v1"` and fields `["hushos/drive/request-drop", 1, "ml-kem-1024", workspaceId, linkId, dropId, objectId]`, which are also hashed beside the key inside                                                                                                                                                                                       | 1,704                  | The server, given only to the maker                           |
| **A report: the title's key**   | The title's key, `KDF(linkKey, "title", 32)`, sealed to each operator as any report's key: suite 3 with info `"hushos/drive/page-report-key/v3"` and fields `["hushos/drive/page-report", 3, "ml-kem-1024", workspaceId, linkId, reportId, operatorUserId, keyVersion]`; to one still on version 2 keys suite 2, with `"hushos/drive/page-report-key/v2"` and `["hushos/drive/page-report", 2, workspaceId, linkId, reportId, operatorUserId]` | 1,704 or 1,224         | The server, given only to that operator                       |
| **Drop: its box**               | `Seal(drop key, ["hushos/drive/request-drop/body", 2, workspaceId, linkId, dropId, objectId], form, suite, what the suite needs, details, spaces)`, below                                                                                                                                                                                                                                                                                      | 296 to 4,392           | The same                                                      |
| **In the taken-in file**        | Two sealed attributes beside its name: `sent-link`, the link's id, and `sent-name`, what the sender typed. In a file made from one, `sent-made` (`1`) too. Released apps carry attributes they don't know                                                                                                                                                                                                                                      |                        | The file's own record                                         |
| **The maker's note**            | `Seal(HKDF-SHA-256(settings key, salt 32 zero bytes, info "hushos/drive/link-note/v1"), ["hushos/drive/link-note", 1, userId, workspaceId, nodeId, linkId], text)`, the text laid out as a title's. One format for all three kinds of link                                                                                                                                                                                                     | 442                    | The server, given only to the maker                           |
| **The note in a taken-in file** | A third sealed attribute, `sent-note`, base64url: `Seal(the note's key, ["hushos/drive/link-note/file", 1, userId, nodeId, linkId], text)`, with the file's own `nodeId` and the text laid out as the note's. Left out when the link has none, and when the file's details would grow past their limit with it. A copy of the file is another item, so there it doesn't open and reads as none                                                 | 442, as 590 characters | The file's own record                                         |

**Text.** A name from a sender has 1 to 60 characters, a title and a note at most 100, in Unicode NFC, with the ends trimmed. No control characters, line breaks, characters that set the direction of text, or half of a surrogate pair. Checked when sealing and when opening, but for a note: opening one checks the length and the characters, not the normal form or the ends, since versions of Unicode differ between devices. A sender's name also needs one character that can be seen: spaces, joiners, fillers and tags alone are refused, inside a name they are fine. A sender's name that fails is left out; a title or a note that fails reads as none. A file's type is `type/subtype` without parameters, and its time is UTC as ISO 8601 writes it, `2026-12-01T09:00:00.000Z`; anything else is left out when sealing and when opening, and the file stays.

**The box of a sent file** says itself which content suite the file is in. Before it is sealed it is:

| Part               | Bytes                | What it is                                                                                                                              |
| ------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Form               | 1                    | `2`                                                                                                                                     |
| Suite              | 1                    | The content suite of the stored file                                                                                                    |
| What suite 3 needs | 44                   | The version record: content key (32), exact size (8), thumbnail's length (4)                                                            |
| What suite 4 needs | 112                  | The same 44, the sealed thumbnail's SHA-256 (32, zeros where there is none), the chunk's size (4), the root over the sealed chunks (32) |
| Details            | up to its end        | JSON: `name`, `mime`, `modified`, and `from`, the sender's name                                                                         |
| Spaces             | to a multiple of 256 | So that its length says little of the name's. 17 steps at the most                                                                      |

- **The first two bytes stay where they are in every later form,** and so do the numbers the box and its key are bound to. An app that meets a form, a suite or a chunk's size it doesn't know says that it needs a later version. It found nothing out about the file: it never calls it damaged, and never closes it as taken in.
- **The server's suite and the box's must be the same.** A device asks in this order: is the server's suite one it knows, does the box open, are its form and suite ones it knows, are the two suites the same, does the rest hold. Only a suite it doesn't know gives the answer above. All else that fails is a damaged file.
- **A thumbnail and its hash come together:** a length with a hash of zeros is refused, and so is a hash without a length.
- **Files are sent in suite 3.** Suite 4 has its place in the box; no page seals one yet, and no app takes one in.
- **The box is sent with the end of the upload,** in every suite, since what a suite needs may only be known once every byte was sent. The server stores it in the step that ends the upload, once the link, the password and the visit still hold. The same box again is the same answer, another is refused. Until then the page alone has it: closed before that, nothing of the file arrives.
- `crates/hushos-core/fixtures/sent-box-cases.json` holds the boxes byte by byte, and what becomes of each that can't be used. Core and web both read it, and a third program writes it.

**Opening a link.** The page derives `linkKey`, opens the box, computes the secret again from what is inside, and goes on only if it is the one in its address. Until then it has sent nothing but the token. **Changing the password** makes a new salt, so a new `linkKey`: box, title and record are sealed again, the pass's hash is replaced, and the generation goes up, which ends every ticket. The address stays. In a family's folder a manager can do it too, without the maker's record: section 19 says what becomes of that. Without another title it seals the one this device last saw, and names that one: if another device has changed it since, the server refuses, and the device reads the new title first.

**The generation in the maker's record** keeps a record from before a password change from being taken for the present one. With it the maker's device would seal a new title under the old key, and visitors couldn't open it. The device learns the number from the server, so one that hands back the old record with the old number isn't caught. All it gains is a title nobody can read, and it can withhold the title anyway.

**A drop is taken in once.** Its file has the ids the drop gives (section 19), so nobody can take it in a second time as another file. Besides, a device doesn't take in a drop whose object is already a file's in that drive, moved files and the Trash included. The object's id is in both, so this needs no field. The device goes by its own copy of the drive, and takes nothing in before that is whole; it knows the version each file has now, not those before it. So a server that hands a drop over again makes no second file. Once the file is deleted forever, only the server still knows its id, for 90 days, and refuses it. After that nothing says it was there.

**The pass is not a signature.** The first version of this note had the visitor sign a challenge with the writing key. For an edit link that is right: its signatures are stored and others check them. Here nothing signed is kept, and only the server ever checks, which could let itself in anyway. A shared value does the same, is not weakened by a quantum computer, and spares the page a second lattice library and a signature of 4.6 KB. It is never in a path, so it isn't in the logs a token ends up in.

**Suite 3 from the start.** The keys are the link's own, no identity is involved, and no released app reads any of this. Starting on suite 2 (ML-KEM-768) would only make a second form to read until its last link has ended.

### What each hostile party gets

| Who                                                        | Gets                                                                                                                                                                                                                            | Doesn't get                                                                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Somebody with the path only: a proxy's log, a link scanner | The sealed box and title, the salt, that there is a password                                                                                                                                                                    | The title. Can't send: no pass without the part after #                                                                     |
| Somebody with the address, not the password                | A way to try passwords on their own machine, at Argon2id's price, as with every link today                                                                                                                                      | Until one fits: the title, and sending                                                                                      |
| Somebody with both                                         | The title, the public keys, and sending: rubbish, false names, files that don't open (kept aside)                                                                                                                               | The folder, what others sent, others' names, the note, who the maker is                                                     |
| The server                                                 | Number, padded size and time of files, that a link has a note, the pass while a visit is opened. Can lose or hold back what was sent, show an earlier title, and hand over again a file since deleted forever, under its old id | Any file, name, title or note. Can't make up a file: it never sees the public keys. Can't swap them: the address names them |
| The server with somebody who has or had the link           | All that person has. Can put in files past every limit, also after the maker stopped the link, and change the title                                                                                                             | What others sent. Can't make senders seal to other keys                                                                     |
| The server, changing the page it serves                    | Everything a visitor types or picks in a browser. Nothing in this design stops it, as for the whole web app                                                                                                                     | What was sent before, or the folder                                                                                         |
| Somebody the folder is shared with                         | The files once taken in, the sender's name, and that they came through one and the same link, with a note or without                                                                                                            | The note, the link's address, what waits. In a family's folder a member does get what waits (section 19)                    |
| A manager of the family                                    | That the link exists, where, whose, its use. Can end it                                                                                                                                                                         | The note. The address and what waits they do get, as any member (section 19)                                                |
| Somebody who opened the maker's account                    | Everything, also what a server kept of files sent earlier: the seed is one for the life of the link, and deleting it at the end is the server's word                                                                            |                                                                                                                             |
| An operator, after a report of the page                    | The title, by its own key, which opens nothing else                                                                                                                                                                             | Files, names, the address                                                                                                   |
| A quantum computer, later, with all the server kept        | Nothing: ML-KEM-1024 stands beside X25519, and the rest are symmetric keys of 256 bits, but for a weak password somebody with the address could guess                                                                           |                                                                                                                             |

**"Stopped" is the server's word.** Stopping a link makes the server refuse tickets and clear what it holds. Nothing the maker's device can check says that a file was sent before that. So the server together with somebody who had the link could still add files after the maker stopped it, if it kept the maker's record, and the maker's device couldn't tell. A new password is no different: the public keys stay the same. **An option for later:** the maker's settings are a sealed document that every device of theirs already reads. The ids of stopped links could be kept there, and a device would take in nothing more through those. A server that holds the newest settings back would still get past it. Not decided, and not built.

**The weakest part** is that one seed opens everything sent through a link, for as long as the link lives and a copy of the maker's record exists. A key for each day would limit that, and the maker's device would have to be there to publish it. For a link that lives 30 days I'd accept it.

## 18. The formats of "Can edit"

`encode`, `Seal` and `linkKey` are those of section 17. `KDF(key, name, generation)` is HKDF-SHA-256 of 32 bytes to 32, with salt `"hushos/drive/link-write/v1"` and info `encode(["hushos/drive/link-write", 1, name, workspaceId, linkId, generation])`; for the writing keys the token is one more field at its end. Each format has one version and one length, and anything else is refused. A hybrid signature of a person on identity version 3 is Ed25519 (64) and ML-DSA-87 (4,627) over the same bytes, under the context `"hushos/identity/v3"`. A link's lattice half, whatever it signs, is under `"hushos/drive/link-writer/v1"`.

| What                  | Format                                                                                                                                                                                                                                                                                           | Bytes                              | Kept by                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- | ------------------------------------------------------ |
| **Writing keys**      | Two seeds, `KDF(linkKey, "ed25519", generation, token)` and `KDF(linkKey, "ml-dsa-87", generation, token)`                                                                                                                                                                                       | 32 each                            | Nobody: made again each time                           |
| **Public keys**       | Ed25519 (32) and ML-DSA-87 (2,592)                                                                                                                                                                                                                                                               | 2,624                              | The server, one pair for each generation               |
| **Keys' digest**      | `SHA-256(encode(["hushos/drive/link-writer-keys", 1, workspaceId, linkId, generation, ed25519, SHA-256(mlDsa87)]))`                                                                                                                                                                              | 32                                 | Nobody: made again each time                           |
| **Maker's word**      | The maker's hybrid signature over `encode(["hushos/drive/link-writer", 1, workspaceId, nodeId, keyEpoch, linkId, generation, keys' digest, granterUserId, granterKeyVersion])`. In My files; a new one with each key change                                                                      | 4,691                              | The server, given to whoever can open the item         |
| **Family record**     | The share record every link in a family folder has, with role `editor` and the keys' digest where a view link has nothing                                                                                                                                                                        | as today                           | The server and the family's signed list, by its digest |
| **Maker's record**    | `Seal(KDF(settings key, "maker", generation), ["hushos/drive/link-write/maker", 1, userId, nodeId, workspaceId, linkId, generation], secret, token, stretched password)`. In My files. 32 zeros where there is no password                                                                       | 136                                | The server, given only to the maker                    |
| **Family's record**   | `Seal(KDF(folder's key, "family", generation), ["hushos/drive/link-write/family", 1, groupId, version of the folder's key, nodeId, workspaceId, linkId, generation], secret, token, stretched password)`. In a family folder. Opens only for the keys the family record on the signed list names | 136                                | The server, given to the folder's members              |
| **Ticket**            | The link's signature, Ed25519 then ML-DSA-87, over `encode(["hushos/drive/link-ticket", 1, workspaceId, linkId, generation, challenge])`, with the server's 32 random bytes                                                                                                                      | 4,691                              | Nobody: checked and dropped                            |
| **A name, a version** | The statement everybody signs (`docs/identity-v3-design.md` 4), form `written`, writer `["link", linkId, generation]`                                                                                                                                                                            | 64, and a batch signature of 4,627 | The row, like anybody's                                |
| **Typed name**        | `Seal(KDF(content key, "name", generation), ["hushos/drive/link-write/name", 1, nodeId, versionId, objectId, workspaceId, linkId, generation], text)`, the text packed as a title is (section 17). Always there, also when empty                                                                 | 442                                | The row of the version                                 |

**Why each names what it does.** The keys follow from the workspace, the link, the generation and the address, and so does their digest: no other link's keys fit, nor this one's from before a new password or a new address. The family's record names the version of the folder's key, which the maker's has no use for, and no account. The word names the item's key epoch, so one from before a key change says nothing after it. The record names no epoch, so a key change by anybody leaves it as it is.

**Which signatures count.** A reader needs somebody it trusts to have vouched for the keys: in My files the drive's owner as the reader trusts them, in a family a record that verifies. Then it is about which key of the linked item the record's own item hangs from. That is the present one, or, while a key change hasn't reached the item yet, the one before. The reader knows it from its own copy of the drive: the envelopes it opens name the key they are under. The item's own key epoch doesn't say, since a new item in My files starts at a low one, whatever its folder has.

| The record is                                                             | It counts if                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| under its item's present key, and the reader sees the item the link is on | My files: the word names the key the item hangs from or a later one, up to the linked item's present one. A family: the signed list has the link's record; or it no longer does, the key change that came with that hasn't reached the item, and the key it hangs from is one the link still went with |
| the same, and the reader was only given something inside                  | the server serves a word at all, or the family's list has the record                                                                                                                                                                                                                                   |
| an earlier version, under a past key                                      | the signed list that closed that key has it, whatever became of the link                                                                                                                                                                                                                               |

So one key change after another doesn't bring an ended link back: during the second, what waits for it hangs from the key the first one made. In a family the list says that a link ended and not when, so which key was its last is the server's word, asked only of what a key change hasn't reached. Unsaid, the record doesn't count.

A record that doesn't count is by an unknown signer, not a bad signature: nobody is blamed. The rows are held by `link-writer-cases.json`, for both languages.

**The typed name goes with the version**, not in the file's sealed details as for a file that was sent: a visitor who edits isn't the only one who writes those, and a key change locks them again. Its key follows from the version's content key, which no key change touches. So whoever can open a version can read the name typed with it, an earlier version included, and nobody has to lock it again. It is not signed: the server could leave it out, and everyone with the link can type any name.

**The ticket is a signature**, where "add files" sends a pass (section 17): the visitor has these keys anyway, and what the server kept of a pass would be one more thing that opens the link's door.

## 19. A family's folder: any member takes the files in

**Decided, 28 December 2026.** The keys, the server's part and the web are built (Order of PRs, 1 to 3), and so is what managers decide, on the web (6); the phones don't take in another member's files yet. What opens the files sent through a link belongs to the family's folder, not to the person who made the link. Any member who may add to the folder takes them in, whoever made the link. When the maker leaves, the link goes on. When the maker is removed, a manager says which of their links go on. What was sent stays either way. My files doesn't change.

A family's folder here is one with its own workspace key, which only members hold: a folder of the family's top level with everything in it.

### What it costs

1. **Somebody removed from the family keeps the key of every link that was live then, not only of theirs.** Our server refuses them from that moment. If it were dishonest and helped them, they could open what still waited, and also **everything sent later through those links until each ends, after it was taken in too**. An end date is a year away at most, but it can be put off again and again, so there is no longest time. What this comes to, and why nothing is renewed, is under "Should a removal renew the other links?". A link's address names its keys, so other keys mean another address. Everything else added to the folder after a removal is safe from them once its keys have changed; this isn't. Until now this held for the maker's account alone.
2. **A member can spoil a file by taking it in wrongly**, so that it opens for nobody. Only the maker could before. The other members otherwise can't destroy what isn't theirs. Accepted for the first version. A mistake is caught, since the device reads back what it stored; malice isn't.
3. **Every member's device can make out the address** of every link in the folder, and somebody removed may have kept it. It lets whoever has it send, no more. A new address or a password ends that.

### Why the address holds only a key that locks

The sender's browser could put the file into the folder by itself if the address held the folder's key. Then everyone the address reached, and with them our server, could read the whole folder, and turning the link off would mean changing the folder's keys. Short of that key, a stranger's browser would have to write names and keys that members' devices accept as part of the folder. It would then need to know which names are taken, so it learns what is there. It could leave items that open for nobody and hold up the family's next key change. And members would trust an item because a stranger made it. So the address holds only a key that locks. A device that already has the folder opens the file, checks it and gives it its place. Members needn't notice that step, and that is what this section is about.

### Where the key is kept

In a sealed document of the family's folder, beside its tags (`tags`) and the list of what it shares (`family-shares`): kind `add-links`, under the folder's workspace key.

`{ "format": 1, "links": { "<linkId>": ["<nodeId>", "<seed>", "<blind>", "<token>", "<pin>"] } }`

- **The seed** opens what was sent. The blind, the token and the pin (below) make the address, so any manager can copy it and change the link. The password isn't there, stretched or plain. Nor is the title.
- **An entry never changes**, but by its maker's own record. Adding a link that is there with other keys is refused.
- **Two devices that write at once: the later one makes its change again**, on the document the server hands back. It adds its link, or leaves out the links that are over. It doesn't merge its older copy into the newer one: that would bring back every entry the other device just left out. A dishonest server could make it do that as often as it likes, and an entry can't come back from an older copy if no older copy is ever written.
- **Pruning.** When a device writes the document it leaves out links that are over and need it no more, as the server lists them: nothing of theirs waits, and no drop of theirs is still open ("Read back before it is closed"). A link takes 264 bytes. The document holds 256 KiB, room for 992 links. At 900 the next is refused with "Turn off a link first."; what is above is for new addresses (below). It is padded as every such document is.
- **It is written with the link, in one transaction.** Making a link in a family's folder carries the document's next version, and is refused without it. If another device wrote it meanwhile, the server hands back the newer one, and the device makes its change again on that one. So no link is live whose key only its maker has.
- **It follows every change of the folder's key, by anybody.** The server already takes no such change that leaves out one of the folder's sealed documents, and names what was left out. The new key and the document sealed again are stored together. A key change inside the folder (a share stopped) touches neither. Of the released apps, 1.16.0 for the web and Android carries a kind it doesn't know. The iPhone's doesn't: its change of the folder's key is refused and waits for another device. It asks for no more once the server refuses apps older than 2.0, which the other formats of that version need anyway.
- **It has an empty form in every client**, as `tags` has, so that one which doesn't open is replaced and never holds up a removal. Only one that is said to be under the present key and still doesn't open counts as that. One under another key means the device or the server is behind, so it is refused and nothing is replaced. One a newer app wrote (`format` above 1) is left as it is. An entry that isn't one is passed over, and the others open.
- **A device keeps the highest version it opened** and refuses a lower one, or none at all. The number counts only once the document opened under it, since the version is sealed with it: a number the server makes up raises nothing. Opening it for a key change counts too, whether or not that change could be made or goes through. The apps have to keep it on the device; the worker and the core keep it only for as long as they are unlocked.
- **Its contents stay with the keys**: in the web's worker and in the core. The kind is refused by the calls that open and seal a page's documents. A page asks to have a drop opened or an address made, and never gets a seed.
- The maker's record stays beside it, for the maker's own changes to the link. Nothing waits for it: if it is gone, or a manager has changed the password since, the maker's device goes by the document like anyone's. If an entry is missing or isn't what it was, the maker's device puts it back from the record, also from one of an earlier password. In one change the links that are over go first, so a full document takes a repair they make room for, and one that is over isn't put back. **A live link without an entry must not go on taking files nobody can open.** While its maker is in the family, their device puts the entry back. Once they aren't, nobody can, and the first device of a manager that finds it so shuts it. It says which version of the document it read, and is refused if there is a newer one. The link can't be kept then: New address and Turn off are left. For a link of My files there is no document.

**Not to each member's keys.** That is one seal of 1.7 KB for each member and link, made again whenever somebody joins or gets new keys, by a member whose device is open. Someone who joins couldn't open what waits until then. Fifty members and a hundred links are 5,000 seals.
**Not in the link's row, under the workspace key**, as a link that edits has its record. There a key change of the item seals the link again anyway, and one that is left out pauses. For a link that adds files no key change seals anything, so it would have to know the row. An app that doesn't would leave it under the old key, which need not be kept for anybody.
**Not under the folder's own key or among its details.** People outside the family have that key through a share, and so do visitors of a view link.

### Who takes in, and what the device goes by

- **The server** lists what waits to everyone who holds the drive the folder is in: the owner of My files, the active members of a family. It takes a file in for those of them who may add to the folder, by the rule for any upload: not paused by a manager, the folder there, outside the Trash, not frozen, not in a key change. Outsiders the folder is shared with aren't asked, editors included.
- **The device** opens the document only under the folder's present key. A drop is taken in only if the document has its link, and the folder the server gives for it is the one the entry names. The server could otherwise send the files to a folder shared with somebody who helps it. The one exception is **Choose another folder** (section 3), where a person picks it on this device: the maker or a manager, among the folders of the same drive they may add to. The question who can open that folder is then asked of them as for any file. The server can suggest no folder there. The drop is bound to the drive, the link and the object, as before.
- **There is no signed record by the maker.** What a signature would keep out is a link that no member made. The document already does that: only members can write it, and after the key change nobody who was removed can. That the maker has left changes nothing. Who made the link is the server's word, as for its row in the list today, and nothing is decided by it on the device.
- **A device that is behind.** Without the folder's newest key it can't open the document and can't add to the folder. It says nothing and tries again once it has the key. During a key change the files stay where they are and are shown (below); they go in after it.
- **The file's key becomes the device's only once the server has published it,** from the row as the server gives it. The ids follow from the drop, so another device may have put a file there first under a key of its own, and that key must not be replaced by one that opens nothing.
- **Someone still on earlier account keys** takes in like anyone else. The link has keys of its own, and the file is signed in the form their account uses.
- **Someone who joins** between the sending and the taking in gets the folder's key, and with it the document. They see the file and take it in.
- **Who can open the folder** is asked as it is today. In a family every device knows whom the folder is shared with from the family's list, so the question is rare. It is asked of whoever has the folder open, never by itself.

**Read back before it is closed.** Taking in publishes the file and keeps the drop, marked as taken in and by which file. The device then reads the file back from the server as any device would, opens its key, name and version by the folder's keys, and compares them with what it meant to store. Only then does it close the drop, which deletes it. Until then the link's entry stays in the document, also when the link is over. The bytes were checked before and don't move. A device that stops in between leaves the drop: after ten minutes any member's device that may take in does the check instead.

- **If the file doesn't open while its drop is still there,** the next device to look seals it anew, under the same ids and in the same place, unless somebody has changed it since. Nobody notices but by a moment's wait.
- **"Unless somebody has changed it" includes a change of its keys.** The device that seals it anew names the key it read, so of two that try, one does it. A new name, a move, another version or a key change in between, and it is refused: what is there now may be somebody's work, and is no longer what was taken in.
- **What becomes of a file that was taken in badly and met a key change before anybody looked.** It stays as it is, and nothing is lost by that. The key change carries it along like any item that doesn't open. Its drop isn't closed, so the bytes stay at the store, and are charged once. In the folder it is an item that doesn't open, like any other, and the app says nothing more of it. Nobody can mend it, and only a manager can delete it: the file for good, which takes the drop with it, and the bytes unless a copy of the file has them.
- **Closing names what was read:** the drop, its object, and the change number the file was taken in or sealed anew with, as the server gave it to that device. If another device sealed the file anew in between, or the sender used the drop's id again, it closes nothing, and that is no error. A new name or a move in between is no hindrance.
- **If it doesn't open once the drop is closed,** it is a file that opens for nobody, like any other: "This file can’t be opened." It keeps its place, a key change carries it along as it is, and a manager can delete it for good. The app says nothing of a second copy, since there is none. No drop is kept for 30 days in the first version: that would also keep what somebody removed could open.

**Two devices at once.** The file's id and its version's come from the drop: `newId`'s 16 bytes are `KDF(seed, "node", 16)` and `KDF(seed, "version", 16)`, with the info's list ending in the object's id. Both devices make the same two, in the worker and the core: a page is told them and can't choose them. The first publishes. The second hears that it is there, under the id it already shows. If the answer was lost, asking again gives the same answer, whoever asks. Once the file is deleted forever, a drop handed over again is refused for as long as the server remembers the id, 90 days. After that nothing does. An honest server has no drop left to hand over by then, and a dishonest one could forget the id sooner, so no list of spent ids is kept for good.

### Shown at once

Nobody in the family should notice a wait. A device that opens the folder asks for what waits there, opens each drop with the folder's document, and shows the file in its place among the others. It asks as the folder opens, once a minute while it is open, and on a tap on the notice. Opening a drop moves no file, so it takes moments whatever the size. Taking in goes on behind it. The row has the file's later id, so it stays the same row, in the same place, with no mark on it.

- **Open, preview, download and Info work before it is taken in.** The size, and that the file is whole, are checked as they are for a file in the folder.
- **Everything else takes it in first**, and then does what was asked: rename, move, copy, share, a link, a tag, Trash, keep offline. That is one more request. If it can't go in now, the ordinary refusal stands: "A family folder is being updated. Try again in a moment."
- **Its name** gets its number against what is in the folder, those that wait in the order they came. The device that takes it in counts the same way. If somebody takes the name in between, the number changes once.
- **Its date is when it came whole**, before and after: the server gives the file that date, not the time it was taken in.
- **Can small files do without this state?** No. No file's bytes move, so size hardly matters. What takes time is the last piece of each file, 8 MB at most, read to check the sender's sizes: about a second for a document, longer for 200 photos. And a key change, a poor connection or a member who may only view can leave a file waiting for hours. So the state exists for all of them, and in most cases it is over before anybody looks.
- **Not before it is taken in:** people outside the family, visitors of a view link, search, Recent, Finder and the iPhone's Files. They are reached through what is in the drive.
- A drop that doesn't open, or a file the folder can't take, isn't a row. "1 file couldn’t be added" goes to the maker and the managers, with Delete for them alone.

**Members who may only view** can't take in. No family has any yet, but a member whom a manager has paused is in that place, and companies will have them. They hold the folder's key, so they see and open what waits as the others do: the server gives them the list and the files' addresses. Before and after, it reads the same: the name, "Maya, by link", the date, and nobody named as having added it. What isn't offered to them on any other file isn't offered here.

### Signing, the note, notices, space

- **The device that takes the file in signs it**, in the form that says it was saved from a link. The signature names that account, since a signature has to; no screen does. It says nothing of who made the bytes, so the rule that what a link itself signs must cover them (section 18) has nothing to hold here: nobody signs what was sent. It reads "Maya, by link" or "By link".
- **Nobody in the family counts as its writer.** `created_by` and `written_by` stay empty in a family's folder. Otherwise whoever happened to take a stranger's file in could delete it for good by themselves. So any member can move it to the Trash, and a manager deletes it for good.
- **Deleting one that waits**, and Turn off and undo, are for the maker and the managers. Once the maker has gone, the managers. So is every change of the link: title, password, space, end date.
- **The maker's note** stays the maker's alone. Another member's device can't read it, so it leaves no copy in a file it takes in. The maker's own devices still show it in Info by the link's id, for as long as the link is there. The field's words stay true.
- **Notices.** "New files came through a link." goes to the maker, and to every manager once the maker is no longer in the family. Nothing waits for it: the files show in the folder for everybody. Those about space go to the maker and the managers, as today.
- **Space** is the family's, from the moment a file arrives, and taking it in charges nothing.

### When the maker goes, or the folder does

| What happens                               | The link                                                                                       | What waits                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| The maker leaves, or deletes their account | Goes on at its address. The managers are offered "New address" and "Turn off"                  | Stays. Any member takes it in                                                 |
| The maker is removed                       | Takes nothing more until a manager has chosen: Keep, New address or Turn off (below)           | Stays, as above                                                               |
| The maker is paused by a manager           | Refuses while that lasts. Leaving meanwhile counts as removed                                  | Others take it in                                                             |
| We suspend a maker who is in the family    | Refuses while that lasts                                                                       | Others take it in                                                             |
| We suspend one who has left or was removed | No matter, whichever came first: it goes on or stays shut by the family's word alone           | Others take it in                                                             |
| The maker never opens HushOS again         | Goes on until its end. A manager can change it, copy its address or turn it off                | Others take it in                                                             |
| The family's setting for sharing is off    | Ends                                                                                           | Stays and is taken in: the setting is about giving out, not about what came   |
| The setting is narrowed to managers        | Ends if a member who isn't a manager made it. One whose maker has gone stays, as the managers' | Stays                                                                         |
| The folder is in the Trash                 | Opens for nobody                                                                               | Waits until the folder is put back or deleted by somebody (section 3)         |
| The folder is deleted for good             | Ends                                                                                           | Goes with it. The question counts it, for everybody who may delete the folder |
| Somebody else is removed                   | Goes on                                                                                        | Others take it in                                                             |

An upload still on its way when a link ends or is shut isn't finished, as today. Nor is it when a manager keeps the link a moment later: the sender's page starts that file over. Through a link that the removal itself keeps, uploads go on, since it was never shut.

### A link whose maker has gone

**It needs nobody to take it over.** What a sender's page asks for is in the link's row: the token's hash, the salt, the box, the title. What opens the files is in the folder's document. So the server keeps the row and clears who made it once their account is gone. It no longer asks whether the maker may still add to the folder, but whether the family still allows such links. A link with a password goes on too, with the same password.

**What only the maker had**, and what comes instead:

- **The title of a link with a password.** It is sealed under the password. The managers' list shows such a link by its folder and its date. A manager who changes the title or the password types both. **What happens to the maker's record:** the manager's device can't seal one for the maker, and sends none. It takes the seed, the blind, the token and the pin from the document, and seals box and title anew under the new password. The server puts these in and raises the generation, in one step. The maker's record stays as it was, with the number of the generation it was sealed for beside it. A device that sees an older number than the link's uses the record for one thing only, to put a missing entry back: the seed, the blind, the token and the pin never change. For anything else it goes by the document and types title and password, like a manager. So it can't seal with the old password by mistake.
- **The password.** Nobody else can be shown it. A manager sets a new one, and the address stays.
- **The maker's note.** It goes when the maker has left.

**When the maker leaves by themselves**, nothing changes for senders. The managers see "Maya left. 2 links for adding files go on." on the family's page. It opens those links: each has Keep, and New address and Turn off in its menu. **Done** keeps the ones left in the list, by the choice that was shown, and the line is gone for every manager. One that came after the list was opened is asked about again.

**When the maker is removed**, the server shuts the links that person made in the same transaction: nothing more can be sent. The sender's page says "This link isn’t taking files right now." The removal asks for each link: **Keep** (the same address), **New address** or **Turn off**. None is chosen to start with. Keep and Turn off go with the removal, so a link that is kept is never shut, and they stand however late the removal is done; one that another manager has settled since stays as it is. New address is chosen beforehand as well, and made after the removal: **a new address is made once the folder has its new keys.** Until then that link is shut. If the page is closed before, the removal stops half way, or it was made by an app that doesn't ask, the links stay shut: the family's page says "2 links are waiting for you" to every manager, and there and in the folder's list of links they have the same three choices. Other members see "Waiting for a manager".

**Only the links of whoever went, not the family's others.** Links that let people edit are different on purpose: there somebody going marks every link in the family's folders, and any member's pause holds them back (section 15, step 5). Through those, somebody outside changes what the family has, so what anybody who went may know of an address counts. A link for adding files changes nothing that is there. It only brings files in, so it is the maker's own that a manager decides about, and only the maker's pause that shuts it. What somebody removed could read is a question of its own (below). The two rules aren't to be made alike.

**A new address** is a new link on the same folder, with the same space and end date, and the old one ends **in the same transaction**: the server takes both or neither. So the old one's place is free, and a folder with its 100 links can have an address renewed. The title goes along; with a password, the manager types title and password. The old link's entry stays in the document while files of it wait. If the document has no room for both, New address is refused with "Add the waiting files first.", and Keep and Turn off are still there. Whoever had the old address has to be sent the new one, and the question says so: "The old address stops working."

**What a removed maker can still do** with a link that was kept: what anybody with the address can, which is to send files, without a name. With a new password not even that. They can't see the folder or what others sent. With a dishonest server's help they could open what is sent, as anybody removed could (What it costs, 1).

### What somebody removed could still read

- **Until the removal:** all that any member could.
- **After it, with our server honest:** nothing. The list, the files and their addresses are refused at the next request. An address already given for a file works for up to an hour, as for every file a member opens. What their device had loaded, it has.
- **After it, with the server's help:** every file sent through a link that was live or had files waiting at their removal, before or after they left, until that link ends. The name, what is in it, and the sender's name. Not what became of it in the folder: a new name, a later version, a tag.
- **With a copy of the database and the store taken later, from an honest server:** what waited at the moment of the copy, through those links. The drop is deleted once a file is taken in, and it alone holds the file's key for them. Taking in soon is what keeps this small.
- **Never:** links made after the folder's keys changed, and the rest of the folder.

### Should a removal renew the other links?

Everything else that comes into a folder after a removal is sealed under keys the removed person never had. What comes through a link that was live then isn't. Three answers were compared.

**1. A new key under the same address.** The address would name, besides the link's first key, the family's signing key (`docs/groups-design.md` 2.2), which only managers hold and every member knows. After a removal, a manager's device makes a new locking key for each live link, signs it with the family's key, and writes its seed into the folder's document. The sender's page takes the newest key that carries that signature.

- **The address** stays as long as it is: its secret is a digest, and one more value goes into it. The page is served about 5 KB more for a new key, and as much again for each time the family's own key changed.
- **An old key served again.** A sender's page can't notice. It knows only the address, which names the first key too. A number on each key helps a browser that was there before and remembers it; most senders come once. A date until which a key counts would need a manager's device to sign again and again, and a family without one would lose its links. So a server that lies to the page undoes all of it.
- **A removed manager** held the family's signing key and can sign a key of their own. The family's devices refuse that by the member list. The sender's page can't, unless strangers are served who the members are. So against a removed manager with the server's help nothing is left.
- **No manager's device there:** a removal is made by one, so the new keys could be made in it. When somebody leaves by themselves they wait for a manager, as the folder's own keys do.
- **A password** is no obstacle: the new key can be sealed under the address's secret alone, which a manager can make. **My files** needs none of it: nobody can be removed from it.
- **The cost:** a signed statement and its check in both languages, several seeds for a link in the document, the number of the key in every drop, a table on the server, a step in the removal on three clients, and the check of two kinds of signature on the sender's page.

**What it would buy:** protection from a server that serves pages honestly and yet hands what it stores to somebody who was removed, over a longer time. A copy that leaks once shows only what waits at that moment, because a drop is deleted once it is taken in. And a server that is ready to lie doesn't need the removed person: the sender's page is code it serves, and it can read what is typed and picked there (section 12). No key change can mend that.

**2. A new address for every live link at each removal.** It protects the senders who get the new address, and no others: somebody with the old one is as open to a lying server as before. Every removal would break every link of the family's, the poster and the mail signature included. As the rule for everybody's links it costs too much. As a choice it is there: New address, for any link, at any time.

**3. As designed:** links of other members go on with their keys, and the security page says so.

**Recommended: the third, and the address carries the room for the first.** Renewing isn't worth its price while senders use a page. It would be worth more with a screen for sending in the apps, whose code the server doesn't serve and which can remember the newest key. An address on a poster can live for years, so what it doesn't name now it can't name later. So from the first link on, a family's link has a **pin**:

`pin = SHA-256(encode(["hushos/drive/request/renewer", 1, linkId, groupId, groupKeyVersion, groupKeyDigest]))`

It is made from the family's signing key as the maker's device knows it, and stands in the secret, the box and the folder's document. In My files it is 32 zeros. Today's page takes it as it is, checks the address with it, and does nothing else. It tells whoever has the address nothing about the family, and differs from link to link. A wrong pin costs only that the link can't be renewed later.

### A folder of My files, shared with somebody who may edit

**Stays with its owner.** The person who edits holds the folder's own key, and no other. Those who may only view hold the same key, and so do visitors of a view link. Under it, all of them could open what waits, with the server's help. There is no key that only editors have. And a drive of one person has its owner: it is their space, and if they never come back nobody else keeps the drive either. A folder that shouldn't hang on one person belongs in a family.

### Links from before

None exist on hushos.com. The switch is off unless whoever runs a server turned it on, so some may exist elsewhere, with files waiting. A web page open since before the update can't make a link until it is loaded again. **Nothing that was sent is deleted.** Their addresses have no pin, so the migration that brings it ends these links, as Turn off does: their addresses stop working, and the release notes say so. What waits stays. The migration of the server's part (order of PRs, 2) does the same once more for links in a family's folder, since those made until then have no entry in the document. The maker's record from before (168 bytes, no pin) goes on being read, for one thing: to open what waits. The first device of the maker's to look writes the link's entry into the family's document, with a pin of zeros, and any member's device can take the rest in. If the maker has gone, nobody can open it, and a manager's only choice is Delete.

### Attacks

| Who                           | Tries                                                                              | What happens                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A dishonest server            | A made-up link, or files under another member's name                               | No entry in the document, so nothing opens. It can say wrongly who made a link; the screen then names the wrong member                                                                                                                                                                                                           |
|                               | Files sent to another folder                                                       | The entry names the folder. Refused, unless a person on this device picked another                                                                                                                                                                                                                                               |
|                               | An older document                                                                  | From before a key change it doesn't open. From after it, it can miss a new link, whose files then wait, or still hold one that is over. A device keeps the highest version it saw and refuses a lower one. In a key change it carries a lower one on empty, or it would come back as the newest; makers' devices put back theirs |
|                               | Holding files back, losing them, going on with a stopped link with a sender's help | Can, as before (section 17)                                                                                                                                                                                                                                                                                                      |
| Somebody removed              | Writing the document or adding a link after the removal                            | Refused by the server; and sealed under a key no longer in use                                                                                                                                                                                                                                                                   |
|                               | Doing it with the server's help before the keys have changed                       | Can add an entry, which the change carries over. It lets that person's own files into the folder, as "By link". They gain nothing to read by it. The managers see the link in the list if the server shows it; else only its files                                                                                               |
|                               | Sending through a link they made                                                   | Shut in the removal's transaction, until a manager keeps it                                                                                                                                                                                                                                                                      |
| A visitor                     | Rubbish, false sizes, names that confuse, a file that can run                      | As in section 3. It isn't shown as a row unless the drop opens and its name passes; a wrong size is found as it is opened or taken in, and then the row goes. The question before a file that can run is asked for a row that isn't taken in, too                                                                                |
| A member                      | Spoiling the document or an entry                                                  | The maker's device puts the entry back. With the maker gone, what is sent through that link opens for nobody, and a manager gives it a new address. The version's writer is known to the server                                                                                                                                  |
|                               | Taking a file in wrongly                                                           | An app's mistake is found when it is read back, and mended. Somebody who means it closes the drop too, and the file opens for nobody. The signature names who did it                                                                                                                                                             |
|                               | Deleting what waits                                                                | Refused but for the maker and the managers. Taking it in and to the Trash can be put back for 30 days                                                                                                                                                                                                                            |
| A rollback of a device's copy | Showing a file again that was taken in and deleted                                 | An honest server has no drop to hand over, and refuses the id for 90 days. A dishonest one can bring the file back. Nothing is shown before the device has read the drive to its head                                                                                                                                            |

### Asked of the design

- **The maker never opens HushOS again:** files come in, show and are taken in by anyone. A manager can do all else.
- **The only manager is away:** nothing that comes in waits for them. A removal, changing a colleague's link and deleting for good do.
- **Fifty members, some of whom may only view:** one document, whatever their number. All see the file at once; the first device that may takes it in, and the others hear that it is done.
- **Someone joins in between:** they see it as soon as they have the folder.
- **The maker is removed and the address must live:** Keep, in the same question.

### What the security page and the screens say

On the security page, under Links, with the switch (A4):

> A link for adding files holds only a key that locks. Whoever has it can’t see the folder, and what they send is opened by your devices: yours in My files, any member’s in a family folder. Someone removed from the family is refused at once. But their device may have kept what opens files sent through links that were on then. If our server were dishonest and helped them, they could read what is sent through those links until they end. For anything sensitive, give those links a new address.

Under Stopping: that a removal doesn't change those links' keys. In the exact terms: where the key is kept, and that the file's signature is the device's that added it.

The sender's page needs no other words: "People with access to the folder can open what you send and see your name." The maker's screens say nothing of keys. The removal lists that person's links with Keep, New address and Turn off. Leaving has "Your 2 links for adding files stay with the family.", which is true for somebody paused as well: theirs then wait for a manager's word.

### Order of PRs

1. **Keys**, in TypeScript and Rust: the document and its empty form, a drop opened by it, ids from the drop, the pin. With it the migration: the box and the record are 32 bytes longer, so a server must take the new sizes on the day apps make them. No server has to read both, since the migration ends the links there are.
2. **Server:** the kind (in a family's folder alone, and while the switch is on: an app from before can't carry it, so nobody may put one there sooner), a link made with its document, listing and taking in by who holds the drive, what waits stays, no writer, the date. **As built**, behind the same switch:
    - An app says that it takes in other members' files (`everyone`) and that it reads back what it stored (`readBack`). One that says neither is served as before: its own links' files, and a drop that goes as the file is there. In My files it is always so.
    - The page of a link that is shut for now gets a status of its own (423, `held`) and says so, since it takes 403 for another password. For one that has ended, whose folder is in the Trash or whose maker we suspended it is still "gone".
    - A manager's choice is kept with the time from which it is owed. An answer names that time, and is refused if somebody has gone or been removed since. A paused manager can't answer. A removal takes the answers with it, by the links' ids; the ones it doesn't name are shut. From a manager who is paused the removal goes through and turns links off, but keeps none.
    - Somebody may leave, or delete their account, while their removal is on its way. Until the member list has it, each of their links carries whose going it is, as the list of who went does, so the removal shuts those that nobody has answered yet and no other person's.
    - A folder that is owed new keys gets no new link, new address or password until it has them. Turning off always works.
    - Of a link whose maker's account is gone the apps are given the link's own id as its maker: no person has it, and no two such links have the same.
    - **Until 3 is in, no app makes a link in a family's folder:** one made without the document is refused with "Update HushOS to make this link.".
3. **Web takes in** for every member. **As built**, behind the same switch:
    - A family's folder counts while it is open on the device, its feed is brought in and the member may add to it. What is for any other folder is passed over without a word, for another member's device.
    - The file is read back by the folder's feed, as every device gets it, and its served row is opened from nothing by the key of the folder it is in. So a new name, a move, the Trash or new keys in between are no hindrance. Where the device gets no answer, or hasn't that key, it says nothing: the drop stays for the next one. The same where the version is under a past key that isn't there, or whose entry is for another of the file's keys than the row's.
    - A file that isn't what was sent is asked of the server once more, past the copy the device keeps, and then sealed anew in its place. A device does that once for a file, so two that differ don't do it in turns.
    - Every ten minutes a device that may write there looks at the folder's document: links that are over go, and its own account's come back from their records. The document is read before the links are, so that a link made in between isn't taken for one that is over. Where another device was first the change is made again, three times at most.
    - A live link without an entry is shut by a manager's device alone, by a document it read whole and a member list it asked for at that moment. One that opens for nobody, one of a later version and one that isn't there shut nothing.
    - A document left empty by a key change is no notice to anybody, since the entries come back by themselves.
    - What can't be added is said to the link's maker and the managers. Who can open the folder is asked of whoever has it open, and not on Home.
    - Managers copy any link's address from the document. A link that takes nothing until a manager has chosen says "Not taking files" until 6.
4. **iPhone and Android take in.** **As built so far:** both carry the document in every key change and hand it the highest version they read, as the web does (`docs/families-clients.md`), and the core can hold a file read back against what was sent. Taking in others' files comes next.
5. **Shown at once**, all clients.
6. **A link whose maker has gone**, all clients: the choices in the removal, New address, a manager's changes. **As built on the web**, behind the same switch:
    - A family's links are listed over the folders that are open on the device. One folder that gives no answer keeps no other's out, and a list that takes longer than five seconds doesn't hold up a removal: what it would have shown waits on the family's page.
    - What was chosen is looked at once more when the person is out, against the links as they are then. Somebody who left just before is so settled too, and a link that another manager has kept or ended is left alone. Where the removal ended without this device's own call (they left meanwhile, or another manager's device took them off the list), the device keeps what was chosen and does it with the next answer it gets, for three days at most, as it keeps a removal.
    - Turn off, and undoing what a link did, always name the choice the link was shown with, or that it was shown with none, whoever asks. If it waits for another by now, or for none any more, nothing is turned off (`stale`), and its row shows it as it is. A new address names the link it replaces as it was shown: its password's generation, title, space, end date and choice. The server refuses it (`link-changed`) if another device has changed any of them, and the manager is asked again over the link as it is now.
    - New address is in the menu of every link of a family's folder, for managers. If its answer is lost, the device looks whether the new link is there before it says that it failed.
    - For a link nobody can open any more there is no Keep, and for one on a folder in the Trash no New address.

7. **What this browser sent, and the choice** (section 20), web and phones.

All seven come before the switch: once 2 is in, a removal shuts links, and without 6 nobody could open them again. 3 and 4 can go side by side, and so can 5 and 6. **The first version of an app that has these links** must know the document and its empty form, carry it in a key change, take in what others' links brought, make the ids from the drop, and put the pin into the address.

### Decided, 28 December 2026

1. A link goes on when its maker leaves. When the maker is removed it takes nothing until a manager has chosen, as with links that edit.
2. No sealed original is kept after a file is taken in, in the first version. The device reads back what it stored first.
3. Notices never depend on one person.

Open: whether to renew links at a removal. Recommended: not now, with the pin in every address from the first version.

## 20. What the maker lets people do

**Decided, 28 December 2026: the maker of the link chooses.** Not built.

| Choice                                | What it is                                                       | What people with the link see                              |
| ------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------- |
| **View**                              | Today's view link                                                | Everything in the item                                     |
| **Add files**                         | Section 3, called "Can add files" elsewhere in this document     | The title, and what this browser sent                      |
| **Add files, and edit what was sent** | A new folder inside the chosen one, with a "Can edit" link to it | Everything in that folder. Nothing of the folder around it |
| **Edit everything**                   | A "Can edit" link to the chosen item                             | Everything in the item                                     |

### How the choice looks

The same on the web and the phones: a group of radio buttons named **People with the link can**, with these options and no other text.

- View
- Add files
- Add files, and edit what was sent
- Edit everything

Under the group stands one line, and only for the two where somebody could be harmed by not knowing:

- Add files, and edit what was sent: "Everyone with the link sees what others send."
- Edit everything: "This includes what’s already here."

View is chosen to start with. A file has View and Edit. An option that can't be had isn't shown: Edit everything on a family folder's top (section 11), the last two while links that edit are off. The title's field follows for both that add files, with "Shown to whoever opens the link".

### Add files: what this browser sent

Somebody who comes back in the same browser sees what they sent from it: name, size and when, newest first, under "Sent from this browser", with **Clear list**. Nobody else with the link does, and neither does the same person on another device.

- **Kept in that browser alone.** We get nothing. Each entry is sealed under `KDF(blind, "kept", 32)`, and what the browser finds the list by is `KDF(blind, "kept-id", 16)`, both as in section 17. The blind comes out of the box, so it takes the address, and the password if there is one. It stays the same when the password is changed. So what is stored says nothing by itself, not which link it belongs to either. A browser's history has the address, though, so on a shared computer the next person can see the names. Hence Clear list.
- **An entry is written when the server says that the file is whole.** It says "sent" and is never changed: not when the file is taken in, renamed or deleted. It opens nothing.
- **Limits:** the newest 1,000 for a link. Lists not touched for a year are deleted when any such page is opened: a link ends within that time unless it is put off.
- **It can be gone.** Safari deletes what a page kept after seven days of use without a visit to the site, and a private window keeps nothing. The page promises nothing. A link that has ended shows "This link has ended" and no list; a new address starts with an empty one.

### Add files, and edit what was sent

**No new cryptography and no new kind of link.** One request makes the folder and a link that edits, to that folder. From then on they are what any folder and any such link are, with all of sections 4 to 9. The server doesn't remember that they were made together. Files need no taking in: they are in the folder as soon as they are sent, for everybody, whether a member's device is on or not.

**The folder's name** is the title that was typed, or "Sent files". Visitors read it at the top of the page. For this choice the title has to be a name a folder can have ("2026/2027" can't), which the field says as for any folder. A name that is taken gets the ordinary number. **The chosen folder needs two levels to spare**, one for the new folder and one for a file in it. Making it raises the height bound of both, as section 3 has it for one, so no later move takes that room away. After making the link, the app opens that folder's sharing, since the link is there and not on the folder around it.

**What visitors learn of the folder around it: nothing, but for three marks to be removed.** They get the new folder's key, and it opens nothing above. The page gets the linked folder and what is in it. It doesn't get a path, the names or colours above, tags (they are in a sealed document of the drive) or who has access. But the server's answer about a linked item names the id of the folder above it, the number of that folder's key, and the item's key sealed under it. None opens anything. Two links into one folder would show that they belong together, and somebody could tell when the folder above got new keys. **The server gives nothing real there for the linked item itself**, for every kind of link: no id of a folder above, and for the number and the sealed key a fixed value of the same form, since the released apps read no answer without them. Nobody can open that key today either. The drive's id stays: every seal names it.

| What happens to the new folder                        | The link                                                                                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Somebody renames it, or gives it a colour             | Visitors see the new name and colour. Renaming says nothing of that today; the folder shows that it has a link                   |
| It is moved within the drive                          | Goes along. Visitors notice nothing                                                                                              |
| It is moved to another drive, a family's for instance | Ends, as every link on something that leaves. The Move dialog already counts the links that end                                  |
| It is shared, or its folder is                        | Goes on. Visitors aren't told, and the page's standing line covers it: "People with access to the folder can open what you send" |
| It is in the Trash                                    | Opens for nobody, until it is put back                                                                                           |
| It is deleted for good                                | Ends                                                                                                                             |

**A sent file moved out into the folder around it is gone for visitors at once**, and they can't change it any more. Moving gives a file no new key, though: the key somebody with the link had for it still fits. The server refuses them. With the server's help they could open it, and later versions too, until its keys change. That is so for everything moved out of a shared or linked folder today. A copy has a key of its own. **The other way is the one to warn about:** what somebody moves into this folder, everybody with the link can open and change. The Move dialog says nothing of that today, for any folder that a link reaches. For one that edits it gets a line: “People with a link can open and change what you move here.” It comes with links that edit (E5 and E6).

**When the link ends,** the folder stays with all that is in it, as an ordinary folder. Only this folder gets new keys, not the one around it, which is a gain over editing everything. "Turn off and undo" moves what is the link's alone to the Trash, and the folder stays, since a person made it.

**Deleting and renaming** are as section 9 has them: anybody with the link may do it to what came through the link and no person has touched. What a member renamed, moved or edited, visitors can still edit and no longer delete. An earlier version of a person's is kept for 30 days.

**Space** counts against the drive's owner or the family. The link's own amount starts as for every link that writes (section 7) and covers what it brought, earlier versions and the Trash included.

**In a family** it works on a family folder's top too, where Edit everything can't be had: the new folder is inside, and has keys of its own to change. Who may make it is what the family's setting says. What happens to the link when its maker leaves or is removed is what happens to every link that edits. Members see an ordinary folder.

**In My files** it is the same. Only the owner can make links there, also in a folder shared with somebody who edits.

### From one choice to another

- **Add files and the others don't turn into each other.** The address of an "Add files" link names keys that only lock, and starts with `/add/`; one that edits holds a key that opens. So it is a new link with a new address, and the old one is turned off by hand. The menu has no such change, only **New link**.
- **What was sent before stays where it is**, in the folder around. Visitors of the new link don't see it, and must not without somebody saying so: it was sent under a page that showed it to nobody. Somebody can move files into the new folder.
- **The last choice and View do** (section 6), at the same address. So a link with a folder of its own can be turned to View when enough was sent: everybody with it can still look, and nobody can add.

### Other ways, and why not

- **Letting an "Add files" link open what was sent.** The sender's page would have to store a second seal of each file's key, under a key from the address. It shows files, but nobody could change or delete one, a file taken in would have two lives, and every new name and version would have to be sealed for the visitors again. That is most of a "Can edit" link, built once more.
- **A list of names for everybody with the link.** Dropped: strangers would read each other's names, and somebody removed from the family who kept the address would go on reading them.
- **Only two kinds, and a tip to make a folder first.** The same result, by hand. The choice is worth its place because it says what people want in one line, and costs little more than that tip.

### When it can come

The third choice needs links that edit to be on: their three pieces, and E1 to E6 (section 15). It comes right after, on the web and the phones together. Until then the choice has two options, View and Add files, and the words above fit from the first day.

**Tests:** the answer for a linked folder names nothing above it, for a view link as well; one request makes both or neither; a file moved out is refused to a visitor who has it open; one moved in is seen; the folder renamed, moved, trashed, put back; the link turned off, and the folder around keeps its keys; the browser's list after a password change, after Clear list, on another link in the same browser, and with what is stored read without the address.
